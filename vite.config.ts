import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(__dirname, 'src/web'),
  plugins: [react()],
  css: {
    postcss: path.resolve(__dirname, 'postcss.config.js'),
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/web'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '^/api/(?!.*\\.tsx?($|\\?))': 'http://127.0.0.1:4321',
      '/mcp': 'http://127.0.0.1:4321',
      '/lab': 'http://127.0.0.1:4321',
      '/health': 'http://127.0.0.1:4321',
    },
  },
});
