import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const reader = fileURLToPath(new URL('./native-password-prompt.ps1', import.meta.url));
export const inspectNativePrompts = process.env.SECRET_BOX_NATIVE_PROMPTS === '1';

export async function nativePromptReader(context) {
  const session = await context.browser().newBrowserCDPSession();
  let browserProcess;
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    browserProcess = processInfo.find(({ type }) => type === 'browser').id;
  } finally {
    await session.detach();
  }
  return async (confirmSave = false, suggestion) => {
    const { stdout } = await execute('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-File', reader, String(browserProcess), ...(confirmSave ? ['-ConfirmSave'] : []),
      ...(suggestion ? ['-Suggestion', suggestion] : []),
    ], { windowsHide: true, timeout: 15_000 });
    return JSON.parse(stdout);
  };
}
