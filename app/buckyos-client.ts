import { buckyos } from 'buckyos';
import { AppFrameClient, embedderOrigin, originInZone } from 'buckyos/app-frame';
import { APP_ID } from '../shared/vault/identity';

export type Identity = Awaited<ReturnType<typeof buckyos.getCurrentIdentity>>;

let initPromise: Promise<void> | null = null;

export function ensureBuckyOS(): Promise<void> {
  initPromise ??= buckyos.initBuckyOS(APP_ID).catch((err: unknown) => {
    initPromise = null;
    throw err;
  });
  return initPromise;
}

export async function loadIdentity(): Promise<Identity> {
  await ensureBuckyOS();
  return buckyos.getCurrentIdentity();
}

export async function signIn(): Promise<Identity> {
  await ensureBuckyOS();
  await buckyos.login();
  return buckyos.getCurrentIdentity();
}

export function getVaultBucketClient() {
  return buckyos.getBucketClient();
}

export function connectDesktopFrame(onLocale: (locale: string) => void): AppFrameClient | undefined {
  const zoneHost = buckyos.getZoneHostName();
  if (!zoneHost) return;
  const shellOrigin = embedderOrigin((origin) => originInZone(origin, zoneHost));
  if (!shellOrigin) return;
  return new AppFrameClient({
    appId: APP_ID,
    shellOrigin,
    systemOrigin: `${window.location.protocol}//${zoneHost}`,
    onInit: ({ locale }) => onLocale(locale),
    onLocale,
  });
}
