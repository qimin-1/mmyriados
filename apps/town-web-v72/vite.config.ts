import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    target: 'es2022',
    assetsInlineLimit: 500000,
    chunkSizeWarningLimit: 1800,
    cssCodeSplit: false,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
  server: {
    port: Number(process.env.TOWN_WEB_DEV_PORT ?? 18702),
    proxy: {
      '/api': {
        target: process.env.TOWN_PROXY ?? 'http://127.0.0.1:18700',
        changeOrigin: true,
      },
      '/ws': { target: process.env.TOWN_PROXY ?? 'http://127.0.0.1:18700', ws: true },
    },
  },
})
