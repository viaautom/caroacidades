declare module 'georaster' {
  import type { GeoRaster } from 'georaster-layer-for-leaflet'

  export default function parseGeoraster(url: string): Promise<GeoRaster>
}
