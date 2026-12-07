import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '0.0.0.0',
    port: Number(process.env.TOWN_WEB_DEV_PORT ?? 18702),
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18700',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:18700',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
