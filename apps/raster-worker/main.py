import asyncio
import base64
from contextlib import asynccontextmanager, suppress
import hmac
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import quote, urljoin

import httpx
import psycopg
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

job_tasks: dict[str, asyncio.Task] = {}
job_semaphore = asyncio.Semaphore(1)

DATABASE_URL = os.environ["DATABASE_URL"]
SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
SUPABASE_STORAGE_BUCKET = os.environ.get("SUPABASE_STORAGE_BUCKET", "sigweb")
WORKER_TOKEN = os.environ["RASTER_WORKER_TOKEN"]

@asynccontextmanager
async def lifespan(_app: FastAPI):
    recovery_task = asyncio.create_task(recover_processing_jobs())
    yield
    recovery_task.cancel()
    with suppress(asyncio.CancelledError):
        await recovery_task


app = FastAPI(lifespan=lifespan)


class ConversionJob(BaseModel):
    id: str
    source_url: str
    source_path: str


def set_status(
    job_id: str,
    status: str,
    *,
    bounds: dict | None = None,
    storage_path: str | None = None,
    clear_source_path: bool = False,
    error: str | None = None,
) -> None:
    with psycopg.connect(DATABASE_URL) as connection:
        connection.execute(
            """
            UPDATE sigweb.ortofotos
            SET status = %s,
                bounds = COALESCE(%s::jsonb, bounds),
                storage_path = COALESCE(%s, storage_path),
                source_path = CASE WHEN %s THEN NULL ELSE source_path END,
                error = %s,
                updated_at = NOW()
            WHERE id = %s
            """,
            (
                status,
                json.dumps(bounds) if bounds is not None else None,
                storage_path,
                clear_source_path,
                error,
                job_id,
            ),
        )


async def download_source(url: str, destination: Path) -> None:
    async with httpx.AsyncClient(timeout=httpx.Timeout(1800, connect=30)) as client:
        async with client.stream("GET", url, follow_redirects=True) as response:
            response.raise_for_status()
            with destination.open("wb") as output:
                async for chunk in response.aiter_bytes(8 * 1024 * 1024):
                    output.write(chunk)


def run_gdal_info(path: Path) -> dict:
    result = subprocess.run(
        ["gdalinfo", "-json", "-wgs84", str(path)],
        check=True,
        capture_output=True,
        text=True,
        timeout=300,
    )
    info = json.loads(result.stdout)
    if not info.get("wgs84Extent"):
        raise ValueError("O GeoTIFF precisa ter sistema de coordenadas geográfico definido.")
    return info


def geometry_bounds(geometry: dict) -> list[float]:
    coordinates = geometry.get("coordinates", [])
    values: list[tuple[float, float]] = []

    def collect(value: object) -> None:
        if (
            isinstance(value, (list, tuple))
            and len(value) >= 2
            and isinstance(value[0], (int, float))
            and isinstance(value[1], (int, float))
        ):
            values.append((float(value[0]), float(value[1])))
        elif isinstance(value, (list, tuple)):
            for child in value:
                collect(child)

    collect(coordinates)
    if not values:
        raise ValueError("Não foi possível calcular a área geográfica do GeoTIFF.")
    return [
        min(point[0] for point in values),
        min(point[1] for point in values),
        max(point[0] for point in values),
        max(point[1] for point in values),
    ]


async def upload_cog(path: Path, storage_path: str) -> None:
    url = f"{SUPABASE_URL}/storage/v1/upload/resumable"
    metadata = {
        "bucketName": SUPABASE_STORAGE_BUCKET,
        "objectName": storage_path,
        "contentType": "image/tiff",
        "cacheControl": "3600",
    }
    encoded_metadata = ",".join(
        f"{key} {base64.b64encode(value.encode()).decode()}"
        for key, value in metadata.items()
    )
    headers = {
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Tus-Resumable": "1.0.0",
        "Upload-Length": str(path.stat().st_size),
        "Upload-Metadata": encoded_metadata,
        "x-upsert": "true",
    }
    async with httpx.AsyncClient(timeout=httpx.Timeout(1800, connect=30)) as client:
        response = await client.post(url, headers=headers)
        response.raise_for_status()
        upload_url = response.headers.get("Location")
        if not upload_url:
            raise RuntimeError("O Storage não retornou o endereço do upload retomável.")
        upload_url = urljoin(f"{SUPABASE_URL}/", upload_url)
        offset = 0
        with path.open("rb") as source:
            while chunk := source.read(6 * 1024 * 1024):
                response = await client.patch(
                    upload_url,
                    content=chunk,
                    headers={
                        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                        "apikey": SUPABASE_SERVICE_ROLE_KEY,
                        "Tus-Resumable": "1.0.0",
                        "Upload-Offset": str(offset),
                        "Content-Type": "application/offset+octet-stream",
                    },
                )
                response.raise_for_status()
                offset = int(response.headers.get("Upload-Offset", offset + len(chunk)))


