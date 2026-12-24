import type { Binding } from './protocol';

export function appOriginOf(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入已安装密匣的 HTTPS 首页地址');
  }
  return url.origin;
}

export function passwordManagementUrl(binding: Pick<Binding, 'appOrigin' | 'zoneHost'>): string {
  const origin = appOriginOf(binding.appOrigin);
  const zone = binding.zoneHost.toLowerCase();
  // Only the Zone and system sites need the app subdomain. Keep direct app bindings intact.
  if (origin === `https://${zone}` || origin === `https://sys.${zone}`) {
    return `https://secret-box.${zone}`;
  }
  return origin;
}

export function sitePermission(origin: string): string {
  const url = new URL(origin);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin || url.username || url.password) {
    throw new Error('仅支持 HTTP(S) 站点');
  }
  return `${url.protocol}//${url.hostname}/*`;
}
