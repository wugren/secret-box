import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

const windows = process.platform === 'win32';
const root = process.env.BUCKYOS_ROOT || (windows ? 'C:\\buckyos' : '/opt/buckyos');
const cli = resolve(root, 'bin', windows ? 'buckyos.cmd' : 'buckyos');
const domain = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const safeCodes = new Set(['PROFILE_NOT_FOUND', 'AUTH_REQUIRED', 'PERMISSION_DENIED', 'SUDO_REQUIRED',
  'SERVICE_UNAVAILABLE', 'INVALID_PACKAGE', 'CONFLICT', 'VERSION_CONFLICT']);
const preSubmitCodes = new Set(['PIKG_NOT_FOUND', 'PIKG_READ_FAILED', 'PIKG_UPLOAD_FAILED', 'PIKG_WRITE_FAILED',
  'PIKG_TOO_LARGE', 'PIKG_DIGEST_MISMATCH', 'INVALID_PIKG', 'INVALID_PIKG_SOURCE']);
const authRefusals = ['Invalid password', 'Invalid nonce', 'Login nonce already used'];
const unconfirmed = 'Publication failed or unconfirmed. Check the shelf for version conflicts or partial changes before retrying.';

function classifyFailure(response) {
  const error = response?.error;
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (authRefusals.some(reason => message.includes(reason))) return { kind: 'auth', hint: 'AUTH_FAILED' };
  if (code === 'AUTH_REQUIRED' || code === 'SUDO_REQUIRED') return { kind: 'auth', hint: code };
  if (preSubmitCodes.has(code)) return { kind: 'not-submitted', hint: code };
  if (code === 'PERMISSION_DENIED' || code === 'CONFLICT' || code === 'VERSION_CONFLICT' ||
      message.includes('same_version_different_content')) {
    return { kind: 'rejected', hint: code === 'PERMISSION_DENIED' || code === 'CONFLICT' ? code : 'VERSION_CONFLICT' };
  }
  if (safeCodes.has(code) || code === 'TIMEOUT') return { kind: 'unknown', hint: code };
  return { kind: 'unknown', hint: '' };
}

function publishFailure({ kind, hint }) {
  if (kind === 'auth') return 'Sign-in for publication failed; nothing was published.';
  if (kind === 'not-submitted') return 'Publication was not submitted; nothing was published.';
  if (kind === 'rejected') {
    return hint === 'PERMISSION_DENIED'
      ? 'The Zone refused the publication; nothing was changed.'
      : 'The shelf refused the package as a same-version content conflict; nothing was changed. Publish a new version or unpublish it first.';
  }
  return unconfirmed;
}

function invoke(args, failure) {
  // The Windows launcher is a batch file. Only pass fixed flags, host names and relative package paths.
  if (windows && (/[%"!\r\n]/.test(cli) || args.some(arg => !/^[a-zA-Z0-9._:/\\-]+$/.test(arg)))) {
    throw new Error('Unsafe BuckyOS command path or argument.');
  }
  const params = ['--output', 'json', ...args];
  const result = spawnSync(windows ? 'cmd.exe' : cli, windows
    ? ['/d', '/s', '/c', '""' + cli + '" ' + params.join(' ') + '"']
    : params, {
    windowsVerbatimArguments: windows,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', process.stdin.isTTY ? 'inherit' : 'pipe'],
  });
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    // Never include CLI output, profile contents or a raw exception in a release error.
  }
  if (result.status !== 0 || response?.ok !== true || !response.data) {
    const classified = classifyFailure(response);
    const message = typeof failure === 'function' ? failure(classified) : failure;
    throw new Error(message + (classified.hint ? ' ' + classified.hint : ''));
  }
  return response.data;
}

export function validatePackage(info, app) {
  const packed = info?.app;
  if (info?.valid !== true || !packed || packed.name !== app.name || packed.owner !== app.owner ||
      packed.did !== app.did || packed.version !== app.version ||
      !/^sha256:[a-f0-9]{64}$/.test(info.pikg_digest) || !packed.app_doc_object_id) {
    throw new Error('Invalid production package or unexpected App DID, owner or version.');
  }
}

function target(args) {
  const profile = args.length === 0;
  if (!profile && (args.length !== 2 || args[0] !== '--zone')) {
    throw new Error('Usage: npm run publish:production [-- --zone <domain>]');
  }
  const config = profile
    ? invoke(['config', 'get', '--profile-name', 'production'], 'Configure the production profile or pass --zone <domain>.').value
    : { zone: args[1] };
  const zone = config?.zone;
  if (typeof zone !== 'string' || !domain.test(zone) ||
      (config.endpoint && config.endpoint !== 'https://' + zone && config.endpoint !== 'https://' + zone + '/') ||
      (config.default_protocol && config.default_protocol !== 'https://')) {
    throw new Error('Expected a production Zone domain with a matching HTTPS endpoint.');
  }
  const endpoint = 'https://' + zone;
  return { zone, endpoint, flags: [...(profile ? ['--profile', 'production'] : []), '--zone', zone, '--endpoint', endpoint] };
}

async function verifyZone(endpoint, owner) {
  // whoami.zone echoes the CLI configuration. Check the public Zone identity before login.
  try {
    const response = await fetch(endpoint + '/kapi/control-panel', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'zone.presentation.get', params: {}, sys: [Date.now()] }),
    });
    const body = await response.json();
    if (response.ok && !body.error && body.result?.zone_did === owner) return;
  } catch {
    // A missing or unreadable identity must stop publication.
  }
  throw new Error('Cannot verify production Zone ' + owner + ' at ' + endpoint + '.');
}

export async function publishProduction(file, app, args) {
  const spec = invoke(['command', 'describe', 'app', 'publish'], 'Check BUCKYOS_ROOT and the installed BuckyOS CLI.');
  if (spec.syntax !== 'buckyos app publish <pikg>') throw new Error('Install a BuckyOS CLI supporting app publish <pikg>.');
  const path = relative(process.cwd(), file);
  const info = invoke(['pikg', 'info', path], 'Cannot inspect the newly built PIKG.');
  validatePackage(info, app);
  const { zone, endpoint, flags } = target(args);
  await verifyZone(endpoint, app.owner);
  const user = invoke([...flags, 'auth', 'whoami'], 'Cannot authenticate with the production Zone.');
  if (user.zone !== zone || user.principal_kind !== 'user' || !user.principal) {
    throw new Error('Expected a signed-in user on the production Zone.');
  }

  console.log('Publishing ' + app.did + ' v' + app.version + ' to ' + endpoint + ' (' + info.pikg_digest + ')');
  console.log('Sign in again when prompted; the CLI signs in separately to publish and may ask to confirm with your password.');
  const { entry, did } = invoke([...flags, 'app', 'publish', path], publishFailure);
  if (!entry || entry.version !== app.version || entry.pikg_digest !== info.pikg_digest ||
      entry.app_doc_object_id !== info.app.app_doc_object_id) throw new Error(unconfirmed);
  if (did?.published !== true || did.app_did !== app.did) {
    const reason = ['not_in_zone', 'owner_mismatch', 'older_than_published', 'conflicts_with_published',
      'exp_not_standard', 'signer_unavailable', 'write_failed'].includes(did?.reason) ? did.reason : 'unconfirmed';
    throw new Error('Package is on the shelf, but App DID publication failed or could not be verified: ' + reason);
  }
  console.log('Published ' + app.did + ' v' + entry.version + ' and verified App DID publication.');
}
