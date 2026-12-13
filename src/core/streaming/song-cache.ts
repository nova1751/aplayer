/**
 * Bounded sparse byte-range cache shared across tracks in an AlbumAudio instance.
 *
 * Stores non-overlapping byte intervals per canonical URL, evicting the least
 * recently used unpinned intervals once total memory crosses the budget.
 * This allows:
 * - Large files (Hi-Res FLAC, long podcasts) to keep hot playback/seek regions
 *   in RAM without disabling caching or exceeding the memory budget.
 * - Repeated playback (`loop: 'one'`) and switching back to a recently played
 *   track to replay straight from memory with zero extra HTTP requests.
 */

export interface CachedTrackMeta {
  /** Confirmed uncompressed representation length (from 206 Content-Range, identity 200, or EOF). */
  contentLength?: number;
  /** Unconfirmed wire Content-Length from a 200 response without explicit Content-Encoding. */
  wireContentLength?: number;
  /** Set when a 200 response was observed to decompress past its wire Content-Length. */
  transparentCompression?: boolean;
  /** Confirmed EOF byte offset for this version, independent of whether [0, eof) is all cached. */
  eofOffset?: number;
  contentType: string;
  acceptRanges?: boolean;
  resolvedUrl?: string;
  etag?: string;
  complete: boolean;
}

interface CachePart {
  start: number;
  end: number;
  bytes: Uint8Array;
  used: number;
}

interface CacheSource {
  version: number;
  parts: CachePart[];
  meta: CachedTrackMeta;
  listeners: Set<() => void>;
}

export interface CachePin {
  readonly key: string;
  /** Byte offset currently being decoded; intervals covering `[readPos, readPos + protectAhead)` are protected from eviction. */
  readPos: number;
  /** Grows with the stream's forward buffer so buffered audio ahead of playback is never evicted. */
  protectAhead: number;
}

export interface ActiveDownloadHandle {
  readonly key: string;
  version: number;
  position: number;
  /** A preload paused by its prebuffer limit; it will not advance until that track becomes active. */
  stalled?: boolean;
}

export interface MetaUpdateResult {
  readonly version: number;
  readonly changed: boolean;
  /** True when the caller's expectedVersion is already older than the cached source version. */
  readonly stale: boolean;
}

/** Devices reporting 4 GB or less (Chromium `deviceMemory`). */
const LOW_MEMORY_CACHE_BYTES = 32 * 1024 * 1024;
/** Phones and tablets that do not report their memory (e.g. iOS Safari). */
const MOBILE_CACHE_BYTES = 64 * 1024 * 1024;
/** Mid-range desktops reporting 5–7 GB (`deviceMemory`). */
const MID_MEMORY_CACHE_BYTES = 128 * 1024 * 1024;
/** Desktops with 8 GB+ or unreported memory (Safari/Firefox desktop): holds a Hi-Res FLAC without self-eviction. */
const HIGH_MEMORY_CACHE_BYTES = 256 * 1024 * 1024;
/** Protect a small unread window ahead of each active decoder from LRU eviction. */
export const DEFAULT_PROTECT_AHEAD = 2 * 1024 * 1024;

export function defaultSongCacheBudget(): number {
  if (typeof navigator === 'undefined') return MOBILE_CACHE_BYTES;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (typeof mem === 'number') {
    if (mem <= 4) return LOW_MEMORY_CACHE_BYTES;
    return mem >= 8 ? HIGH_MEMORY_CACHE_BYTES : MID_MEMORY_CACHE_BYTES;
  }
  return /mobile|android|iphone|ipad/i.test(navigator.userAgent)
    ? MOBILE_CACHE_BYTES
    : HIGH_MEMORY_CACHE_BYTES;
}

export class SongCache {
  readonly maxBytes: number;
  private totalBytes = 0;
  private clock = 0;
  private readonly sources = new Map<string, CacheSource>();
  private readonly pins = new Set<CachePin>();
  private readonly downloads = new Set<ActiveDownloadHandle>();

