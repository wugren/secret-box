import { navigationAddress, textFingerprint } from './protocol';

type DeclaredDestination = { address: string; origin: string; parameters: Record<string, string[]> };
export type DeclaredAuth = { service: DeclaredDestination; callback: DeclaredDestination; state: string };

function protocolUrl(value: string | undefined) {
  if (!value || value.length > 32_768 || !navigationAddress(value)) return;
  const url = new URL(value);
  if (!url.hash && url.searchParams.size <= 64 && !url.searchParams.has('error')) return url;
}

function uniqueParameter(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 && values[0].trim() ? values[0] : undefined;
}

export function isPayPalDeveloperLogin(value: string | undefined) {
  const url = protocolUrl(value);
  if (!url || url.origin !== 'https://www.paypal.com' || !/^\/signin(?:\/client)?\/?$/u.test(url.pathname) ||
      uniqueParameter(url, 'intent') !== 'developer') return false;
  const callback = protocolUrl(uniqueParameter(url, 'returnUri'));
  return !!callback && callback.origin === 'https://developer.paypal.com' &&
    /^\/dashboard\/?$/u.test(callback.pathname) && !callback.search;
}

export function isPayPalAuthenticationPage(address: string | undefined) {
  return !!address && /^https:\/\/www\.paypal\.com\/(?:signin|authflow)(?:\/|$)/u.test(address);
}

export function isPayPalAccountDashboard(address: string | undefined) {
  return !!address && /^https:\/\/www\.paypal\.com\/(?:myaccount|businessmanage)\/(?:summary|home)\/?$/u.test(address);
}

export function isPayPalAccountLogin(value: string | undefined) {
  if (!value || value.length > 32_768 || !/^https:\/\/www\.paypal\.com\/signin(?:\/client)?\/?$/u.test(navigationAddress(value) ?? '')) return false;
  const url = new URL(value);
  const intents = url.searchParams.getAll('intent');
  const returns = url.searchParams.getAll('returnUri');
  if (intents.length > 1 || (intents.length === 1 && intents[0] !== 'login') || returns.length > 1 ||
      url.searchParams.has('redirect_uri') || url.searchParams.has('client_id')) return false;
  if (!returns.length) return true;
  try {
    return !!returns[0].trim() && isPayPalAccountDashboard(navigationAddress(new URL(returns[0], url.origin).href));
  } catch {
    return false;
  }
}

function parameterFingerprints(url: URL) {
  const parameters: Record<string, string[]> = {};
  for (const [name, value] of url.searchParams) {
    const key = textFingerprint(name);
    (parameters[key] ??= []).push(textFingerprint(value));
  }
  return parameters;
}

function destination(url: URL): DeclaredDestination {
  return { address: url.origin + url.pathname, origin: url.origin, parameters: parameterFingerprints(url) };
}

function matches(target: DeclaredDestination, actual: URL) {
  if (target.address !== actual.origin + actual.pathname) return false;
  const parameters = parameterFingerprints(actual);
  return Object.entries(target.parameters).every(([key, values]) =>
    parameters[key]?.length === values.length && values.every((value, index) => parameters[key][index] === value));
}

export function readDeclaredAuth(value: string | undefined): DeclaredAuth | undefined {
  const request = protocolUrl(value);
  const service = request && protocolUrl(uniqueParameter(request, 'service'));
  if (!service || service.searchParams.has('ticket') || uniqueParameter(service, 'response_type') !== 'code' ||
      !uniqueParameter(service, 'client_id')) return;
  const state = uniqueParameter(service, 'state');
  const callback = protocolUrl(uniqueParameter(service, 'redirect_uri'));
  if (!state || !callback || callback.searchParams.has('code') || callback.searchParams.has('authorization_code') ||
      (request.searchParams.has('state') && uniqueParameter(request, 'state') !== state)) return;
  return { service: destination(service), callback: destination(callback), state: textFingerprint(state) };
}

export function isDeclaredService(declaration: DeclaredAuth, value: string) {
  const actual = protocolUrl(value);
  return !!actual && !!uniqueParameter(actual, 'ticket') && matches(declaration.service, actual);
}

export function isDeclaredAuthorization(declaration: DeclaredAuth, value: string) {
  const actual = protocolUrl(value);
  if (!actual || !matches(declaration.callback, actual)) return false;
  const state = uniqueParameter(actual, 'state');
  const codes = [...actual.searchParams.getAll('code'), ...actual.searchParams.getAll('authorization_code')];
  return !!state && textFingerprint(state) === declaration.state && codes.length === 1 && !!codes[0].trim();
}

export function isDeclaredReturn(declaration: DeclaredAuth, value: string) {
  const actual = protocolUrl(value);
  return actual?.origin === declaration.callback.origin &&
    !actual.searchParams.has('state') && !actual.searchParams.has('code') && !actual.searchParams.has('authorization_code');
}
