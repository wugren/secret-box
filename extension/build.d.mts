import type { Plugin } from 'vite';

export function extensionDownload(): Plugin;
export function buildExtension(outDir?: string, alias?: import('vite').AliasOptions): Promise<void>;
