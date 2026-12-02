import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const root = fileURLToPath(new URL('./', import.meta.url));
const source = (name) => fileURLToPath(new URL(name, import.meta.url));
async function buildExtension(outDir) {
  await build({
    configFile: false,
    root,
    base: './',
    plugins: [react()],
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        input: {
          popup: source('popup.html'),
          hint: source('hint.html'),
          offscreen: source('offscreen.html'),
          background: source('background.ts'),
        },
        output: {
          entryFileNames: (entry) => entry.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        },
      },
    },
  });

  await build({
    configFile: false,
    root,
    build: {
      outDir,
      emptyOutDir: false,
      lib: { entry: source('content.ts'), formats: ['iife'], name: 'SecretBoxContent', fileName: () => 'content.js' },
    },
  });

  await copyFile(source('manifest.json'), join(outDir, 'manifest.json'));
}

if (process.argv[2] === '--pack') {
  const { packExtension } = await import('./pack.mjs');
  await packExtension(buildExtension);
} else {
  await buildExtension(source('dist'));
}
