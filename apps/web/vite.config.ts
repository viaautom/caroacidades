import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { existsSync, readFileSync } from 'node:fs'
import path from 'path'

const devPasswordPath = path.resolve(__dirname, '../../dev.env')
const devPassword = process.env.VITE_DEV_PASSWORD
  ?? (existsSync(devPasswordPath) ? readFileSync(devPasswordPath, 'utf8').trim() : undefined)

if (!devPassword) {
  throw new Error('Defina VITE_DEV_PASSWORD ou informe a senha no arquivo dev.env.')
}

export default defineConfig({
  plugins: [react()],
  define: {
    'import.meta.env.VITE_DEV_PASSWORD': JSON.stringify(devPassword),
  },
  resolve: {
    alias: {
      '@sigweb/shared': path.resolve(__dirname, '../../packages/shared/src'),
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})
