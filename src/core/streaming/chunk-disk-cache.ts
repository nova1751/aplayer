import type { DiskCacheOptions } from '../../types';

/** Size of the first bounded Range chunk from byte 0 (and preload chunks): keeps skips and preloads light. */
export const INITIAL_RANGE_BYTES = 2 * 1024 * 1024;
/** Aligned grid size for subsequent bounded Range chunks: balances HTTP/2 throughput and cache reuse. */
export const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
/** Minimum span of a seek/resume Range chunk before snapping its end to the next aligned grid boundary. */
export const MIN_RANGE_CHUNK_BYTES = 2 * 1024 * 1024;

const CACHE_NAME = 'aplayer-audio-chunks-v1';
const KEY_ORIGIN = 'https://aplayer.cache';
const CHUNK_PATH = '/chunks/v1';
const INDEX_URL = `${KEY_ORIGIN}${CHUNK_PATH}/_index`;

const MOBILE_DISK_CACHE_BYTES = 256 * 1024 * 1024;
const DESKTOP_DISK_CACHE_BYTES = 512 * 1024 * 1024;
/** Small files (typical MP3s) stay RAM-only so they never churn disk or evict large lossless FLACs. */
export const DEFAULT_MIN_DISK_FILE_BYTES = 20 * 1024 * 1024;
/** Never claim more than this share of the browser's reported origin storage quota. */
const STORAGE_QUOTA_SHARE = 0.2;
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const INDEX_FLUSH_DELAY_MS = 400;

interface IndexEntry {
  bytes: number;
  used: number;
}

type SerializedIndex = Array<[key: string, bytes: number, used: number]>;

/**
 * Canonical aligned chunk `[start, end)` containing `offset` for a file of `totalLength` bytes:
 * - `[0, min(2 MiB, total))`
 * - `[2 MiB, min(4 MiB, total))`
 * - `[4 MiB * k, min(4 MiB * (k + 1), total))` for `k >= 1`
 */
export function canonicalChunkFor(
  offset: number,
  totalLength: number,
): readonly [number, number] | null {
  if (offset < 0 || totalLength <= 0 || offset >= totalLength) return null;
  if (offset < INITIAL_RANGE_BYTES) {
    return [0, Math.min(INITIAL_RANGE_BYTES, totalLength)];
  }
  if (offset < RANGE_CHUNK_BYTES) {
    return [INITIAL_RANGE_BYTES, Math.min(RANGE_CHUNK_BYTES, totalLength)];
  }
  const start = Math.floor(offset / RANGE_CHUNK_BYTES) * RANGE_CHUNK_BYTES;
  return [start, Math.min(start + RANGE_CHUNK_BYTES, totalLength)];
}

export function isCanonicalChunk(start: number, end: number, totalLength: number): boolean {
  const canon = canonicalChunkFor(start, totalLength);
  return canon !== null && canon[0] === start && canon[1] === end;
}

/** Strong ETag validator (RFC 9110 §8.8.1): weak ETags (`W/...`) are rejected so mismatched bytes never splice. */
export function isStrongEtag(etag: string | undefined): etag is string {
  if (!etag) return false;
  const trimmed = etag.trim();
  return trimmed.length > 0 && !/^W\//i.test(trimmed);
}

export function defaultDiskCacheBudget(): number {
  if (typeof navigator === 'undefined') return MOBILE_DISK_CACHE_BYTES;
  return /mobile|android|iphone|ipad/i.test(navigator.userAgent)
    ? MOBILE_DISK_CACHE_BYTES
    : DESKTOP_DISK_CACHE_BYTES;
}

function makeChunkKey(etag: string, totalLength: number, start: number, end: number): string {
  return `${KEY_ORIGIN}${CHUNK_PATH}?etag=${encodeURIComponent(etag.trim())}&len=${totalLength}&start=${start}&end=${end}`;
}

function parseChunkSizeFromKey(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.pathname !== CHUNK_PATH) return null;
    const start = Number(parsed.searchParams.get('start'));
    const end = Number(parsed.searchParams.get('end'));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return null;
    return end - start;
  } catch {
    return null;
  }
}

