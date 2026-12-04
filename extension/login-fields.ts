import { htmlUsernameCandidates } from './username-context';

export interface LoginFields {
  account: HTMLInputElement;
  password: HTMLInputElement;
}

export interface CredentialFields {
  account: HTMLInputElement | null;
  password: HTMLInputElement | null;
  newPassword?: HTMLInputElement;
  confirmation?: HTMLInputElement;
  acceptsWebAuthn?: boolean;
  onlyForFallback?: boolean;
}

export type ParseMode = 'filling' | 'saving';
type InputValue = (field: HTMLInputElement) => string;
type FieldInteraction = (field: HTMLInputElement) => 'typed' | 'filled' | undefined;
const currentValue: InputValue = (field) => field.value;
const observedPasswords = new WeakSet<HTMLInputElement>();
const textTypes = ['text', 'email', 'tel', 'url', 'search', 'number'];
const boundary = 'form, fieldset, dialog, [role="form"], [role="group"], [role="dialog"]';
const accountName = /user(?:\s*name)?|login|account|e-?mail|phone|用户名|账号|帐号|邮箱|手机号/iu;
const passwordName = /pass(?:word|code)|pas(?:word|code)|pswrd|psw|pswd|pwd|parole|watchword|pasahitza|parol|lozinka|sifr|contrasenya|heslo|adgangskode|losen|wachtwoord|paswoord|salasana|passe|contrasinal|passwort|jelszo|sandi|signum|slaptazodis|kata|passord|haslo|senha|geslo|contrasena|khau/iu;
const otpName = /(?:\b|_)(?:otp|otc|totp|sms|2fa|mfa)(?:\b|_)|one.?time|verif(?:y|ication)?.?code|(?:\b|_)vcode|(?:second|two|2).?factor|wfls-token|email_code|captcha|验证码/iu;
const otpWithCompanion = /(?:otp|otc|totp|sms|2fa|mfa).?(?:code|token|input|val|pin|login|verif|pass|pwd|psw|auth|field)|(?:verif(?:y|ication)?|email|phone|text|login|input|txt|user|sms|mfa).?(?:otp|otc|totp|sms|2fa|mfa)/iu;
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

function credentialAutocomplete(input: HTMLInputElement) {
  if (textTypes.includes(input.type) && hasAutocomplete(input, 'username')) return true;
  const passwordInput = input.type === 'password' || (input.type === 'text' && observedPasswords.has(input));
  return passwordInput && (hasAutocomplete(input, 'current-password') || hasAutocomplete(input, 'new-password'));
}

function acceptsWebAuthn(input: HTMLInputElement) {
  return /(?:^|\s)webauthn\s*$/iu.test(input.autocomplete);
}

export function visible(input: HTMLInputElement): boolean {
  return !input.readOnly && visibleControl(input);
}

export function formExited(region: Element | ShadowRoot, field: HTMLInputElement) {
  if (!region.isConnected) return true;
  const controls = region instanceof HTMLFormElement ? Array.from(region.elements) : [field];
  return !controls.some(focusable);
}

function hasBlockedAncestor(element: Element, selector: string): boolean {
  for (let current: Element | null = element; current;) {
    if (current.matches(selector)) return true;
    const parent: ParentNode | null = current.assignedSlot ?? current.parentNode;
    current = parent instanceof Element ? parent : parent instanceof ShadowRoot ? parent.host : null;
  }
  return false;
}

function focusable(control: Element) {
  return control.isConnected && !control.matches(':disabled, input[type="hidden"]') &&
    !hasBlockedAncestor(control, '[hidden], [inert]') && control.getClientRects().length > 0 &&
    getComputedStyle(control).visibility === 'visible' &&
    (control.matches('input, select, textarea, button, a[href], [contenteditable="true"], [tabindex]') ||
      (control instanceof HTMLElement && control.tabIndex >= 0));
}