async def delete_source(storage_path: str) -> None:
    url = f"{SUPABASE_URL}/storage/v1/object/{SUPABASE_STORAGE_BUCKET}"
    async with httpx.AsyncClient(timeout=60) as client:
        response = await client.delete(
            url,
            headers={
                "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                "Content-Type": "application/json",
            },
            json={"prefixes": [storage_path]},
        )
        response.raise_for_status()


async def process_job(job: ConversionJob) -> None:
    async with job_semaphore:
        final_path = f"ortofotos/cog/{job.id}.tif"
        work_dir: Path | None = None
        try:
            work_dir = Path(tempfile.mkdtemp(prefix=f"ortofoto-{job.id}-"))
            source = work_dir / "source.tif"
            cog = work_dir / "ortofoto-cog.tif"
            set_status(job.id, "processing", error=None)
            await download_source(job.source_url, source)
            info = await asyncio.to_thread(run_gdal_info, source)
            bands = info.get("bands", [])
            is_rgb_byte = len(bands) == 3 and all(
                band.get("type") == "Byte" for band in bands
            )
            options = [
                "gdal_translate",
                "-of",
                "COG",
                "-co",
                f"COMPRESS={'JPEG' if is_rgb_byte else 'DEFLATE'}",
                "-co",
                "OVERVIEWS=AUTO",
                "-co",
                "RESAMPLING=AVERAGE",
            ]
            if is_rgb_byte:
                options.extend(["-co", "QUALITY=85"])
            options.extend([str(source), str(cog)])
            await asyncio.to_thread(
                subprocess.run,
                options,
                check=True,
                capture_output=True,
                text=True,
                timeout=3600,
            )
            output_info = await asyncio.to_thread(run_gdal_info, cog)
            bounds = geometry_bounds(output_info["wgs84Extent"])
            await upload_cog(cog, final_path)
            set_status(
                job.id,
                "ready",
                bounds={"west": bounds[0], "south": bounds[1], "east": bounds[2], "north": bounds[3]},
                storage_path=final_path,
                error=None,
            )
            try:
                await delete_source(job.source_path)
                set_status(job.id, "ready", clear_source_path=True, error=None)
            except Exception as error:
                print(f"Ortofoto {job.id} pronto; não foi possível remover o original: {error}")
        except Exception as error:
            if isinstance(error, httpx.HTTPStatusError):
                message = f"Falha ao acessar o arquivo no Storage (HTTP {error.response.status_code})."
            elif isinstance(error, subprocess.CalledProcessError):
                message = (error.stderr or "Falha na conversão GDAL.").strip()[-1000:]
            else:
                message = str(error).strip() or type(error).__name__
            set_status(job.id, "failed", error=message[:1000])
        finally:
            if work_dir:
                shutil.rmtree(work_dir, ignore_errors=True)


def processing_jobs() -> list[tuple[str, str]]:
    with psycopg.connect(DATABASE_URL) as connection:
        return connection.execute(
            """
            SELECT id::text, source_path
            FROM sigweb.ortofotos
            WHERE status = 'processing' AND source_path IS NOT NULL
            """
        ).fetchall()


async def signed_source_url(storage_path: str) -> str:
    encoded_path = quote(f"{SUPABASE_STORAGE_BUCKET}/{storage_path}", safe="/")
    async with httpx.AsyncClient(timeout=60) as client:
        response = await client.post(
            f"{SUPABASE_URL}/storage/v1/object/sign/{encoded_path}",
            headers={
                "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                "apikey": SUPABASE_SERVICE_ROLE_KEY,
                "Content-Type": "application/json",
            },
            json={"expiresIn": 24 * 60 * 60},
        )
        response.raise_for_status()
    signed_url = response.json().get("signedURL")
    if not signed_url:
        raise RuntimeError("O Storage não retornou a URL assinada para recuperação.")
    if signed_url.startswith("http"):
        return signed_url
    if signed_url.startswith("/object/"):
        return f"{SUPABASE_URL}/storage/v1{signed_url}"
    return urljoin(f"{SUPABASE_URL}/", signed_url.lstrip("/"))


def start_job(job: ConversionJob) -> None:
    if job.id in job_tasks:
        return
    task = asyncio.create_task(process_job(job))
    job_tasks[job.id] = task

    def finish_task(completed: asyncio.Task) -> None:
        if job_tasks.get(job.id) is completed:
            job_tasks.pop(job.id, None)
        if not completed.cancelled() and completed.exception():
            print(f"Falha não tratada no processamento do ortofoto {job.id}: {completed.exception()}")

    task.add_done_callback(finish_task)


async def recover_processing_jobs() -> None:
    while True:
        try:
            pending = await asyncio.to_thread(processing_jobs)
            for job_id, source_path in pending:
                if job_id in job_tasks:
                    continue
                source_url = await signed_source_url(source_path)
                start_job(ConversionJob(id=job_id, source_url=source_url, source_path=source_path))
        except Exception as error:
            print(f"Falha ao verificar ortofotos pendentes: {error}")
        await asyncio.sleep(20)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/jobs", status_code=202)
async def start_job(job: ConversionJob, authorization: str | None = Header(default=None)):
    expected = f"Bearer {WORKER_TOKEN}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")

    start_job(job)
    return {"status": "accepted"}