/**
 * Persistent L2 chunk cache backed by the browser's Cache API.
 *
 * Stores canonical 2–4 MiB audio chunks keyed by `(strong ETag, totalLength, start, end)`, so:
 * - Large files (e.g. 140 MB Hi-Res FLAC on mobile) evicted from RAM SongCache replay from disk
 *   with zero extra network transfers.
 * - Expiring signed CDN URLs (e.g. NetEase Meting) still hit across page reloads once chunk 0
 *   verifies the current ETag and length, while updated files invalidate automatically.
 * - Bounded by a strict LRU byte budget and TTL; degrades silently to a no-op when Cache API is
 *   unavailable (HTTP, private browsing, quota limits).
 */
export class ChunkDiskCache {
  maxBytes: number;
  readonly minFileBytes: number;
  readonly ttlMs: number;
  private readonly cacheName: string;
  private readonly storage?: CacheStorage;
  private readonly customStorage: boolean;
  private cache: Cache | null = null;
  private disabled = false;
  private initPromise?: Promise<boolean>;
  private readonly index = new Map<string, IndexEntry>();
  private readonly pendingKeys = new Set<string>();
  private totalBytes = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  constructor(options: DiskCacheOptions & { cacheName?: string; storage?: CacheStorage } = {}) {
    this.maxBytes = Math.max(0, options.maxBytes ?? defaultDiskCacheBudget());
    this.minFileBytes = Math.max(0, options.minFileBytes ?? DEFAULT_MIN_DISK_FILE_BYTES);
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS);
    this.cacheName = options.cacheName ?? CACHE_NAME;
    this.storage = options.storage;
    this.customStorage = Boolean(options.storage);
  }

  /** Whether a file of `totalLength` bytes meets the size threshold for persistent disk caching. */
  isEligibleSize(totalLength: number): boolean {
    return this.maxBytes > 0 && totalLength >= this.minFileBytes;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get entryCount(): number {
    return this.index.size;
  }

  private getStorage(): CacheStorage | undefined {
    if (this.storage) return this.storage;
    return typeof caches !== 'undefined' ? caches : undefined;
  }

  private ensureReady(): Promise<boolean> {
    if (this.disabled || this.maxBytes === 0) return Promise.resolve(false);
    if (this.cache) return Promise.resolve(true);
    this.initPromise ??= this.open();
    return this.initPromise;
  }

  private async open(): Promise<boolean> {
    const storage = this.getStorage();
    if (!storage) {
      this.disabled = true;
      return false;
    }
    try {
      if (
        !this.customStorage &&
        typeof navigator !== 'undefined' &&
        typeof navigator.storage?.estimate === 'function'
      ) {
        try {
          const { quota } = await navigator.storage.estimate();
          if (typeof quota === 'number' && quota > 0) {
            this.maxBytes = Math.min(this.maxBytes, Math.floor(quota * STORAGE_QUOTA_SHARE));
          }
        } catch {
          /* Keep configured budget when quota estimation is restricted. */
        }
      }
      if (this.maxBytes === 0) {
        this.disabled = true;
        return false;
      }
      const cache = await storage.open(this.cacheName);
      this.cache = cache;
      await this.loadIndex(cache);
      return true;
    } catch {
      this.disabled = true;
      this.cache = null;
      return false;
    }
  }

  private async loadIndex(cache: Cache): Promise<void> {
    const now = Date.now();
    const persistedUsed = new Map<string, number>();
    try {
      const res = await cache.match(INDEX_URL);
      if (res) {
        const parsed = (await res.json()) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[2] === 'number') {
              persistedUsed.set(item[0], item[2]);
            }
          }
        }
      }
    } catch {
      /* Rebuild timestamps cleanly from cache.keys(). */
    }

    // Reconcile against actual Cache API entries so chunks written right before a reload
    // (or evicted by the browser) never drift out of sync with the serialized index.
    try {
      const requests = await cache.keys();
      for (const req of requests) {
        const size = parseChunkSizeFromKey(req.url);
        if (size === null) continue;
        const used = persistedUsed.get(req.url) ?? now;
        if (!persistedUsed.has(req.url)) this.dirty = true;
        this.index.set(req.url, { bytes: size, used });
        this.totalBytes += size;
      }
      if (this.index.size !== persistedUsed.size) this.dirty = true;
    } catch {
      /* Start with an empty index if enumeration fails. */
    }

    await this.pruneExpired(cache, now);
    if (this.totalBytes > this.maxBytes) {
      await this.evictToFit(cache, 0);
    }
    if (this.dirty) this.scheduleFlush();
  }

  private async pruneExpired(cache: Cache, now: number): Promise<void> {
    if (this.ttlMs <= 0) return;
    for (const [key, entry] of [...this.index]) {
      if (now - entry.used > this.ttlMs) {
        this.index.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        this.dirty = true;
        try {
          await cache.delete(key);
        } catch {
          /* Ignore individual delete failures. */
        }
      }
    }
  }

  private async evictToFit(cache: Cache, neededBytes: number): Promise<void> {
    if (this.totalBytes + neededBytes <= this.maxBytes) return;
    const entries = [...this.index.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [key, entry] of entries) {
      if (this.totalBytes + neededBytes <= this.maxBytes) break;
      this.index.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.dirty = true;
      try {
        await cache.delete(key);
      } catch {
        /* Ignore individual delete failures. */
      }
    }
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushIndex();
    }, INDEX_FLUSH_DELAY_MS);
  }

  /** Wait for all pending chunk writes to finish and persist the LRU index. */
  async flush(): Promise<void> {
    await this.writeChain;
    await this.flushIndex();
  }

  /** Flush the serialized LRU index to Cache API immediately (useful in tests and teardown). */
  async flushIndex(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty || !this.cache || this.disabled) return;
    this.dirty = false;
    const snapshot: SerializedIndex = [];
    for (const [key, entry] of this.index) {
      snapshot.push([key, entry.bytes, entry.used]);
    }
    try {
      await this.cache.put(
        INDEX_URL,
        new Response(JSON.stringify(snapshot), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    } catch {
      /* Index will rebuild automatically from cache.keys() on next load. */
    }
  }

  /** Fast synchronous check against the in-memory index (may return false before init completes). */
  hasKnown(etag: string | undefined, totalLength: number, start: number, end: number): boolean {
    if (
      !this.cache ||
      !this.isEligibleSize(totalLength) ||
      !isStrongEtag(etag) ||
      !isCanonicalChunk(start, end, totalLength)
    ) {
      return false;
    }
    const entry = this.index.get(makeChunkKey(etag, totalLength, start, end));
    if (!entry) return false;
    return this.ttlMs <= 0 || Date.now() - entry.used <= this.ttlMs;
  }

  /** Read a canonical chunk from Cache API, or `null` on miss / expiry / error. */
  async get(
    etag: string | undefined,
    totalLength: number,
    start: number,
    end: number,
  ): Promise<Uint8Array | null> {
    if (
      !this.isEligibleSize(totalLength) ||
      !isStrongEtag(etag) ||
      !isCanonicalChunk(start, end, totalLength)
    ) {
      return null;
    }
    if (!(await this.ensureReady()) || !this.cache) return null;
    const key = makeChunkKey(etag, totalLength, start, end);
    const entry = this.index.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (this.ttlMs > 0 && now - entry.used > this.ttlMs) {
      this.index.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.scheduleFlush();
      void this.cache.delete(key).catch(() => {});
      return null;
    }
    try {
      const response = await this.cache.match(key);
      if (!response) {
        this.index.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        this.scheduleFlush();
        return null;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== end - start) {
        this.index.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        this.scheduleFlush();
        void this.cache.delete(key).catch(() => {});
        return null;
      }
      entry.used = now;
      this.scheduleFlush();
      return bytes;
    } catch {
      return null;
    }
  }

  /** Persist a canonical chunk to Cache API under the LRU byte budget. */
  put(
    etag: string | undefined,
    totalLength: number,
    start: number,
    end: number,
    bytes: Uint8Array,
  ): Promise<void> {
    if (
      !this.isEligibleSize(totalLength) ||
      !isStrongEtag(etag) ||
      bytes.byteLength !== end - start ||
      bytes.byteLength > this.maxBytes ||
      !isCanonicalChunk(start, end, totalLength)
    ) {
      return Promise.resolve();
    }
    const copy = bytes.slice();
    const key = makeChunkKey(etag, totalLength, start, end);
    this.writeChain = this.writeChain.then(() => this.writeEntry(key, copy)).catch(() => {});
    return this.writeChain;
  }

  /**
   * Queue a canonical chunk for asynchronous persistence without copying bytes upfront.
   * `readBytes` is invoked just-in-time right before writing that single chunk (one 2–4 MiB
   * buffer in flight at a time, yielding to the event loop between chunks), avoiding synchronous
   * full-file copies and multi-hundred-megabyte memory spikes when backfilling large tracks.
   */
  putLazy(
    etag: string | undefined,
    totalLength: number,
    start: number,
    end: number,
    readBytes: () => Uint8Array | null,
  ): Promise<void> {
    const chunkLen = end - start;
    if (
      !this.isEligibleSize(totalLength) ||
      !isStrongEtag(etag) ||
      chunkLen <= 0 ||
      chunkLen > this.maxBytes ||
      !isCanonicalChunk(start, end, totalLength)
    ) {
      return Promise.resolve();
    }
    const key = makeChunkKey(etag, totalLength, start, end);
    if (this.pendingKeys.has(key) || this.hasKnown(etag, totalLength, start, end)) {
      return Promise.resolve();
    }
    this.pendingKeys.add(key);
    this.writeChain = this.writeChain
      .then(async () => {
        try {
          // Yield a macrotask so seek/decode/audio callbacks are never starved by multi-chunk backfills.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (!(await this.ensureReady()) || !this.cache) return;
          const existing = this.index.get(key);
          if (existing && (this.ttlMs <= 0 || Date.now() - existing.used <= this.ttlMs)) {
            existing.used = Date.now();
            this.scheduleFlush();
            return;
          }
          const bytes = readBytes();
          if (!bytes || bytes.byteLength !== chunkLen) return;
          await this.writeEntry(key, bytes);
        } finally {
          this.pendingKeys.delete(key);
        }
      })
      .catch(() => {});
    return this.writeChain;
  }

  private async writeEntry(key: string, bytes: Uint8Array): Promise<void> {
    if (!(await this.ensureReady()) || !this.cache) return;
    const cache = this.cache;
    const now = Date.now();
    const existing = this.index.get(key);
    if (existing) {
      existing.used = now;
      this.scheduleFlush();
      return;
    }
    await this.pruneExpired(cache, now);
    await this.evictToFit(cache, bytes.byteLength);

    const body =
      bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();
    const makeResponse = () =>
      new Response(body, {
        headers: { 'content-type': 'application/octet-stream' },
      });
    try {
      await cache.put(key, makeResponse());
    } catch {
      // On QuotaExceededError, evict the oldest half of cached entries and try once more.
      const toDrop = Math.max(1, Math.ceil(this.index.size / 2));
      const oldest = [...this.index.entries()]
        .sort((a, b) => a[1].used - b[1].used)
        .slice(0, toDrop);
      for (const [oldKey, oldEntry] of oldest) {
        this.index.delete(oldKey);
        this.totalBytes = Math.max(0, this.totalBytes - oldEntry.bytes);
        this.dirty = true;
        try {
          await cache.delete(oldKey);
        } catch {
          /* Ignore delete failures during emergency eviction. */
        }
      }
      try {
        await cache.put(key, makeResponse());
      } catch {
        this.scheduleFlush();
        return;
      }
    }
    this.index.set(key, { bytes: bytes.byteLength, used: now });
    this.totalBytes += bytes.byteLength;
    this.scheduleFlush();
  }
}

let sharedDefaultDiskCache: ChunkDiskCache | undefined;

export function resolveDiskCache(
  option: boolean | DiskCacheOptions | undefined,
): ChunkDiskCache | undefined {
  if (option === false) return undefined;
  if (option === undefined || option === true) {
    sharedDefaultDiskCache ??= new ChunkDiskCache();
    return sharedDefaultDiskCache;
  }
  return new ChunkDiskCache(option);
}
