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
    proxy: process.env.TOWN_PROXY
      ? {
          '/api': { target: process.env.TOWN_PROXY, changeOrigin: true },
          '/ws': { target: process.env.TOWN_PROXY, ws: true },
        }
      : undefined,
  },
})
