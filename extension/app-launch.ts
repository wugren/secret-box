type InstalledApp = { app_id?: unknown; app_instance_id?: unknown; web_hosts?: unknown };

export function selectAppInstance(result: unknown, appId: string, host: string): string {
  const apps = (result as { apps?: unknown } | null)?.apps;
  const matches = Array.isArray(apps) ? apps.filter((app: InstalledApp | null) =>
    app?.app_id === appId && Array.isArray(app.web_hosts) && app.web_hosts.includes(host)) : [];
  const instance = matches.length === 1 ? matches[0].app_instance_id : undefined;
  if (typeof instance !== 'string' || !instance.startsWith(appId + '@') ||
      !/^[^@\s]+$/.test(instance.slice(appId.length + 1))) {
    throw new Error('无法确定密匣应用实例，请检查节点上的安装和访问权限');
  }
  return instance;
}

// Return a canonical URL built only from the expected site and the one-time ticket.
export function checkedAppCallback(value: unknown, origin: string): string {
  const invalid = new Error('密匣登录回调无效，请重试');
  if (typeof value !== 'string') throw invalid;
  let url: URL;
  try { url = new URL(value); } catch { throw invalid; }
  const nonce = url.searchParams.get('nonce');
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password ||
      url.pathname !== '/sso_callback' || url.hash || url.searchParams.size !== 2 ||
      !nonce || !/^\d{1,20}$/.test(nonce) || BigInt(nonce) > 0xffffffffffffffffn ||
      url.searchParams.get('redirect_url') !== origin + '/') throw invalid;
  const callback = new URL('/sso_callback', origin);
  callback.searchParams.set('nonce', nonce);
  callback.searchParams.set('redirect_url', origin + '/');
  return callback.href;
}
