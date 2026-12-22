import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';

const releases = fileURLToPath(new URL('./releases/', import.meta.url));

async function addDirectory(writer, directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      await addDirectory(writer, path, `${name}/`);
    } else if (entry.isFile()) {
      await writer.add(name, new Uint8ArrayReader(await readFile(path)));
    } else {
      throw new Error(`扩展构建目录包含无法打包的条目 ${name}`);
    }
  }
}

export async function packExtension(buildExtension, { release = true } = {}) {
  await mkdir(releases, { recursive: true });
  const releaseDir = await realpath(releases);
  const buildDir = await realpath(await mkdtemp(join(releaseDir, '.build-')));
  if (dirname(buildDir) !== releaseDir) throw new Error('扩展临时构建目录位于发布目录之外');

  try {
    await buildExtension(buildDir);
    const manifest = JSON.parse(await readFile(join(buildDir, 'manifest.json'), 'utf8'));
    const version = manifest?.version;
    if (typeof version !== 'string' || !/^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$/.test(version)) {
      throw new Error('扩展 Manifest 缺少有效的版本号');
    }

    const archive = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await addDirectory(archive, buildDir);
    const bytes = await archive.close();
    if (!release) return bytes;

    const filename = `secret-box-extension-${version}.zip`;
    const temporary = join(buildDir, filename);
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, join(releaseDir, filename));
    console.log(`扩展发布包已生成：extension/releases/${filename}`);
    return bytes;
  } finally {
    await rm(buildDir, { recursive: true, force: true }).catch((error) => {
      console.warn(`无法清理扩展临时构建目录 ${buildDir}`, error.message);
    });
  }
}
