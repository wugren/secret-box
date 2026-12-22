import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { extensionDownload } from './extension/build.mjs';

export default defineConfig({
  root: 'app',
  plugins: [react(), extensionDownload()],
  base: './',
  build: {
    outDir: '../web/dist',
    emptyOutDir: true,
  },
});
