import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { buckyos } from 'buckyos';
import { connectDesktopFrame, ensureBuckyOS } from '../buckyos-client';
import { resolveLocale, translate } from './catalog';
import type { Locale, Translator } from './catalog';

const LocaleContext = createContext<{
  locale: Locale;
  t: Translator;
}>({ locale: 'en', t: (text, values) => translate('en', text, values) });

function browserLanguages(): string[] {
  return [...(navigator.languages ?? []), navigator.language];
}

export function LocaleProvider({ accountId, children }: { accountId?: string; children: ReactNode }) {
  const [browser, setBrowser] = useState(browserLanguages);
  const [hostLocale, setHostLocale] = useState<string>();
  const [preferenceLocale, setPreferenceLocale] = useState<string>();
  const locale = resolveLocale(hostLocale ?? preferenceLocale, browser);
  const t = useCallback<Translator>((text, values) => translate(locale, text, values), [locale]);

  useEffect(() => {
    const onLanguageChange = () => setBrowser(browserLanguages());
    window.addEventListener('languagechange', onLanguageChange);
    return () => window.removeEventListener('languagechange', onLanguageChange);
  }, []);

  useEffect(() => {
    let active = true;
    let frame: ReturnType<typeof connectDesktopFrame>;
    let unsubscribe: (() => void) | undefined;
    void ensureBuckyOS().then(() => {
      if (!active) return;
      unsubscribe = buckyos.onUserPreferencesChanged(({ locale }) => setPreferenceLocale(locale));
      // The desktop handshake can arrive before the account preferences request completes.
      frame = connectDesktopFrame(setHostLocale);
    }).catch(() => {
      // Browser language remains available if the SDK or host connection fails.
    });
    return () => {
      active = false;
      unsubscribe?.();
      frame?.dispose();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void ensureBuckyOS().then(() => buckyos.getUserPreferences()).then(({ locale }) => {
      if (active) setPreferenceLocale(locale);
    }).catch(() => {
      // A preferences read must not block the application.
    });
    return () => { active = false; };
  }, [accountId]);

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    document.title = t('密匣 · BuckyOS Secret Box');
  }, [locale, t]);

  return <LocaleContext.Provider value={{ locale, t }}>{children}</LocaleContext.Provider>;
}

export function useLocale() {
  return useContext(LocaleContext);
}
