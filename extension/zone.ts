import { bucket, buckyos, parseCurrentIdentity, parseSessionTokenClaims } from 'buckyos';
import { vaultBucketId } from '../shared/vault/identity';
import { VaultStorage } from '../shared/vault/storage';
import type { Binding } from './protocol';
import { appOriginOf } from './origins';

type AccountSession = { binding: Binding; token: string; expiresAt: number };
const FETCH_TIMEOUT = 10_000;

export class ZoneAuthorizationError extends Error {}

export class ZoneAccess {
  private session?: AccountSession;
  private refresh?: Promise<AccountSession>;
  private readonly appOrigin: string;

  constructor(appOrigin: string) {
    this.appOrigin = appOriginOf(appOrigin);
  }

  async account(): Promise<Binding> {
    if (!this.refresh) {
      this.session = undefined;
      this.refresh = this.refreshSession().finally(() => { this.refresh = undefined; });
    }
    return (await this.refresh).binding;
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
    const response = await fetch(`${this.appOrigin}/sso_refresh`, {
      method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (response.status === 401 || response.status === 403) throw new ZoneAuthorizationError('请先打开网页 App 登录 BuckyOS，再连接保险箱');
    if (!response.ok) throw new Error('BuckyOS 会话暂不可用，请重试');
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
