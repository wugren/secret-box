export interface LoginFields {
  account: HTMLInputElement;
  password: HTMLInputElement;
}

export interface CredentialFields {
  account: HTMLInputElement | null;
  password: HTMLInputElement | null;
  newPassword?: HTMLInputElement;
  confirmation?: HTMLInputElement;
}

const textTypes = ['text', 'email', 'tel'];
const boundary = 'form, fieldset, dialog, [role="form"], [role="group"], [role="dialog"]';
const accountName = /user(?:\s*name)?|login|account|e-?mail|phone|用户名|账号|帐号|邮箱|手机号/iu;
const signIn = /^(?:log\s*in|sign\s*in|登录|登入|登陆)$/iu;
const signOut = /^(?:log\s*out|log\s*off|sign\s*out|退出登录|退出登入|登出|注销登录)$/iu;
const actionControl = 'button, [role="button"], input[type="button"], input[type="submit"], a[href]';

export function label(element: Element): string {
  return (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().replace(/\s+/gu, ' ');
}

export function hasAutocomplete(input: HTMLInputElement, token: string): boolean {
  const tokens = input.autocomplete.toLowerCase().trim().split(/\s+/u);
  if (tokens.at(-1) === 'webauthn') tokens.pop();
  return tokens.at(-1) === token;
}

export function visible(input: HTMLInputElement): boolean {
  return !input.matches('[readonly]') && visibleControl(input);
}

export function formExited(region: Element, input: HTMLInputElement) {
  if (!region.isConnected) return true;
  if (!(region instanceof HTMLFormElement)) return !visible(input);
  return !Array.from(region.elements).some((control) => visibleControl(control) &&
    !control.matches('input[type="hidden"]'));
}

export function visibleControl(element: Element): boolean {
  return element.isConnected && !element.matches(':disabled') &&
    !element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]') &&
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
}

function actionLabel(element: Element) {
  return element instanceof HTMLInputElement ? element.value.trim() : label(element);
}

export function visibleText(element: Element) {
  if (!visibleControl(element)) return '';
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement && visibleControl(node.parentElement)) parts.push(node.textContent ?? '');
  }
  return parts.join('').trim().replace(/\s+/gu, ' ');
}

export function authenticationVisible() {
  return Array.from(document.querySelectorAll(actionControl)).some((control) =>
    visibleControl(control) && signOut.test(control instanceof HTMLInputElement || control.hasAttribute('aria-label')
      ? actionLabel(control) : visibleText(control)));
}

export function visibleLoginPasswords(root: Document | ShadowRoot = document) {
  return Array.from(root.querySelectorAll<HTMLInputElement>('input[type="password"], input[autocomplete]')).filter((input) =>
    password(input) && !hasAutocomplete(input, 'new-password') && visible(input));
}

export function scriptLoginControl(region: Element, subject?: Element) {
  for (let scope: Element | null = region; scope && scope !== document.body; scope = scope.parentElement) {
    if (scope !== region && Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="password"]')).some((input) =>
      !region.contains(input) && input.form !== region && visible(input))) return false;

    const controls = Array.from(scope.querySelectorAll(actionControl)).filter((control) =>
      (!control.closest('form') || control.closest('form') === region) &&
      !(control instanceof HTMLButtonElement && control.type === 'submit' && control.form) &&
      !(control instanceof HTMLInputElement && control.type === 'submit' && control.form) &&
      signIn.test(actionLabel(control)) && visibleControl(control));

    if (!controls.length) {
      const custom = Array.from(scope.querySelectorAll('div, span, [tabindex], [onclick]')).filter((control) =>
        (!control.closest('form') || control.closest('form') === region) &&
        !control.closest(actionControl) && !control.querySelector(actionControl) &&
        signIn.test(label(control)) && visibleControl(control) && getComputedStyle(control).cursor === 'pointer');
      controls.push(...custom.filter((control) => !custom.some((other) => other !== control && other.contains(control))));
    }
    if (controls.length) return controls.length === 1 && (!subject || controls[0].contains(subject));
    if (!(region instanceof HTMLFormElement) || (scope !== region && scope.matches(boundary))) return false;
  }
  return false;
}

