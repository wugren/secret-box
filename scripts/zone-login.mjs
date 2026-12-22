import { createInterface } from 'node:readline';
import { buckyos, hashPassword, VerifyHubClient } from 'buckyos/node';

const SUDO_SECONDS = 600;
const TARGET = { kind: 'system', service_id: 'control-panel' };

class LoginError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function verifyHubUrl(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new LoginError('INVALID_ENDPOINT', `invalid Zone endpoint: ${endpoint}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LoginError('INVALID_ENDPOINT', `invalid Zone endpoint: ${endpoint}`);
  }
  const marker = url.pathname.indexOf('/kapi/');
  if (marker >= 0) url.pathname = `${url.pathname.slice(0, marker)}/kapi/verify-hub`;
  else if (url.pathname.endsWith('/kapi')) url.pathname = `${url.pathname}/verify-hub`;
  else url.pathname = `${url.pathname.replace(/\/$/, '')}/kapi/verify-hub`;
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

function parseArgs(argv) {
  const options = { endpoint: '', username: '' };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if ((arg === '--endpoint' || arg === '--username') && index + 1 < argv.length) {
      const value = argv[++index];
      if (arg === '--endpoint') options.endpoint = value;
      else options.username = value;
      continue;
    }
    throw new LoginError('USAGE', `unknown argument: ${arg}`);
  }
  if (!options.endpoint) throw new LoginError('USAGE', 'missing --endpoint');
  return options;
}

function readVisible(prompt) {
  return new Promise((resolve) => {
    const reader = createInterface({ input: process.stdin, output: process.stderr });
    reader.on('SIGINT', () => {
      reader.close();
      resolve(null);
    });
    reader.question(prompt, (answer) => {
      reader.close();
      resolve(answer);
    });
  });
}

function readSecret(prompt) {
  return new Promise((resolve, reject) => {
    const bytes = [];
    const finish = (error) => {
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(Buffer.from(bytes).toString('utf8'));
    };
    const onData = (chunk) => {
      for (const byte of chunk) {
        if (byte === 3) return finish(new Error('login canceled'));
        if (byte === 10 || byte === 13) return finish(null);
        if (byte === 8 || byte === 127) {
          bytes.pop();
          continue;
        }
        bytes.push(byte);
      }
    };
    process.stderr.write(prompt);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

async function login(options) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    throw new LoginError('NOT_A_TTY', 'interactive login requires a terminal');
  }
  const hint = options.username.trim();
  const usernamePrompt = hint ? `Username [${hint}]: ` : 'Username: ';
  const entered = await readVisible(usernamePrompt);
  if (entered === null) throw new LoginError('AUTH_REQUIRED', 'login canceled');
  const username = entered.trim() || hint;
  if (!username) throw new LoginError('AUTH_REQUIRED', 'username is required');
  let password;
  try {
    password = await readSecret('Password: ');
  } catch (error) {
    throw new LoginError('AUTH_REQUIRED', error instanceof Error ? error.message : 'login canceled');
  }
  if (!password) throw new LoginError('AUTH_REQUIRED', 'password is required');

  const nonce = Date.now();
  const verifyHub = new VerifyHubClient(new buckyos.kRPCClient(verifyHubUrl(options.endpoint)));
  verifyHub.setSeq(nonce);
  let response;
  try {
    response = await verifyHub.sudoByPassword({
      username,
      password: hashPassword(username, password, nonce),
      target: TARGET,
      login_nonce: nonce,
      expires_in_secs: SUDO_SECONDS,
    });
  } catch (error) {
    throw new LoginError('LOGIN_FAILED', error instanceof Error ? error.message : String(error));
  }
  const token = typeof response?.session_token === 'string' ? response.session_token.trim() : '';
  if (!token) throw new LoginError('LOGIN_FAILED', 'verify-hub returned no session token');
  return token;
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    const token = await login(options);
    await new Promise((resolve) => {
      process.stdout.write(JSON.stringify({ ok: true, data: { session_token: token } }) + '\n', resolve);
    });
  } catch (error) {
    const code = error instanceof LoginError ? error.code : 'LOGIN_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    await new Promise((resolve) => {
      process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }) + '\n', resolve);
    });
    process.exitCode = 1;
  }
}

await main();
