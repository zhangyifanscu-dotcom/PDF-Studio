import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 2500,
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
  },
});