function textAccount(input: HTMLInputElement): boolean {
  return textTypes.includes(input.type) && !hasAutocomplete(input, 'one-time-code') &&
    !hasAutocomplete(input, 'current-password') && !hasAutocomplete(input, 'new-password');
}

function password(input: HTMLInputElement): boolean {
  return !hasAutocomplete(input, 'one-time-code') &&
    (input.type === 'password' || (input.type === 'text' && hasAutocomplete(input, 'current-password')));
}

function namedAccount(input: HTMLInputElement): boolean {
  const labels = Array.from(input.labels ?? [], label).join(' ');
  return input.type === 'email' ||
    accountName.test(`${input.name} ${input.id} ${input.getAttribute('aria-label') ?? ''} ${labels}`);
}

export function nativeFields(form: HTMLFormElement): CredentialFields | null {
  if (!form.isConnected) return null;
  const inputs = Array.from(form.elements).filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && visible(element));
  const passwords = inputs.filter(password);
  const text = inputs.filter(textAccount);
  const username = text.filter((input) => hasAutocomplete(input, 'username'));
  const named = text.filter(namedAccount);
  const candidates = username.length ? username : named.length ? named : text;
  const account = candidates.length === 1 ? candidates[0] : null;
  const fresh = passwords.filter((input) => hasAutocomplete(input, 'new-password'));
  const current = passwords.filter((input) => hasAutocomplete(input, 'current-password'));
  if (fresh.length && fresh.length <= 2 && current.length === 1 && passwords.length === fresh.length + 1) {
    return { account, password: current[0], newPassword: fresh[0], confirmation: fresh[1] };
  }
  if (fresh.length) return null;
  if (passwords.length === 1 && (account || (!candidates.length && current.length === 1))) {
    return { account, password: passwords[0] };
  }
  if (!passwords.length && username.length === 1) return { account: username[0], password: null };
  return null;
}

export function unownedFields(region: Element): LoginFields | null {
  if (!region.isConnected || region instanceof HTMLFormElement) return null;
  const owner = region.matches(boundary) ? region : region.closest(boundary);
  const inputs = Array.from(region.querySelectorAll('input')).filter((input) =>
    !input.form && input.closest(boundary) === owner && visible(input));
  const passwords = inputs.filter(password);
  if (passwords.length !== 1 || inputs.some((input) => hasAutocomplete(input, 'new-password'))) return null;
  const usernames = inputs.filter((input) => textAccount(input) && hasAutocomplete(input, 'username'));
  const accounts = usernames.length ? usernames : inputs.filter((input) => textAccount(input) && namedAccount(input));
  if (accounts.length !== 1) return null;
  if (!hasAutocomplete(passwords[0], 'current-password') || usernames.length !== 1) {
    const login = Array.from(region.querySelectorAll('button, [role="button"], input[type="submit"]')).some((button) =>
      button.closest(boundary) === owner && !button.matches(':disabled, [aria-disabled="true"]') &&
      button.getClientRects().length > 0 &&
      signIn.test(button instanceof HTMLInputElement ? button.value.trim() : label(button)));
    if (!login) return null;
  }
  return { account: accounts[0], password: passwords[0] };
}

export function unownedRegion(input: HTMLInputElement): Element | null {
  const closestBoundary = input.closest(boundary);
  for (let region = input.parentElement; region && region !== document.body && region !== document.documentElement;
       region = region.parentElement) {
    const fields = unownedFields(region);
    if (fields && (fields.account === input || fields.password === input)) return region;
    if (region === closestBoundary) break;
  }
  return null;
}

export function shadowRootOf(element: Element): ShadowRoot | null {
  return element.shadowRoot ?? (element instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot(element) ?? null : null);
}

export function activeInput(root: Document | ShadowRoot): HTMLInputElement | null {
  let element = root.activeElement;
  while (element) {
    if (element instanceof HTMLInputElement) return element;
    element = shadowRootOf(element)?.activeElement ?? null;
  }
  return null;
}
