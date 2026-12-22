import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build, normalizePath } from 'vite';

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const run = (...args) => execFileSync(process.execPath, args, { stdio: 'inherit' });
const channel = process.argv[2];
const publish = channel === 'production' && process.argv[3] === '--publish';
if (!publish && (!['dev', 'production'].includes(channel) || process.argv.length !== 3)) {
  throw new Error('Use npm run pack_dev or npm run pack_production');
}

const ownerDid = /^did:bns:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const webZone = /^did:web:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

async function localChannel() {
  const root = process.env.BUCKYOS_ROOT || (process.platform === 'win32' ? 'C:\\buckyos' : '/opt/buckyos');
  const path = join(root, 'etc', 'node_identity.json');
  let node;
  try {
    node = await readJson(path);
  } catch {
    throw new Error(`Cannot read local Zone from ${path}. Check BUCKYOS_ROOT and node_identity.json.`);
  }
  const zone = node?.zone_did;
  const owner = node?.owner_did ?? zone;
  if (typeof zone !== 'string' || !(ownerDid.test(zone) || webZone.test(zone)) ||
      typeof owner !== 'string' || !ownerDid.test(owner)) {
    throw new Error(`Invalid zone_did or owner_did in ${path}. Expected a Zone DID and a single-label BNS owner.`);
  }
  // Never carry the node's other fields (or a previous machine's settings) into the build.
  const config = { profile: 'dev', zone, owner };
  await mkdir('channels', { recursive: true });
  const temp = `channels/dev.json.${process.pid}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    await rename(temp, 'channels/dev.json');
  } finally {
    await rm(temp, { force: true });
  }
  return config;
}

const { profile, owner } = channel === 'dev' ? await localChannel() : await readJson('channels/production.json');
if (profile !== channel || typeof owner !== 'string' || !ownerDid.test(owner)) {
  throw new Error('Invalid profile or owner in channels/production.json');
}
const app = await readJson('dapp_meta/app.json');
const pikg = await readJson('dapp_meta/pikg.json');
app.owner = owner;
app.author = owner;
app.did = `did:bns:${app.name}.${owner.slice('did:bns:'.length)}`;
const filename = `${app.name}-${app.version}.pikg`;
pikg.pikg_file = filename;
pikg.output_dir = '../dapp_dist';
pikg.sub_pkgs.web.source = { type: 'path', path: '../web/dist' };

console.log(`[${profile}] ${app.did} v${app.version}`);
run('node_modules/typescript/bin/tsc', '--noEmit');
const output = resolve('dist', channel);
await mkdir(output, { recursive: true });
const work = await mkdtemp(join(output, '.build-'));
try {
  const meta = join(work, 'dapp_meta');
  const dist = join(work, 'dapp_dist');
  await mkdir(meta);
  const appJson = normalizePath(join(meta, 'app.json'));
  await writeFile(appJson, JSON.stringify(app, null, 2));
  await writeFile(join(meta, 'pikg.json'), JSON.stringify(pikg, null, 2));

  // Pin the vault's metadata import to the same AppDoc used for this package.
  const bundle = await build({
    resolve: { alias: [{ find: /^(?:\.\.\/)+dapp_meta\/app\.json$/, replacement: appJson }] },
    build: { outDir: join(work, 'web/dist') },
  });
  if (!bundle.output.some((item) => item.type === 'chunk' && item.moduleIds.includes(appJson))) {
    throw new Error('Web build did not use the channel AppDoc');
  }

  const cli = 'node_modules/buckyos/cli/launcher.mjs';
  run(cli, 'pikg', 'build', meta);
  run(cli, 'pikg', 'pack', dist);
  if (publish) {
    const { publishProduction } = await import('./publish-production.mjs');
    await publishProduction(join(dist, filename), app, process.argv.slice(4));
  } else {
    await rename(join(dist, filename), join(output, filename));
    console.log(`[${profile}] ${join(output, filename)}`);
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
