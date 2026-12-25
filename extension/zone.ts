import { bucket, buckyos, parseCurrentIdentity, parseSessionTokenClaims } from 'buckyos';
import { APP_ID, vaultBucketId } from '../shared/vault/identity';
import { VaultError } from '../shared/vault/errors';
import { VaultStorage } from '../shared/vault/storage';
import type { Binding } from './protocol';
import { appOriginOf, passwordManagementUrl } from './origins';
import { checkedAppCallback, selectAppInstance } from './app-launch';

type AccountSession = { binding: Binding; token: string; expiresAt: number };
const FETCH_TIMEOUT = 10_000;
const SESSION_REFRESH_MARGIN = 30_000;

export class ZoneAuthorizationError extends Error {}
export class ZoneUnavailableError extends Error {}

const AUTH_CODES = new Set(['unauthorized', 'forbidden', 'auth_required', 'login_required', 'token_expired',
  'invalid_token', 'access_denied', 'session_expired', 'permission_denied']);
const AUTH_MESSAGE_RE = /请先打开网页 App 登录 BuckyOS|BuckyOS 登录已失效|BuckyOS 会话已失效|BuckyOS 会话已过期|BuckyOS 账号已切换|当前网页未使用可访问保险箱的 BuckyOS 账号|会话已失效|重新登录后再连接/u;

function authStatus(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as { status?: unknown; code?: unknown; data?: unknown; message?: unknown };
  if (row.status === 401 || row.status === 403) return true;
  if (typeof row.code === 'string' && AUTH_CODES.has(row.code.toLowerCase())) return true;
  if (typeof row.message === 'string' && AUTH_MESSAGE_RE.test(row.message)) return true;
  if (row.data && typeof row.data === 'object') {
    const data = row.data as { status?: unknown; code?: unknown };
    if (data.status === 401 || data.status === 403) return true;
    if (typeof data.code === 'string' && AUTH_CODES.has(data.code.toLowerCase())) return true;
  }
  return false;
}

