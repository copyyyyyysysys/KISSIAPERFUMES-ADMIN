import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    cssMinify: true,
    sourcemap: false,
  },
  server: {
    proxy: {
      '/api': {
        target: 'https://kissia-api.sojafelipe1234.workers.dev',
        changeOrigin: true,
      },
    },
  },
});
