import { hasAutocomplete, label, visible } from './login-fields';

const semanticsHost = 'flutter-view > flt-semantics-host';
const groupSelector = 'flt-semantics[role="group"]';
const loginLabel = /^(?:log ?in|sign ?in|登录|登入|登陆)$/iu;
const accountLabel = /^(?:user ?name|account|e-?mail(?: address)?|phone(?: number)?|用户名|账号|帐号|邮箱|手机号)$/iu;
const passwordLabel = /^(?:current password|password|当前密码|密码)$/iu;

export function watchFlutterSemantics(): () => void {
  const attempted = new WeakSet<HTMLElement>();
  const observer = new MutationObserver(activate);
  const timeout = window.setTimeout(stopObserving, 30_000);
  let afterBlur: number | undefined;
  observer.observe(document, { childList: true, subtree: true });
  document.addEventListener('pointerdown', onFlutterInteraction, true);
  document.addEventListener('focusin', onFlutterInteraction, true);
  document.addEventListener('focusout', onFlutterInteraction, true);
  activate();

  return () => {
    stopObserving();
    window.clearTimeout(afterBlur);
    document.removeEventListener('pointerdown', onFlutterInteraction, true);
    document.removeEventListener('focusin', onFlutterInteraction, true);
    document.removeEventListener('focusout', onFlutterInteraction, true);
  };

  function stopObserving() {
    observer.disconnect();
    window.clearTimeout(timeout);
  }

  function onFlutterInteraction(event: Event) {
    const target = event.target;
    if (!event.isTrusted || !(target instanceof Element) || !target.closest('flutter-view')) return;
    if (event.type !== 'focusout') {
      activate();
      return;
    }
    if (!target.closest('flt-text-editing-host') || afterBlur !== undefined) return;
    afterBlur = window.setTimeout(() => {
      afterBlur = undefined;
      activate();
    }, 0);
  }

  function activate() {
    const host = document.querySelector(semanticsHost);
    if (!host) return;
    if (host.querySelector('flt-semantics')) {
      stopObserving();
      return;
    }
    const entry = document.querySelector<HTMLElement>(
      'flt-semantics-placeholder[role="button"][aria-label="Enable accessibility"]',
    );
    if (!entry || attempted.has(entry) || document.activeElement?.closest('flt-text-editing-host')) return;
    attempted.add(entry);
    stopObserving();
    entry.click();
  }
}

export function flutterRegion(subject: Element): Element | null {
  const group = subject.closest(groupSelector);
  if (!group?.closest(semanticsHost) || group.closest('[inert], [aria-disabled="true"]')) return null;
  return group;
}

function loginButton(group: Element): Element | null {
  const belongsToGroup = (element: Element) => element.closest(groupSelector) === group;
  const buttons = Array.from(group.querySelectorAll('flt-semantics[role="button"]')).filter((button) =>
    belongsToGroup(button) && loginLabel.test(label(button)) &&
    !button.closest('[inert], [aria-disabled="true"], [aria-hidden="true"]') &&
    button.getClientRects().length > 0 && getComputedStyle(button).visibility === 'visible');
  return buttons.length === 1 ? buttons[0] : null;
}

export function flutterRegionFields(group: Element) {
  if (flutterRegion(group) !== group || !loginButton(group)) return null;
  const inputs = Array.from(group.querySelectorAll('input')).filter((input) =>
    input.closest(groupSelector) === group && visible(input));
  if (inputs.some((input) => input.form || hasAutocomplete(input, 'new-password'))) return null;

  const passwords = inputs.filter((input) => !hasAutocomplete(input, 'one-time-code') &&
    (input.type === 'password' || (input.type === 'text' &&
      (hasAutocomplete(input, 'current-password') || passwordLabel.test(label(input))))));
  if (passwords.length !== 1) return null;
  const [password] = passwords;
  if (!hasAutocomplete(password, 'current-password') && !passwordLabel.test(label(password))) return null;

  const accounts = inputs.filter((input) => input !== password && ['text', 'email', 'tel'].includes(input.type) &&
    !hasAutocomplete(input, 'one-time-code') &&
    (hasAutocomplete(input, 'username') || accountLabel.test(label(input))));
  return accounts.length === 1 ? { account: accounts[0], password } : null;
}

export function flutterLoginFields(event: MouseEvent | KeyboardEvent) {
  const subject = event.composedPath()[0];
  if (!(subject instanceof Element)) return null;
  const region = flutterRegion(subject);
  if (!region) return null;
  const fields = flutterRegionFields(region);
  if (!fields || (event.type === 'click' ? !loginButton(region)?.contains(subject) : fields.password !== subject)) return null;
  return fields;
}