export function visibleControl(element: Element): boolean {
  return element.isConnected && !element.matches(':disabled') &&
    !hasBlockedAncestor(element, '[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]') &&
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

function* credentialInputs(root: Document | ShadowRoot) {
  const roots: (Document | ShadowRoot)[] = [root];
  for (const current of roots) {
    for (const element of current.querySelectorAll('*')) {
      const shadow = shadowRootOf(element);
      if (shadow) roots.push(shadow);
      if (element instanceof HTMLInputElement) yield element;
    }
  }
}

export function visibleLoginPasswords(root: Document | ShadowRoot = document) {
  return Array.from(credentialInputs(root)).filter((field) => password(field) && visible(field));
}

export function visibleVerificationInputs(root: Document | ShadowRoot = document) {
  return Array.from(credentialInputs(root)).filter((field) => oneTimeCode(field) && visible(field));
}

export function visibleLoginUsernames(root: Document | ShadowRoot = document) {
  return Array.from(credentialInputs(root)).filter((field) => hasAutocomplete(field, 'username') && visible(field));
}

export function visibleCredentialRegions(root: Document | ShadowRoot = document) {
  const regions = new Set<Element | ShadowRoot>();
  for (const field of credentialInputs(root)) {
    if (field.type !== 'password' && !hasAutocomplete(field, 'username') &&
        !acceptsWebAuthn(field) && !passwordName.test(field.name) && !passwordName.test(field.id)) continue;
    const region = field.form ?? unownedRegion(field);
    if (region) regions.add(region);
  }
  return Array.from(regions).filter((region) =>
    (region instanceof HTMLFormElement ? Array.from(region.elements) : unownedControls(region)).some(focusable));
}

function textAccount(input: HTMLInputElement): boolean {
  return textTypes.includes(input.type) && !nonCredentialField(input) &&
    !hasAutocomplete(input, 'current-password') && !hasAutocomplete(input, 'new-password');
}

export function oneTimeCode(input: HTMLInputElement) {
  if (hasAutocomplete(input, 'one-time-code')) return true;
  if (credentialAutocomplete(input)) return false;
  const labels = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`;
  return otpName.test(labels) || otpWithCompanion.test(labels);
}

function passwordControl(input: HTMLInputElement): boolean {
  if (input.type === 'password') observedPasswords.add(input);
  return input.type === 'password' || (input.type === 'text' && observedPasswords.has(input) &&
    (hasAutocomplete(input, 'current-password') || hasAutocomplete(input, 'new-password')));
}

function password(input: HTMLInputElement): boolean {
  return passwordControl(input) && !nonCredentialField(input);
}

function explicitNonCredentialField(input: HTMLInputElement) {
  return hasAutocomplete(input, 'one-time-code') || /(?:^|\s)cc-\S+(?=\s|$)/iu.test(input.autocomplete);
}

function nonCredentialField(input: HTMLInputElement) {
  if (credentialAutocomplete(input)) return false;
  const identity = `${input.name} ${input.id}`;
  return explicitNonCredentialField(input) || oneTimeCode(input) ||
    /cvn|cvv|cvc|csc|cvd|ccv|c-v-v|card[ _-]?(?:code|pin)|security[ _-]?(?:code|value|number)|ssn|social[ _-]?security/iu.test(identity);
}

function namedAccount(input: HTMLInputElement): boolean {
  const labels = Array.from(input.labels ?? [], label).join(' ');
  return input.type === 'email' ||
    accountName.test(`${input.name} ${input.id} ${input.getAttribute('aria-label') ?? ''} ${labels}`);
}

export function possibleUsername(input: HTMLInputElement) {
  return textAccount(input) && (hasAutocomplete(input, 'username') || namedAccount(input));
}

export function standaloneUsernameInput(input: HTMLInputElement) {
  return textAccount(input) && input.type !== 'search' &&
    [input.name, input.id].some((name) => /\p{Letter}\P{Letter}*\p{Letter}/u.test(name)) &&
    ![input.name, input.id, input.getAttribute('label') ?? ''].some((label) => /search/iu.test(label));
}

function usableValue(value: string) {
  return !!value && !/^([^\p{Alphabetic}\p{Mark}\p{Decimal_Number}\p{Connector_Punctuation}\p{Join_Control}])\1+$/u.test(value);
}

function inferPasswords(fields: HTMLInputElement[]): Pick<CredentialFields, 'password' | 'newPassword' | 'confirmation'> {
  const [first, second, third] = fields;
  if (!second) return { password: first ?? null };
  const firstValue = first.value;
  const secondValue = second.value;
  if (!third) {
    return firstValue && firstValue === secondValue
      ? { password: null, newPassword: first, confirmation: second }
      : { password: first, newPassword: second };
  }
  const thirdValue = third.value;
  if (firstValue && firstValue === secondValue && secondValue === thirdValue) return { password: first };
  if (secondValue === thirdValue) return { password: first, newPassword: second, confirmation: third };
  if (firstValue === secondValue) return { password: null, newPassword: first, confirmation: second };
  return { password: first };
}

function parseFields(inputs: HTMLInputElement[], mode: ParseMode, value: InputValue,
  interaction?: FieldInteraction, storedUsernames?: ReadonlySet<string>): CredentialFields | null {
  if (inputs.length > 10_000) return null;
  const saving = mode === 'saving';
  const available = inputs.filter((field) =>
    (visibleControl(field) || (saving && field.isConnected && interaction?.(field))) &&
    (!saving || usableValue(value(field))));
  const allPasswords = saving
    ? available.filter((field) => passwordControl(field) && !explicitNonCredentialField(field))
    : available.filter(password);
  const typedPassword = allPasswords.some((field) => interaction?.(field) === 'typed' && !nonCredentialField(field));
  const eligible = typedPassword ? allPasswords.filter((field) => interaction?.(field)) : allPasswords;
  const interactive = eligible.filter((field) => !nonCredentialField(field) && (!field.readOnly || interaction?.(field)));
  const marked = allPasswords.filter((field) => hasAutocomplete(field, 'new-password'));
  const current = allPasswords.find((field) => hasAutocomplete(field, 'current-password'));
  const [fresh, confirmation] = marked;
  const annotated = fresh && (!saving || !confirmation || value(fresh) === value(confirmation))
    ? { password: current ?? null, newPassword: fresh, confirmation }
    : current ? { password: current } : null;
  const roles = annotated ?? inferPasswords(interactive.length ? interactive : eligible);
  if (saving && roles.newPassword && !roles.confirmation) {
    const fresh = roles.newPassword;
    roles.confirmation = allPasswords.find((field) => inputs.indexOf(field) > inputs.indexOf(fresh) &&
      field !== roles.password && value(field) === value(fresh) &&
      (interaction?.(fresh) !== 'typed' || interaction?.(field)));
  }

  const webAuthn = available.some(acceptsWebAuthn);
  if (!saving && webAuthn) {
    roles.password ??= roles.newPassword ?? null;
    roles.newPassword = roles.confirmation = undefined;
  }
  const firstPassword = inputs.find((field) =>
    field === roles.password || field === roles.newPassword || field === roles.confirmation);
  const accountFields = available.filter(textAccount);
  const named = accountFields.filter((field) => hasAutocomplete(field, 'username'));
  const possible = saving && !inputs.some(password) ? accountFields.filter(possibleUsername) : [];
  const accountSet = new Set(accountFields);
  const preceding = firstPassword ? inputs.slice(0, inputs.indexOf(firstPassword)).filter((field) =>
    accountSet.has(field) && (!saving || !/^\d{1,2}$/u.test(value(field)))) : [];
  const typedUsername = preceding.some((field) => interaction?.(field) === 'typed');
  const eligibleUsernames = typedUsername ? preceding.filter((field) => interaction?.(field)) : preceding;
  const context = named.length === 1 ? undefined : htmlUsernameCandidates(inputs).find((field) =>
    accountSet.has(field) && (!typedUsername || interaction?.(field)) && (!saving || !!field.value));
  const stored = storedUsernames?.size
    ? eligibleUsernames.filter((field) => storedUsernames.has(field.value.toLowerCase())).at(-1) : undefined;
  const account = (named.length === 1 ? named[0] : null) ?? context ?? stored ??
    eligibleUsernames.filter(focusable).at(-1) ?? eligibleUsernames.at(-1) ??
    (possible.length === 1 ? possible[0] : null);
  const selected = roles.newPassword ?? roles.password;
  if (!selected && !account && !webAuthn) return null;
  return { ...roles, account, acceptsWebAuthn: webAuthn,
    onlyForFallback: !!selected && ((saving && ((!annotated && !interactive.length) || value(selected).length <= 1)) ||
      (selected.readOnly && !interaction?.(selected))) };
}

export function nativeFields(form: HTMLFormElement, mode: ParseMode = 'filling', value = currentValue,
  interaction?: FieldInteraction, storedUsernames?: ReadonlySet<string>): CredentialFields | null {
  if (!form.isConnected || form.elements.length > 10_000) return null;
  return parseFields(Array.from(form.elements).filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement), mode, value, interaction, storedUsernames);
}

export function unownedControls(region: Element | ShadowRoot) {
  const owner = region instanceof Element && region.matches(boundary) ? region : null;
  return Array.from(region.querySelectorAll('input')).filter((input) => !input.form && input.closest(boundary) === owner);
}

export function unownedFields(region: Element | ShadowRoot, mode: ParseMode = 'filling', value = currentValue,
  interaction?: FieldInteraction, storedUsernames?: ReadonlySet<string>): CredentialFields | null {
  if (!region.isConnected || region instanceof HTMLFormElement) return null;
  return parseFields(unownedControls(region), mode, value, interaction, storedUsernames);
}

export function unownedRegion(input: HTMLInputElement): Element | ShadowRoot | null {
  if (input.form) return null;
  const root = input.getRootNode();
  return input.closest(boundary) ?? (root instanceof ShadowRoot ? root : document.body);
}

export function shadowRootOf(element: Element): ShadowRoot | null {
  return element.shadowRoot ?? (element instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot(element) ?? null : null);
}

export function focusedElement(root: Document | ShadowRoot): Element | null {
  let element = root.activeElement;
  while (element && !(element instanceof HTMLInputElement)) {
    const nested = shadowRootOf(element)?.activeElement;
    if (!nested) break;
    element = nested;
  }
  return element;
}

export function activeInput(root: Document | ShadowRoot): HTMLInputElement | null {
  const element = focusedElement(root);
  return element instanceof HTMLInputElement ? element : null;
}
