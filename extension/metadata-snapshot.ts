import { validateSummary } from '../shared/vault/items';
import type { PointerHead } from '../shared/vault/storage';
import type { PasswordMetadata, StoredPointer } from '../shared/vault/types';

export interface SnapshotVersion extends PointerHead {
  generation: string;
}

export interface SnapshotEntry {
  metadata: PasswordMetadata;
  recordVersion: string;
}

export interface MetadataSnapshot {
  schema: 1;
  bindingId: string;
  version: SnapshotVersion;
  entries: SnapshotEntry[];
  savedAt: number;
}

export interface SnapshotPersistence {
  load(bindingId: string): Promise<unknown>;
  save(snapshot: MetadataSnapshot): Promise<void>;
  clear(bindingId: string): Promise<void>;
}

export interface SnapshotSource {
  readHead(): Promise<PointerHead | null>;
  readListing(): Promise<{ version: SnapshotVersion; entries: SnapshotEntry[] } | null>;
}

export interface SnapshotCacheOptions {
  bindingId: string;
  persistence: SnapshotPersistence;
  source: SnapshotSource;
  now?: () => number;
  minCheckMs?: number;
  maxAgeMs?: number;
}

export const SNAPSHOT_SCHEMA = 1;
export const SNAPSHOT_MIN_CHECK_MS = 5_000;
export const SNAPSHOT_MAX_AGE_MS = 10 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function pointerHead(pointer: StoredPointer): PointerHead {
  return { version: pointer.version, etag: pointer.etag, objId: pointer.objId };
}

export function sameHead(left: PointerHead | null | undefined, right: PointerHead | null | undefined): boolean {
  return !!left && !!right && left.version === right.version && left.etag === right.etag && left.objId === right.objId;
}

function parseVersion(raw: unknown): SnapshotVersion | undefined {
  if (!isRecord(raw)) return undefined;
  const { version, etag, objId, generation } = raw;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) return undefined;
  if (typeof etag !== 'string' || !etag || typeof objId !== 'string' || !objId) return undefined;
  if (typeof generation !== 'string' || !generation) return undefined;
  return { version, etag, objId, generation };
}

function parseEntry(raw: unknown): SnapshotEntry | undefined {
  if (!isRecord(raw) || typeof raw.recordVersion !== 'string' || !UUID_RE.test(raw.recordVersion)) return undefined;
  const metadata = raw.metadata;
  if (!isRecord(metadata) || metadata.type !== 'password' || metadata.deleted !== false ||
      typeof metadata.url !== 'string' || typeof metadata.id !== 'string') return undefined;
  try {
    const summary = validateSummary(metadata, metadata.id);
    if (summary.type !== 'password' || summary.deleted) return undefined;
    return { metadata: { ...summary, type: 'password', url: metadata.url }, recordVersion: raw.recordVersion };
  } catch {
    return undefined;
  }
}

export function parseSnapshot(raw: unknown, bindingId: string): MetadataSnapshot | undefined {
  if (!isRecord(raw) || raw.schema !== SNAPSHOT_SCHEMA || raw.bindingId !== bindingId) return undefined;
  const version = parseVersion(raw.version);
  const savedAt = raw.savedAt;
  if (!version || typeof savedAt !== 'number' || !Number.isFinite(savedAt) || savedAt < 0 || !Array.isArray(raw.entries)) {
    return undefined;
  }
  const entries: SnapshotEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw.entries) {
    const entry = parseEntry(item);
    if (!entry || seen.has(entry.metadata.id)) return undefined;
    seen.add(entry.metadata.id);
    entries.push(entry);
  }
  return { schema: SNAPSHOT_SCHEMA, bindingId, version, entries, savedAt };
}

export class MetadataSnapshotCache {
  private readonly bindingId: string;
  private readonly persistence: SnapshotPersistence;
  private readonly source: SnapshotSource;
  private readonly clock: () => number;
  private readonly minCheckMs: number;
  private readonly maxAgeMs: number;
  private loading: Promise<void> | undefined;
  private snapshot: MetadataSnapshot | undefined;
  private installSeq = 0;
  private lastCheckAt = Number.NEGATIVE_INFINITY;
  private verifiedAt = 0;
  private refreshing: Promise<void> | undefined;
  private forceQueued = false;

  constructor(options: SnapshotCacheOptions) {
    this.bindingId = options.bindingId;
    this.persistence = options.persistence;
    this.source = options.source;
    this.clock = options.now ?? Date.now;
    this.minCheckMs = options.minCheckMs ?? SNAPSHOT_MIN_CHECK_MS;
    this.maxAgeMs = options.maxAgeMs ?? SNAPSHOT_MAX_AGE_MS;
  }

  get entries(): SnapshotEntry[] | undefined {
    return this.snapshot?.entries;
  }

  get version(): SnapshotVersion | undefined {
    return this.snapshot?.version;
  }

  ready(): Promise<void> {
    this.loading ??= this.load();
    return this.loading;
  }

  private async load(): Promise<void> {
    const start = this.installSeq;
    let raw: unknown;
    try {
      raw = await this.persistence.load(this.bindingId);
    } catch {
      return;
    }
    if (raw === undefined) return;
    const parsed = parseSnapshot(raw, this.bindingId);
    if (parsed) {
      if (this.install(parsed, start)) this.verifiedAt = parsed.savedAt;
    } else {
      await this.persistence.clear(this.bindingId).catch(() => undefined);
    }
  }

