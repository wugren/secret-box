import { copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { packExtension } from './pack.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const source = (name) => fileURLToPath(new URL(name, import.meta.url));
export async function buildExtension(outDir = source('dist'), alias) {
  await build({
    configFile: false,
    root,
    resolve: { alias },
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
    resolve: { alias },
    build: {
      outDir,
      emptyOutDir: false,
      lib: { entry: source('content.ts'), formats: ['iife'], name: 'SecretBoxContent', fileName: () => 'content.js' },
    },
  });

  await copyFile(source('manifest.json'), join(outDir, 'manifest.json'));
}

// Use the same AppDoc aliases as the web build, including temporary channel metadata.
export function extensionDownload() {
  const fileName = 'downloads/secret-box-extension.zip';
  let config;
  const archive = () => packExtension((dir) => buildExtension(dir, config.resolve.alias), { release: false });
  return {
    name: 'secret-box-extension-download',
    configResolved(resolved) {
      config = resolved;
    },
    async buildStart() {
      if (config.command !== 'build') return;
      execFileSync(process.execPath, [source('../node_modules/typescript/bin/tsc'), '-p', source('tsconfig.json')], {
        stdio: 'inherit',
      });
      this.emitFile({ type: 'asset', fileName, source: await archive() });
    },
    configureServer(server) {
      let pending;
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' || req.url?.split('?')[0] !== '/' + fileName) return next();
        try {
          pending ??= archive().finally(() => { pending = undefined; });
          const bytes = await pending;
          res.setHeader('Content-Type', 'application/zip');
          res.setHeader('Cache-Control', 'no-store');
          res.end(bytes);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