  constructor(maxBytes = defaultSongCacheBudget()) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Number of tracked source keys (exposed for leak testing). */
  get sourceCount(): number {
    return this.sources.size;
  }

  private getOrCreate(key: string): CacheSource {
    let source = this.sources.get(key);
    if (!source) {
      source = {
        version: 1,
        parts: [],
        meta: { contentType: '', complete: false },
        listeners: new Set(),
      };
      this.sources.set(key, source);
    }
    return source;
  }

  private pruneSource(key: string): void {
    const source = this.sources.get(key);
    if (!source || source.parts.length > 0 || source.listeners.size > 0) return;
    for (const pin of this.pins) {
      if (pin.key === key) return;
    }
    for (const dl of this.downloads) {
      if (dl.key === key) return;
    }
    this.sources.delete(key);
  }

  getVersion(key: string): number {
    return this.sources.get(key)?.version ?? 0;
  }

  getMeta(key: string, expectedVersion?: number): Readonly<CachedTrackMeta> | undefined {
    const source = this.sources.get(key);
    if (!source) return undefined;
    if (expectedVersion !== undefined && source.version !== expectedVersion) return undefined;
    return source.meta;
  }

  /**
   * Update HTTP metadata for a cached source. If the server reports a different
   * ETag or content length than previously stored, discard stale byte intervals
   * and increment the source version so bytes from two versions never mix.
   */
  updateMeta(
    key: string,
    patch: Partial<CachedTrackMeta>,
    expectedVersion?: number,
  ): MetaUpdateResult {
    const source = this.getOrCreate(key);
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return { version: source.version, changed: false, stale: true };
    }
    const meta = source.meta;
    const etagMismatch =
      patch.etag !== undefined && meta.etag !== undefined && patch.etag !== meta.etag;
    const confirmedLengthMismatch =
      patch.contentLength !== undefined &&
      ((meta.contentLength !== undefined && patch.contentLength !== meta.contentLength) ||
        (!meta.transparentCompression &&
          meta.wireContentLength !== undefined &&
          patch.contentLength !== meta.wireContentLength));
    const wireLengthMismatch =
      patch.wireContentLength !== undefined &&
      ((meta.wireContentLength !== undefined &&
        patch.wireContentLength !== meta.wireContentLength) ||
        (!meta.transparentCompression &&
          meta.contentLength !== undefined &&
          patch.wireContentLength !== meta.contentLength));
    let changed = false;
    if (etagMismatch || confirmedLengthMismatch || wireLengthMismatch) {
      this.dropSourceParts(source);
      source.version++;
      meta.complete = false;
      meta.contentLength = undefined;
      meta.wireContentLength = undefined;
      meta.transparentCompression = undefined;
      meta.eofOffset = undefined;
      meta.etag = undefined;
      changed = true;
    }
    if (patch.contentLength !== undefined) meta.contentLength = patch.contentLength;
    if (patch.wireContentLength !== undefined) meta.wireContentLength = patch.wireContentLength;
    if (patch.transparentCompression !== undefined) {
      meta.transparentCompression = patch.transparentCompression;
    }
    if (patch.eofOffset !== undefined) meta.eofOffset = patch.eofOffset;
    if (patch.contentType) meta.contentType = patch.contentType;
    if (patch.acceptRanges !== undefined) meta.acceptRanges = patch.acceptRanges;
    if (patch.resolvedUrl !== undefined) meta.resolvedUrl = patch.resolvedUrl;
    if (patch.etag !== undefined) meta.etag = patch.etag;
    if (patch.complete !== undefined) meta.complete = patch.complete;
    if (changed) this.notify(source);
    return { version: source.version, changed, stale: false };
  }

  /** Record the confirmed EOF byte offset for `(key, expectedVersion)` and update `complete`. */
  markEof(key: string, eofOffset: number, expectedVersion?: number): void {
    const source = this.sources.get(key);
    if (!source) return;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return;
    }
    if (eofOffset >= 0) {
      source.meta.eofOffset = eofOffset;
      if (eofOffset > 0) source.meta.contentLength = eofOffset;
    }
    source.meta.complete = eofOffset > 0 && this.hasComplete(key, eofOffset, expectedVersion);
    this.notify(source);
  }

  markComplete(key: string, finalLength?: number, expectedVersion?: number): void {
    const source = this.sources.get(key);
    if (!source) return;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return;
    }
    if (finalLength !== undefined && finalLength > 0) {
      source.meta.contentLength = finalLength;
      source.meta.eofOffset = finalLength;
    }
    source.meta.complete = true;
    this.notify(source);
  }

  pin(key: string, readPos = 0, protectAhead = DEFAULT_PROTECT_AHEAD): CachePin {
    const handle: CachePin = { key, readPos, protectAhead };
    this.pins.add(handle);
    return handle;
  }

  unpin(handle: CachePin): void {
    this.pins.delete(handle);
    this.pruneSource(handle.key);
  }

  registerDownload(key: string, version: number, position: number): ActiveDownloadHandle {
    const handle: ActiveDownloadHandle = { key, version, position };
    this.downloads.add(handle);
    return handle;
  }

  unregisterDownload(handle: ActiveDownloadHandle): void {
    this.downloads.delete(handle);
    const source = this.sources.get(handle.key);
    if (source) this.notify(source);
    this.pruneSource(handle.key);
  }

  setDownloadStalled(handle: ActiveDownloadHandle, stalled: boolean): void {
    if (Boolean(handle.stalled) === stalled) return;
    handle.stalled = stalled;
    // Wake readers waiting on this download so they can fetch the gap themselves.
    const source = stalled && this.downloads.has(handle) ? this.sources.get(handle.key) : undefined;
    if (source) this.notify(source);
  }

  /** Whether any advancing download for `(key, version)` is positioned within `maxDistance` bytes before `offset`. */
  hasCoveringDownload(
    key: string,
    offset: number,
    expectedVersion?: number,
    maxDistance = Number.POSITIVE_INFINITY,
  ): boolean {
    const source = this.sources.get(key);
    const ver = expectedVersion && expectedVersion > 0 ? expectedVersion : source?.version;
    for (const dl of this.downloads) {
      if (dl.key !== key || dl.stalled) continue;
      if (ver !== undefined && dl.version !== 0 && dl.version !== ver) continue;
      if (dl.position <= offset && offset - dl.position <= maxDistance) return true;
    }
    return false;
  }

  subscribe(key: string, listener: () => void): () => void {
    const source = this.getOrCreate(key);
    source.listeners.add(listener);
    return () => {
      source.listeners.delete(listener);
      this.pruneSource(key);
    };
  }

  private notify(source: CacheSource): void {
    for (const listener of source.listeners) listener();
  }

  private isProtected(
    key: string,
    part: CachePart,
    writeProtect?: { key: string; start: number; end: number },
  ): boolean {
    if (
      writeProtect &&
      writeProtect.key === key &&
      part.end > writeProtect.start &&
      part.start < writeProtect.end
    ) {
      return true;
    }
    for (const pin of this.pins) {
      if (pin.key !== key) continue;
      if (part.end > pin.readPos && part.start < pin.readPos + pin.protectAhead) {
        return true;
      }
    }
    return false;
  }

  private dropSourceParts(source: CacheSource): void {
    for (const part of source.parts) this.totalBytes -= part.bytes.byteLength;
    source.parts.length = 0;
  }

  private evictFor(
    neededBytes: number,
    writeProtect?: { key: string; start: number; end: number },
    keepKey?: string,
  ): CacheSource[] | null {
    if (neededBytes === 0) return [];
    if (this.maxBytes === 0 || neededBytes > this.maxBytes) return null;
    const deficit = this.totalBytes + neededBytes - this.maxBytes;
    if (deficit <= 0) return [];

    // Collect evictable candidates first so a failed write never partially evicts other entries.
    const candidates: Array<{ ownerKey: string; owner: CacheSource; part: CachePart }> = [];
    let evictableBytes = 0;
    for (const [k, s] of this.sources) {
      for (const part of s.parts) {
        if (this.isProtected(k, part, writeProtect)) continue;
        candidates.push({ ownerKey: k, owner: s, part });
        evictableBytes += part.bytes.byteLength;
      }
    }
    if (evictableBytes < deficit) return null;

    candidates.sort((a, b) => a.part.used - b.part.used);
    let freed = 0;
    const touched = new Map<string, CacheSource>();
    for (const { ownerKey, owner, part } of candidates) {
      if (freed >= deficit) break;
      const idx = owner.parts.indexOf(part);
      if (idx < 0) continue;
      owner.parts.splice(idx, 1);
      const len = part.bytes.byteLength;
      this.totalBytes -= len;
      freed += len;
      owner.meta.complete = false;
      touched.set(ownerKey, owner);
    }
    const notifyList: CacheSource[] = [];
    for (const [k, owner] of touched) {
      if (k !== keepKey) {
        if (owner.listeners.size > 0) notifyList.push(owner);
        this.pruneSource(k);
      }
    }
    return notifyList;
  }

  /**
   * Insert `[start, start + bytes.byteLength)` into the cache, storing only the
   * missing sub-ranges so existing cached bytes are never duplicated.
   * Returns `false` if the budget cannot retain the entire `[start, end)` range
   * (including any overlapping parts reused from earlier writes) without evicting
   * protected data.
   */
  put(key: string, start: number, bytes: Uint8Array, expectedVersion?: number): boolean {
    if (bytes.byteLength === 0 || start < 0) return true;
    const existing = this.sources.get(key);
    if (
      existing &&
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      existing.version !== expectedVersion
    ) {
      return false;
    }
    const end = start + bytes.byteLength;
    let cursor = start;

    const gaps: Array<{ start: number; slice: Uint8Array }> = [];
    const overlapping: CachePart[] = [];
    let totalGapBytes = 0;
    if (existing) {
      for (const part of existing.parts) {
        if (part.end <= cursor) continue;
        if (part.start >= end) break;
        if (part.start > cursor) {
          const slice = bytes.subarray(cursor - start, part.start - start);
          gaps.push({ start: cursor, slice });
          totalGapBytes += slice.byteLength;
        }
        overlapping.push(part);
        cursor = Math.max(cursor, part.end);
      }
    }
    if (cursor < end) {
      const slice = bytes.subarray(cursor - start);
      gaps.push({ start: cursor, slice });
      totalGapBytes += slice.byteLength;
    }

    if (totalGapBytes === 0) {
      for (const part of overlapping) part.used = ++this.clock;
      return true;
    }
    // Check and evict atomically before creating a new CacheSource so failed writes never leak empty entries.
    const evictedSources = this.evictFor(totalGapBytes, { key, start, end }, key);
    if (evictedSources === null) return false;

    const source = this.getOrCreate(key);
    for (const part of overlapping) part.used = ++this.clock;
    for (const gap of gaps) {
      const len = gap.slice.byteLength;
      if (len === 0) continue;
      const copy = gap.slice.slice();
      const entry: CachePart = {
        start: gap.start,
        end: gap.start + len,
        bytes: copy,
        used: ++this.clock,
      };
      let idx = source.parts.length;
      while (idx > 0 && source.parts[idx - 1].start > entry.start) idx--;
      source.parts.splice(idx, 0, entry);
      this.totalBytes += len;
    }

    this.notify(source);
    for (const evicted of evictedSources) this.notify(evicted);
    return true;
  }

  /**
   * Return the cached contiguous byte slice starting at `offset`, or `null` if
   * `offset` falls in an uncached gap or the source version no longer matches.
   */
  readSlice(key: string, offset: number, expectedVersion?: number): Uint8Array | null {
    const source = this.sources.get(key);
    if (!source) return null;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return null;
    }
    for (const part of source.parts) {
      if (part.end <= offset) continue;
      if (part.start > offset) return null;
      part.used = ++this.clock;
      const inner = offset - part.start;
      return inner > 0 ? part.bytes.subarray(inner) : part.bytes;
    }
    return null;
  }

  /**
   * Highest contiguous byte offset reachable from `fromOffset` without hitting
   * a gap. Returns `fromOffset` when `fromOffset` itself is not cached.
   */
  contiguousEnd(key: string, fromOffset: number, expectedVersion?: number): number {
    const source = this.sources.get(key);
    if (!source) return fromOffset;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return fromOffset;
    }
    let cursor = fromOffset;
    for (const part of source.parts) {
      if (part.end <= cursor) continue;
      if (part.start > cursor) break;
      cursor = part.end;
    }
    return cursor;
  }

  /**
   * Lowest cached byte offset strictly greater than `afterOffset`, or `undefined` when
   * no cached bytes follow. Used to clamp bounded Range requests so they never overlap
   * already-cached regions.
   */
  nextCachedStart(key: string, afterOffset: number, expectedVersion?: number): number | undefined {
    const source = this.sources.get(key);
    if (!source) return undefined;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return undefined;
    }
    for (const part of source.parts) {
      if (part.start > afterOffset) return part.start;
    }
    return undefined;
  }

  /** Merged contiguous `[start, end)` byte intervals currently cached for `(key, expectedVersion)`. */
  getRanges(key: string, expectedVersion?: number): Array<readonly [number, number]> {
    const source = this.sources.get(key);
    if (!source) return [];
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return [];
    }
    const ranges: Array<[number, number]> = [];
    for (const part of source.parts) {
      if (part.end <= part.start) continue;
      const last = ranges[ranges.length - 1];
      if (last && part.start <= last[1]) {
        if (part.end > last[1]) last[1] = part.end;
      } else {
        ranges.push([part.start, part.end]);
      }
    }
    return ranges;
  }

  /**
   * Copy the exact contiguous byte range `[start, end)` into a single `Uint8Array`,
   * or return `null` if any byte in `[start, end)` is missing or the version changed.
   */
  readExactRange(
    key: string,
    start: number,
    end: number,
    expectedVersion?: number,
  ): Uint8Array | null {
    if (start < 0 || end <= start) return null;
    const source = this.sources.get(key);
    if (!source) return null;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return null;
    }
    if (this.contiguousEnd(key, start, expectedVersion) < end) return null;
    const out = new Uint8Array(end - start);
    let cursor = start;
    for (const part of source.parts) {
      if (part.end <= cursor) continue;
      if (part.start > cursor) return null;
      const takeStart = cursor - part.start;
      const takeEnd = Math.min(part.end, end) - part.start;
      out.set(part.bytes.subarray(takeStart, takeEnd), cursor - start);
      cursor += takeEnd - takeStart;
      if (cursor >= end) break;
    }
    return cursor >= end ? out : null;
  }

  /** Whether `[0, totalLength)` is completely covered in memory without gaps. */
  hasComplete(key: string, totalLength?: number, expectedVersion?: number): boolean {
    const source = this.sources.get(key);
    if (!source) return false;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return false;
    }
    const len = totalLength ?? source.meta.contentLength;
    if (len === undefined || len <= 0) return false;
    return this.contiguousEnd(key, 0, expectedVersion) >= len;
  }

  /** Drop all cached intervals and metadata for one key and bump its version. */
  invalidate(key: string, expectedVersion?: number): void {
    const source = this.sources.get(key);
    if (!source) return;
    if (
      expectedVersion !== undefined &&
      expectedVersion > 0 &&
      source.version !== expectedVersion
    ) {
      return;
    }
    this.dropSourceParts(source);
    source.version++;
    source.meta = { contentType: '', complete: false };
    this.notify(source);
    this.pruneSource(key);
  }

  clear(): void {
    this.sources.clear();
    this.pins.clear();
    this.downloads.clear();
    this.totalBytes = 0;
  }
}