export function isAuthorizationFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    if (current instanceof ZoneAuthorizationError || authStatus(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isZoneUnreachable(error: unknown): boolean {
  if (!error || isAuthorizationFailure(error)) return false;
  if (error instanceof ZoneUnavailableError) return true;
  if (error instanceof VaultError) return error.code === 'storage_unavailable';
  if (error instanceof TypeError) return true;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')) return true;
  return error instanceof Error && /failed to fetch|networkerror|network request failed|load failed/i.test(error.message);
}

export class ZoneAccess {
  private session?: AccountSession;
  private refresh?: Promise<AccountSession>;
  private readonly appOrigin: string;

  constructor(appOrigin: string) {
    this.appOrigin = appOriginOf(appOrigin);
  }

  private currentSession(force = false): Promise<AccountSession> {
    if (!force && this.session && this.session.expiresAt > Date.now() + SESSION_REFRESH_MARGIN) {
      return Promise.resolve(this.session);
    }
    if (!this.refresh) {
      this.session = undefined;
      this.refresh = this.refreshSession().finally(() => { this.refresh = undefined; });
    }
    return this.refresh;
  }

  async account(options: { refresh?: boolean } = {}): Promise<Binding> {
    return (await this.currentSession(options.refresh === true)).binding;
  }

  async prepareAppLaunch(binding: Binding): Promise<string> {
    const loginRequired = new ZoneAuthorizationError('BuckyOS 会话已失效，请重新登录后再打开密匣');
    const unavailable = new Error('无法连接 BuckyOS 获取密匣授权，请重试');
    const boundSession = async () => {
      const session = await this.currentSession(true).catch(error => {
        throw error instanceof ZoneAuthorizationError ? loginRequired : unavailable;
      });
      if (session.binding.userId !== binding.userId || session.binding.appOrigin !== binding.appOrigin ||
          session.binding.zoneHost !== binding.zoneHost) {
        throw new ZoneAuthorizationError('BuckyOS 账号或节点已切换，请重新绑定');
      }
      return session;
    };
    const session = await boundSession();
    const origin = passwordManagementUrl(binding);
    if (origin === this.appOrigin) return origin;

    // Only a control-panel session may delegate login to a different site.
    const endpoint = this.appOrigin + '/kapi/control-panel';
    const rpc = new buckyos.kRPCClient(endpoint, session.token, null, {
      fetcher: (_, init) => fetch(endpoint, {
        ...init, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT),
      }),
    });
    // RPC exceptions can include server-supplied text. Only report known outcomes to the UI.
    const denied = new Error('当前账号无权打开密匣');
    function fail(error: { data?: { status?: number } }): never {
      if (error?.data?.status === 401) throw loginRequired;
      if (error?.data?.status === 403) throw denied;
      throw unavailable;
    }
    const apps = await rpc.call('apps.list', {}).catch(fail);
    const instance = selectAppInstance(apps, APP_ID, new URL(origin).hostname.split('.')[0]);
    const result = await rpc.call('auth.prepare_app_launch', {
      app_instance_id: instance, redirect_url: origin + '/',
    }).catch(fail) as { status?: string; callback_url?: unknown } | null;
    switch (result?.status) {
      case 'ready': {
        const callback = checkedAppCallback(result.callback_url, origin);
        // Drain any older refresh so the identity check starts after authorization.
        if (this.refresh) await this.refresh.catch(() => undefined);
        await boundSession();
        return callback;
      }
      case 'source_session_inactive': throw loginRequired;
      case 'access_denied': throw denied;
      default: throw new Error('无法获取密匣登录授权，请检查应用安装和访问权限');
    }
  }

  storage(userId: string): VaultStorage {
    const url = `${this.appOrigin}/kapi/${bucket.BUCKET_SERVICE_NAME}/`;
    const sessionTokenProvider = async () => {
      if (this.refresh) await this.refresh;
      const session = this.session;
      if (!session || session.expiresAt <= Date.now()) throw new ZoneAuthorizationError('BuckyOS 会话已过期，请重试');
      if (session.binding.userId !== userId) throw new ZoneAuthorizationError('BuckyOS 账号已切换，请重新绑定');
      return session.token;
    };
    const fetcher: typeof fetch = (input, init) => {
      const urlValue = input instanceof Request ? input.url : input;
      if (new URL(urlValue).origin !== this.appOrigin) throw new Error('保险箱请求来源不匹配');
      const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
      const original = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = original ? AbortSignal.any([original, timeout]) : timeout;
      return fetch(input, { ...init, signal, redirect: 'error', credentials: 'omit' });
    };
    const rpc = new buckyos.kRPCClient(url, null, null, { sessionTokenProvider, fetcher });
    const client = new bucket.BucketClient(rpc, {
      dataPlaneBase: this.appOrigin, sessionTokenProvider, fetcher,
    });
    return new VaultStorage(vaultBucketId(userId), client);
  }

  private async refreshSession(): Promise<AccountSession> {
    let response: Response;
    try {
      response = await fetch(`${this.appOrigin}/sso_refresh`, {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT),
      });
    } catch {
      throw new ZoneUnavailableError('无法连接 BuckyOS，请检查网络后重试');
    }
    if (response.status === 401 || response.status === 403) throw new ZoneAuthorizationError('请先打开网页 App 登录 BuckyOS，再连接保险箱');
    if (!response.ok) throw new ZoneUnavailableError('BuckyOS 会话暂不可用，请重试');
    const payload = await response.json() as { identity?: unknown; session_token?: unknown } | null;
    const token = typeof payload?.session_token === 'string' ? payload.session_token.trim() : '';
    const identity = parseCurrentIdentity(payload?.identity);
    const claims = token ? parseSessionTokenClaims(token) : null;
    if (identity?.kind !== 'account' || typeof identity.zone_host !== 'string' || !identity.zone_host ||
        claims?.sub !== identity.user_id || !Number.isFinite(claims.exp) || !claims.exp || claims.exp * 1000 <= Date.now()) {
      throw new ZoneAuthorizationError('当前网页未使用可访问保险箱的 BuckyOS 账号');
    }
    this.session = {
      binding: { appOrigin: this.appOrigin, zoneHost: identity.zone_host, userId: identity.user_id,
        label: typeof identity.show_name === 'string' && identity.show_name ? identity.show_name : identity.user_id },
      token,
      expiresAt: claims.exp * 1000,
    };
    return this.session;
  }
}
