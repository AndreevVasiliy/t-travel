import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// base './' — относительные пути: сайт работает и на GitHub Pages (/имя-репозитория/), и в корне домена.
// Маршрутизация через hash (#/t/<id>), поэтому настраивать серверные пути не нужно.
export default defineConfig({
  base: './',
  plugins: [react()],
  server: { port: 5173 },
})
