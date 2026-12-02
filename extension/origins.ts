export function appOriginOf(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入已安装密匣的 HTTPS 首页地址');
  }
  return url.origin;
}

export function sitePermission(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) {
    throw new Error('仅支持 HTTPS 站点');
  }
  return `https://${url.hostname}/*`;
}