  private install(next: MetadataSnapshot, startSeq: number | undefined): boolean {
    if (next.bindingId !== this.bindingId) return false;
    const current = this.snapshot;
    if (current) {
      const sameGeneration = next.version.generation === current.version.generation;
      if (sameGeneration && next.version.objId === current.version.objId) {
        if (next.version.version < current.version.version) return false;
      } else if (startSeq === undefined || startSeq !== this.installSeq) {
        return false;
      }
    } else if (startSeq !== undefined && startSeq !== this.installSeq) {
      return false;
    }
    this.snapshot = next;
    this.installSeq += 1;
    this.verifiedAt = next.savedAt;
    this.lastCheckAt = Math.max(this.lastCheckAt, next.savedAt);
    return true;
  }

  private async persist(snapshot: MetadataSnapshot): Promise<void> {
    await this.persistence.save(snapshot).catch(() => undefined);
  }

  private async drop(): Promise<void> {
    this.snapshot = undefined;
    this.installSeq += 1;
    this.verifiedAt = 0;
    await this.persistence.clear(this.bindingId).catch(() => undefined);
  }

  async read(): Promise<SnapshotEntry[]> {
    await this.ready();
    if (this.snapshot) {
      this.scheduleRevalidate();
      return this.snapshot.entries;
    }
    return this.readRemote();
  }

  private async readRemote(): Promise<SnapshotEntry[]> {
    const start = this.installSeq;
    const listing = await this.source.readListing();
    if (!listing) return [];
    const next: MetadataSnapshot = {
      schema: SNAPSHOT_SCHEMA, bindingId: this.bindingId, version: listing.version,
      entries: listing.entries, savedAt: this.clock(),
    };
    if (this.install(next, start)) await this.persist(next);
    return this.snapshot?.entries ?? listing.entries;
  }

  async readFresh(): Promise<SnapshotEntry[]> {
    await this.ready();
    const start = this.installSeq;
    const head = await this.source.readHead();
    if (!head) {
      if (this.snapshot) await this.drop();
      return [];
    }
    const current = this.snapshot;
    if (current && sameHead(current.version, head)) {
      const now = this.clock();
      this.verifiedAt = Math.max(this.verifiedAt, now);
      this.lastCheckAt = Math.max(this.lastCheckAt, now);
      return current.entries;
    }
    const listing = await this.source.readListing();
    if (!listing) {
      if (this.snapshot) await this.drop();
      return [];
    }
    const next: MetadataSnapshot = {
      schema: SNAPSHOT_SCHEMA, bindingId: this.bindingId, version: listing.version,
      entries: listing.entries, savedAt: this.clock(),
    };
    if (this.install(next, start)) await this.persist(next);
    return this.snapshot?.entries ?? listing.entries;
  }

  scheduleRevalidate(force = false): void {
    void this.revalidate({ force }).catch(() => undefined);
  }

  async revalidate(options: { force?: boolean } = {}): Promise<void> {
    await this.ready();
    if (this.refreshing) {
      if (options.force) this.forceQueued = true;
      return this.refreshing;
    }
    const now = this.clock();
    if (!options.force && now - this.lastCheckAt < this.minCheckMs) return;
    this.lastCheckAt = now;
    const run = async () => {
      try {
        await this.runRevalidate();
      } finally {
        this.refreshing = undefined;
        if (this.forceQueued) {
          this.forceQueued = false;
          this.scheduleRevalidate(true);
        }
      }
    };
    this.refreshing = run();
    return this.refreshing;
  }

  private async runRevalidate(): Promise<void> {
    const start = this.installSeq;
    const now = this.clock();
    try {
      const head = await this.source.readHead();
      if (!head) {
        if (this.snapshot) await this.drop();
        return;
      }
      const current = this.snapshot;
      if (current && sameHead(current.version, head) && now - this.verifiedAt < this.maxAgeMs) {
        this.verifiedAt = now;
        return;
      }
      const listing = await this.source.readListing();
      if (!listing) {
        if (this.snapshot) await this.drop();
        return;
      }
      const next: MetadataSnapshot = {
        schema: SNAPSHOT_SCHEMA, bindingId: this.bindingId, version: listing.version,
        entries: listing.entries, savedAt: this.clock(),
      };
      if (this.install(next, start)) await this.persist(next);
    } catch {
      // Keep the last snapshot when a check or refresh fails; the next request retries after the minimum interval.
    }
  }

  observePointer(pointer: StoredPointer): void {
    const current = this.snapshot;
    if (!current) return;
    const generation = pointer.value.generation;
    if (current.version.generation !== generation) {
      void this.invalidate();
      return;
    }
    if (sameHead(current.version, pointerHead(pointer))) {
      const now = this.clock();
      this.verifiedAt = Math.max(this.verifiedAt, now);
      this.lastCheckAt = Math.max(this.lastCheckAt, now);
      return;
    }
    this.scheduleRevalidate(true);
  }

  async applyWrite(metadata: PasswordMetadata, recordVersion: string, head: SnapshotVersion | null): Promise<boolean> {
    await this.ready();
    const current = this.snapshot;
    if (!current || !head || head.generation !== current.version.generation || metadata.deleted) return false;
    if (head.objId === current.version.objId && head.version < current.version.version) return false;
    const start = this.installSeq;
    const entries = current.entries.filter((entry) => entry.metadata.id !== metadata.id);
    entries.push({ metadata, recordVersion });
    const next: MetadataSnapshot = {
      schema: SNAPSHOT_SCHEMA, bindingId: this.bindingId, version: head, entries, savedAt: this.clock(),
    };
    if (!this.install(next, start)) return false;
    await this.persist(next);
    return true;
  }

  async invalidate(): Promise<void> {
    this.snapshot = undefined;
    this.installSeq += 1;
    this.verifiedAt = 0;
    this.lastCheckAt = Number.NEGATIVE_INFINITY;
    this.forceQueued = false;
    await this.persistence.clear(this.bindingId).catch(() => undefined);
  }
}
