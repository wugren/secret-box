import { useCallback, useEffect, useState } from 'react';
import type { Identity } from './buckyos-client';
import { getVaultBucketClient, loadIdentity, signIn } from './buckyos-client';
import { LocaleProvider } from './i18n/LocaleProvider';
import { errorText, LocalizedError } from './i18n/catalog';
import type { LocalizedText } from './i18n/catalog';
import { VaultSession } from './vault/session';
import { vaultBucketId } from '../shared/vault/identity';
import { VaultStorage } from '../shared/vault/storage';
import type { StoredPointer } from '../shared/vault/types';
import { ItemRecoveryDialog } from './ui/BackupDialog';
import { LockScreen } from './ui/LockScreen';
import { VaultShell } from './ui/VaultShell';
import { Sprite } from './ui/Icons';

type AccountIdentity = Extract<Identity, { kind: 'account' }>;
type Mode = 'checking' | 'setup' | 'unlock';

interface VaultState {
  storage: VaultStorage;
  pointer: StoredPointer | null;
}

export default function App() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [mode, setMode] = useState<Mode>('checking');
  const [vault, setVault] = useState<VaultState | null>(null);
  const [session, setSession] = useState<VaultSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);
  const [recoveringItem, setRecoveringItem] = useState(false);

  const initForIdentity = useCallback(async (next: Identity) => {
    setVault(null);
    setSession(null);
    setError(null);
    if (next.kind !== 'account') {
      setMode('unlock');
      return;
    }
    try {
      const storage = new VaultStorage(vaultBucketId(next.user_id), getVaultBucketClient());
      const pointer = await storage.readPointer();
      setVault({ storage, pointer });
      setMode(pointer ? 'unlock' : 'setup');
    } catch (err) {
      setMode('unlock');
      setError(errorText(err));
    }
  }, []);

  const initialize = useCallback(async () => {
    setBusy(true);
    setMode('checking');
    setError(null);
    try {
      const next = await loadIdentity();
      setIdentity(next);
      await initForIdentity(next);
    } catch (err) {
      setError(errorText(err));
      setMode('unlock');
    } finally {
      setBusy(false);
    }
  }, [initForIdentity]);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  const handleSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await signIn();
      setIdentity(next);
      await initForIdentity(next);
      if (next.kind !== 'account') {
        setError('登录后仍不是 Zone 账户，请使用 Zone 账户登录');
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (password: string) => {
    if (busy) return;
    setError(null);
    if (!vault) {
      throw new LocalizedError('保险箱尚未初始化，请刷新页面重试');
    }
    setBusy(true);
    try {
      const pointer = await vault.storage.readPointer();
      if (!pointer) {
        throw new LocalizedError('保险箱不存在，请刷新页面');
      }
      const keyring = await vault.storage.readKeyring(pointer.value.generation);
      const next = await VaultSession.unlock(vault.storage, pointer, keyring, password);
      setVault({ storage: vault.storage, pointer });
      setSession(next);
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async (password: string) => {
    setError(null);
    if (!vault) {
      throw new LocalizedError('无法连接保险箱存储');
    }
    setBusy(true);
    try {
      const next = await VaultSession.create(vault.storage, password);
      setVault({ storage: vault.storage, pointer: next.pointerState });
      setSession(next);
    } finally {
      setBusy(false);
    }
  };

  const handleLock = useCallback(async (writes: ReadonlySet<Promise<unknown>>, expired: boolean) => {
    setSession(null);
    setMode('unlock');
    setError(expired ? '5 分钟无操作，保险箱已自动锁定' : null);
    // A commit may already be in flight. Unlock reads the current pointer after it settles.
    if (writes.size) {
      setBusy(true);
      await Promise.allSettled(writes);
      setBusy(false);
    }
  }, []);

  return (
    <LocaleProvider accountId={identity?.kind === 'account' ? identity.user_id : undefined}>
      <Sprite />
      {session && identity?.kind === 'account' ? (
        <VaultShell identity={identity as AccountIdentity} session={session} onLock={handleLock} />
      ) : (
        <LockScreen
          mode={busy && mode === 'checking' ? 'checking' : mode}
          identity={identity}
          busy={busy}
          error={error}
          onSignIn={() => void handleSignIn()}
          onUnlock={handleUnlock}
          onCreate={handleCreate}
          onRecover={() => setRecoveringItem(true)}
        />
      )}
      {recoveringItem && <ItemRecoveryDialog onClose={() => setRecoveringItem(false)} />}
    </LocaleProvider>
  );
}
