import suffixList from './public-suffix-list.dat?raw';

export function originOf(url: string): string | null {
  try {
    const value = new URL(url);
    return value.protocol === 'https:' || value.protocol === 'http:' ? value.origin : null;
  } catch {
    return null;
  }
}

let suffixRules: Set<string> | undefined;

function publicSuffixRules() {
  if (suffixRules) return suffixRules;
  suffixRules = new Set();
  for (const line of suffixList.split('\n')) {
    if (!line || line.startsWith('//')) continue;
    const rule = line.trim().split(/\s/u, 1)[0];
    if (!rule) continue;
    const prefix = rule.startsWith('!') ? '!' : rule.startsWith('*.') ? '*.' : '';
    suffixRules.add(prefix + new URL('https://' + rule.slice(prefix.length)).hostname);
  }
  return suffixRules;
}

function registrableDomain(hostname: string) {
  if (hostname.includes(':') || /^\d+(?:\.\d+){3}$/u.test(hostname)) return;
  const absolute = hostname.endsWith('.');
  const labels = (absolute ? hostname.slice(0, -1) : hostname).split('.');
  if (labels.length < 2 || labels.includes('')) return;
  const rules = publicSuffixRules();
  let suffixLength = 1;
  for (let index = 0; index < labels.length; index++) {
    const suffix = labels.slice(index).join('.');
    if (rules.has('!' + suffix)) {
      suffixLength = labels.length - index - 1;
      break;
    }
    if (rules.has(suffix)) suffixLength = Math.max(suffixLength, labels.length - index);
    if (index && rules.has('*.' + suffix)) suffixLength = Math.max(suffixLength, labels.length - index + 1);
  }
  if (labels.length > suffixLength) return labels.slice(-suffixLength - 1).join('.') + (absolute ? '.' : '');
}

function googleAccounts(host: string) {
  return ['accounts.google.com', 'myaccount.google.com'].some((domain) => domainIs(host, domain));
}

function domainIs(host: string, domain: string) {
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  return name === domain || name.endsWith('.' + domain);
}

// Chromium password-store PSL matching, including private registries and the Google account exception.
export function passwordOriginMatch(origin: string, source: string | null) {
  if (!source) return;
  if (origin === source) return 'exact';
  const target = new URL(origin);
  const stored = new URL(source);
  if (target.protocol !== stored.protocol || target.port !== stored.port) return;
  if (domainIs(target.hostname, 'google.com') && domainIs(stored.hostname, 'google.com')) {
    return googleAccounts(target.hostname) && googleAccounts(stored.hostname) ? 'psl' : undefined;
  }
  const domain = registrableDomain(target.hostname);
  if (domain && domain === registrableDomain(stored.hostname)) return 'psl';
}
