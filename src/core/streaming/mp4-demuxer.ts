import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';

interface Box {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

interface SampleTable {
  offsets: Float64Array;
  sizes: Uint32Array;
  sampleTimes: Float64Array;
  sampleDurations: Uint32Array;
  count: number;
}

function fourcc(buf: Uint8Array, pos: number): string {
  return String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
}

function readU32(buf: Uint8Array, pos: number): number {
  return ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
}

function readU64(buf: Uint8Array, pos: number): number {
  return readU32(buf, pos) * 0x100000000 + readU32(buf, pos + 4);
}

function readU16(buf: Uint8Array, pos: number): number {
  return (buf[pos] << 8) | buf[pos + 1];
}

function readI32(buf: Uint8Array, pos: number): number {
  return (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
}

function iterBoxes(buf: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32(buf, pos);
    const type = fourcc(buf, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readU64(buf, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findBox(buf: Uint8Array, start: number, end: number, type: string): Box | undefined {
  return iterBoxes(buf, start, end).find((b) => b.type === type);
}

interface GaplessInfo {
  priming: number;
  padding: number;
  validFrames: number;
}

/**
 * Read iTunes gapless metadata (`moov/udta/meta/ilst/----` named `iTunSMPB`).
 * iTunes, Apple's encoders and many taggers record encoder priming and padding
 * only here, without an edit list.
 */
export function parseITunSMPB(
  buf: Uint8Array,
  moovStart: number,
  moovEnd: number,
): GaplessInfo | undefined {
  const udta = findBox(buf, moovStart, moovEnd, 'udta');
  const meta = udta && findBox(buf, udta.start + udta.headerSize, udta.end, 'meta');
  if (!meta) return;
  const body = meta.start + meta.headerSize;
  // ISO `meta` is a FullBox (4 bytes version/flags); QuickTime `meta` is not.
  const ilst = findBox(buf, body + 4, meta.end, 'ilst') ?? findBox(buf, body, meta.end, 'ilst');
  if (!ilst) return;
  const text = (from: number, to: number) => {
    if (from >= to || to - from > 256) return '';
    let out = '';
    for (let i = from; i < to; i++) out += String.fromCharCode(buf[i]);
    return out;
  };
  for (const item of iterBoxes(buf, ilst.start + ilst.headerSize, ilst.end)) {
    if (item.type !== '----') continue;
    const children = iterBoxes(buf, item.start + item.headerSize, item.end);
    const name = children.find((b) => b.type === 'name');
    const data = children.find((b) => b.type === 'data');
    if (!name || !data) continue;
    if (text(name.start + name.headerSize + 4, name.end) !== 'iTunSMPB') continue;
    // `data`: 4 bytes type + 4 bytes locale, then " 00000000 PRIMING PADDING VALIDCOUNT ...".
    const fields = text(data.start + data.headerSize + 8, data.end)
      .trim()
      .split(/\s+/);
    const priming = Number.parseInt(fields[1] ?? '', 16);
    const padding = Number.parseInt(fields[2] ?? '', 16);
    const validFrames = Number.parseInt(fields[3] ?? '', 16);
    if (![priming, padding, validFrames].every((n) => Number.isFinite(n) && n >= 0)) return;
    return { priming, padding, validFrames };
  }
}

function parseEsds(buf: Uint8Array, start: number, end: number) {
  // FullBox: 4 bytes version/flags
  let pos = start + 4;
  let objectType = 0;
  let description: Uint8Array | undefined;

  const readLen = (): number => {
    let len = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const b = buf[pos++];
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return len;
  };

  while (pos < end) {
    const tag = buf[pos++];
    const len = readLen();
    if (tag === 0x03) {
      // ES_Descriptor: ES_ID (2) + flags (1)
      if (pos + 3 > end) break;
      const flags = buf[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // dependsOn
      if (flags & 0x40) pos += 1 + buf[pos]; // URL
      if (flags & 0x20) pos += 2; // OCR
    } else if (tag === 0x04) {
      // DecoderConfigDescriptor: objectTypeIndication (1) + 12 bytes
      if (pos + 13 > end) break;
      objectType = buf[pos];
      pos += 13;
    } else if (tag === 0x05) {
      // DecoderSpecificInfo (AudioSpecificConfig for AAC)
      if (pos + len > end) break;
      description = buf.slice(pos, pos + len);
      pos += len;
    } else {
      pos += len;
    }
  }
  return { objectType, description };
}

function parseAudioSpecificConfig(asc: Uint8Array) {
  if (asc.byteLength < 2) return null;
  let audioObjectType = asc[0] >> 3;
  let srIdx = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
  let chCfg = (asc[1] >> 3) & 0x0f;
  if (audioObjectType === 31 && asc.byteLength >= 3) {
    audioObjectType = 32 + (((asc[0] & 0x07) << 3) | (asc[1] >> 5));
    srIdx = (asc[1] >> 1) & 0x0f;
    chCfg = ((asc[1] & 1) << 3) | (asc[2] >> 5);
  }
  const rates = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
  ];
  const sampleRate = rates[srIdx] ?? 0;
  const channels = chCfg === 7 ? 8 : chCfg;
  return { audioObjectType, sampleRate, channels };
}

function buildOpusHead(
  dops: Uint8Array,
  start: number,
  end: number,
): {
  description: Uint8Array;
  preSkip: number;
  channels: number;
} | null {
  if (end - start < 11) return null;
  const channels = dops[start + 1];
  const preSkip = readU16(dops, start + 2);
  const inputRate = readU32(dops, start + 4);
  const outputGain = readU16(dops, start + 8);
  const mappingFamily = dops[start + 10];
  const mappingBytes = mappingFamily === 0 ? 0 : Math.max(0, end - (start + 11));
  const head = new Uint8Array(19 + mappingBytes);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // 'OpusHead'
  head[8] = 1; // version
  head[9] = channels;
  const view = new DataView(head.buffer);
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputRate, true);
  view.setInt16(16, (outputGain << 16) >> 16, true);
  head[18] = mappingFamily;
  if (mappingBytes > 0) head.set(dops.subarray(start + 11, start + 11 + mappingBytes), 19);
  return { description: head, preSkip, channels };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Streaming ISO BMFF (MP4 / M4A) audio demuxer supporting AAC, FLAC, Opus, and MP3.
 * Emits samples progressively as `mdat` bytes arrive. For non-fast-start files
 * where `moov` appears after `mdat`, reports `pendingMoovOffset` so the reader
 * can fetch `moov` via a Range request and then stream `mdat` progressively.
 */
export class Mp4Demuxer implements StreamDemuxer {
  format: AudioFormat | null = null;
  pendingMoovOffset?: number;
  private table: SampleTable | null = null;
  private sampleIndex = 0;
  private timescale = 44100;

  // Incremental buffer + file byte position corresponding to buf[0].
  private buf: Uint8Array = new Uint8Array(0);
  private bufFileOffset = 0;

  // Header scanning state while waiting for `moov`.
  private boxScanOffset = 0;
  private moovCollecting = false;
  private moovStartOffset = 0;
  private moovExpectedEnd = 0;

  push(chunk: Uint8Array): DemuxedPacket[] {
    if (chunk.byteLength === 0) return [];
    this.buf = concat(this.buf, chunk);

    if (!this.format) {
      this.scanForMoov();
      if (!this.format) return [];
    }

    return this.emitAvailableSamples();
  }

  flush(): DemuxedPacket[] {
    const packets = this.format ? this.emitAvailableSamples() : [];
    this.buf = new Uint8Array(0);
    return packets;
  }

  supplyMoov(bytes: Uint8Array): DemuxedPacket[] {
    const moov = findBox(bytes, 0, bytes.byteLength, 'moov');
    if (!moov) throw new Error('Tail buffer did not contain MP4 moov box');
    this.parseMoov(bytes, moov.start + moov.headerSize, moov.end);
    this.pendingMoovOffset = undefined;
    this.trimBufferToNextSample();
    return this.emitAvailableSamples();
  }

  seekPlan(targetSeconds: number): SeekTarget | null {
    const fmt = this.format;
    const table = this.table;
    if (!fmt || !table || table.count === 0) return null;
    const clampedSec = Math.max(
      0,
      fmt.duration ? Math.min(targetSeconds, fmt.duration) : targetSeconds,
    );
    const targetSample = Math.round(clampedSec * fmt.sampleRate);
    // `trimStart` counts decoded frames; sample tables count media timescale units.
    const trimMedia = (fmt.trimStart * this.timescale) / fmt.sampleRate;
    const targetMediaTime = Math.round(clampedSec * this.timescale + trimMedia);

    // Binary search for the sample containing targetMediaTime.
    let lo = 0;
    let hi = table.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (table.sampleTimes[mid] <= targetMediaTime) lo = mid;
      else hi = mid - 1;
    }

    // Step back 1 sample for AAC priming (MDCT overlap) so first audible frame has clean history.
    const startIdx = fmt.codec === 'aac' && lo > 0 ? lo - 1 : lo;
    // Negative inside the priming region: the decoder output still has to drop it.
    const streamSample =
      Math.round((table.sampleTimes[startIdx] * fmt.sampleRate) / this.timescale) - fmt.trimStart;
    return {
      byteOffset: table.offsets[startIdx],
      targetSample,
      streamSample,
    };
  }

  resetForSeek(target: SeekTarget): void {
    const table = this.table;
    this.buf = new Uint8Array(0);
    this.bufFileOffset = target.byteOffset;
    if (!table) return;
    // Locate exact sample index at byteOffset.
    let idx = 0;
    while (idx < table.count && table.offsets[idx] < target.byteOffset) idx++;
    this.sampleIndex = idx;
  }

  private scanForMoov() {
    while (!this.format) {
      if (this.moovCollecting) {
        const bufEnd = this.bufFileOffset + this.buf.byteLength;
        if (bufEnd < this.moovExpectedEnd) return;
        const localStart = this.moovStartOffset - this.bufFileOffset;
        const localEnd = this.moovExpectedEnd - this.bufFileOffset;
        const headerSize = readU32(this.buf, localStart) === 1 ? 16 : 8;
        this.parseMoov(this.buf, localStart + headerSize, localEnd);
        this.moovCollecting = false;
        this.trimBufferToNextSample();
        return;
      }

      const rel = this.boxScanOffset - this.bufFileOffset;
      if (rel < 0) {
        this.boxScanOffset = this.bufFileOffset;
        continue;
      }
      if (rel + 8 > this.buf.byteLength) return;

      let size = readU32(this.buf, rel);
      const type = fourcc(this.buf, rel + 4);
      let headerSize = 8;
      if (size === 1) {
        if (rel + 16 > this.buf.byteLength) return;
        size = readU64(this.buf, rel + 8);
        headerSize = 16;
      }
      if (size < headerSize && size !== 0) throw new Error(`Invalid MP4 box ${type}`);

      const boxEnd = size === 0 ? Number.POSITIVE_INFINITY : this.boxScanOffset + size;

      if (type === 'moov') {
        if (!Number.isFinite(boxEnd)) throw new Error('Unbounded MP4 moov box');
        this.moovCollecting = true;
        this.moovStartOffset = this.boxScanOffset;
        this.moovExpectedEnd = boxEnd;
        // Drop anything before moov to bound memory.
        if (rel > 0) {
          this.buf = this.buf.subarray(rel);
          this.bufFileOffset += rel;
        }
        continue;
      }

      if (type === 'mdat') {
        // `moov` wasn't before `mdat`; signal its expected offset so TrackStream can Range-fetch it.
        if (Number.isFinite(boxEnd)) {
          this.pendingMoovOffset = boxEnd;
        }
        return;
      }

      // Skip other top-level boxes (ftyp, free, wide, meta).
      if (!Number.isFinite(boxEnd)) return;
      this.boxScanOffset = boxEnd;
      const skipLocal = boxEnd - this.bufFileOffset;
      if (skipLocal >= this.buf.byteLength) {
        this.bufFileOffset += this.buf.byteLength;
        this.buf = new Uint8Array(0);
        return;
      }
      this.buf = this.buf.subarray(skipLocal);
      this.bufFileOffset += skipLocal;
    }
  }

  private parseMoov(buf: Uint8Array, start: number, end: number) {
    const mvhd = findBox(buf, start, end, 'mvhd');
    let movieTimescale = 1000;
    if (mvhd) {
      const p = mvhd.start + mvhd.headerSize;
      const version = buf[p];
      movieTimescale = version === 1 ? readU32(buf, p + 20) : readU32(buf, p + 12);
    }

    const traks = iterBoxes(buf, start, end).filter((b) => b.type === 'trak');
    for (const trak of traks) {
      const mdia = findBox(buf, trak.start + trak.headerSize, trak.end, 'mdia');
      if (!mdia) continue;
      const hdlr = findBox(buf, mdia.start + mdia.headerSize, mdia.end, 'hdlr');
      if (!hdlr || fourcc(buf, hdlr.start + hdlr.headerSize + 8) !== 'soun') continue;

      const mdhd = findBox(buf, mdia.start + mdia.headerSize, mdia.end, 'mdhd');
      const minf = findBox(buf, mdia.start + mdia.headerSize, mdia.end, 'minf');
      if (!mdhd || !minf) continue;

      const mdhdBody = mdhd.start + mdhd.headerSize;
      const mdhdVer = buf[mdhdBody];
      const timescale = mdhdVer === 1 ? readU32(buf, mdhdBody + 20) : readU32(buf, mdhdBody + 12);
      const mediaDuration =
        mdhdVer === 1 ? readU64(buf, mdhdBody + 24) : readU32(buf, mdhdBody + 16);

      const stbl = findBox(buf, minf.start + minf.headerSize, minf.end, 'stbl');
      if (!stbl) continue;
      const stblStart = stbl.start + stbl.headerSize;

      const stsd = findBox(buf, stblStart, stbl.end, 'stsd');
      const stts = findBox(buf, stblStart, stbl.end, 'stts');
      const stsc = findBox(buf, stblStart, stbl.end, 'stsc');
      const stsz = findBox(buf, stblStart, stbl.end, 'stsz');
      const stco =
        findBox(buf, stblStart, stbl.end, 'stco') ?? findBox(buf, stblStart, stbl.end, 'co64');
      if (!stsd || !stts || !stsc || !stsz || !stco) continue;

      // Parse sample entry inside stsd (FullBox: 4B version/flags + 4B entryCount).
      const entryStart = stsd.start + stsd.headerSize + 8;
      if (entryStart + 36 > stsd.end) continue;
      const entrySize = readU32(buf, entryStart);
      const entryType = fourcc(buf, entryStart + 4);
      const entryEnd = Math.min(stsd.end, entryStart + entrySize);
      let channels = readU16(buf, entryStart + 24);
      let sampleRate = readU16(buf, entryStart + 32); // 16.16 fixed-point integer part

      let codec: AudioFormat['codec'];
      let webCodecsCodec: string;
      let description: Uint8Array | undefined;
      let trimStart = 0;

      const childStart = entryStart + 36;
      if (entryType === 'mp4a') {
        const esds = findBox(buf, childStart, entryEnd, 'esds');
        if (!esds) continue;
        const parsed = parseEsds(buf, esds.start + esds.headerSize, esds.end);
        if (parsed.objectType === 0x6b || parsed.objectType === 0x69) {
          codec = 'mp3';
          webCodecsCodec = 'mp3';
        } else if (parsed.objectType === 0x40 && parsed.description) {
          codec = 'aac';
          const asc = parseAudioSpecificConfig(parsed.description);
          if (asc?.sampleRate) sampleRate = asc.sampleRate;
          if (asc?.channels) channels = asc.channels;
          webCodecsCodec = `mp4a.40.${asc?.audioObjectType || 2}`;
          description = parsed.description;
        } else {
          continue;
        }
      } else if (entryType === 'fLaC') {
        const dfla = findBox(buf, childStart, entryEnd, 'dfLa');
        if (!dfla) continue;
        const body = buf.subarray(dfla.start + dfla.headerSize + 4, dfla.end);
        const header = new Uint8Array(4 + body.byteLength);
        header.set([0x66, 0x4c, 0x61, 0x43], 0);
        header.set(body, 4);
        codec = 'flac';
        webCodecsCodec = 'flac';
        description = header;
      } else if (entryType === 'Opus') {
        const dops = findBox(buf, childStart, entryEnd, 'dOps');
        if (!dops) continue;
        const opus = buildOpusHead(buf, dops.start + dops.headerSize, dops.end);
        if (!opus) continue;
        codec = 'opus';
        webCodecsCodec = 'opus';
        description = opus.description;
        channels = opus.channels;
        sampleRate = 48000;
        trimStart = opus.preSkip;
      } else {
        continue;
      }

      // Build sample table from stsz, stco/co64, stsc, stts.
      const table = this.buildSampleTable(buf, stsz, stco, stsc, stts);
      if (!table || table.count === 0) continue;

      // Parse optional edit list (edts/elst) for sample-accurate gapless trim.
      let totalFrames = mediaDuration;
      let trimEnd = 0;
      const edts = findBox(buf, trak.start + trak.headerSize, trak.end, 'edts');
      const elst = edts ? findBox(buf, edts.start + edts.headerSize, edts.end, 'elst') : undefined;
      if (elst) {
        const ep = elst.start + elst.headerSize;
        const elstVer = buf[ep];
        const entryCount = readU32(buf, ep + 4);
        let cur = ep + 8;
        for (let i = 0; i < entryCount; i++) {
          let segDur: number;
          let mediaTime: number;
          if (elstVer === 1) {
            if (cur + 20 > elst.end) break;
            segDur = readU64(buf, cur);
            const hi = readI32(buf, cur + 8);
            const lo = readU32(buf, cur + 12);
            mediaTime = hi * 0x100000000 + lo;
            cur += 20;
          } else {
            if (cur + 12 > elst.end) break;
            segDur = readU32(buf, cur);
            mediaTime = readI32(buf, cur + 4);
            cur += 12;
          }
          if (mediaTime >= 0) {
            trimStart = Math.max(trimStart, Math.round((mediaTime * sampleRate) / timescale));
            if (segDur > 0 && movieTimescale > 0) {
              const validFrames = Math.round((segDur * sampleRate) / movieTimescale);
              const decodedFrames = Math.round((mediaDuration * sampleRate) / timescale);
              if (decodedFrames > validFrames + trimStart) {
                trimEnd = decodedFrames - validFrames - trimStart;
              }
              totalFrames = validFrames;
            }
            break;
          }
        }
      } else {
        totalFrames = Math.max(0, Math.round((mediaDuration * sampleRate) / timescale) - trimStart);
      }

      // Without an edit list, fall back to iTunes gapless metadata (AAC / MP3 in MP4).
      if (trimStart === 0 && trimEnd === 0 && codec !== 'opus' && codec !== 'flac') {
        const smpb = parseITunSMPB(buf, start, end);
        const decodedFrames = Math.round((mediaDuration * sampleRate) / timescale);
        if (smpb && smpb.validFrames > 0 && smpb.priming + smpb.validFrames <= decodedFrames) {
          trimStart = smpb.priming;
          trimEnd = decodedFrames - smpb.priming - smpb.validFrames;
          totalFrames = smpb.validFrames;
        }
      }

      this.timescale = timescale;
      this.table = table;
      this.sampleIndex = 0;
      const dataOffset = table.offsets[0];
      const lastIdx = table.count - 1;
      const dataSize = table.offsets[lastIdx] + table.sizes[lastIdx] - dataOffset;
      const duration = totalFrames / sampleRate;

      this.format = {
        codec,
        sampleRate,
        channels,
        totalFrames,
        duration,
        webCodecsCodec,
        description,
        trimStart,
        trimEnd,
        dataOffset,
        dataSize,
        byteRate: duration > 0 ? dataSize / duration : undefined,
      };
      return;
    }

    throw new Error('No supported audio track in MP4 container');
  }

  private buildSampleTable(
    buf: Uint8Array,
    stsz: Box,
    stco: Box,
    stsc: Box,
    stts: Box,
  ): SampleTable | null {
    const MAX_SAMPLES = 16_000_000;
    const szPos = stsz.start + stsz.headerSize;
    if (szPos + 12 > stsz.end) return null;
    const uniformSize = readU32(buf, szPos + 4);
    const count = readU32(buf, szPos + 8);
    if (count === 0 || count > MAX_SAMPLES) return null;
    if (uniformSize === 0 && szPos + 12 + count * 4 > stsz.end) return null;

    const coPos = stco.start + stco.headerSize;
    if (coPos + 8 > stco.end) return null;
    const chunkCount = readU32(buf, coPos + 4);
    const is64 = stco.type === 'co64';
    const coEntrySize = is64 ? 8 : 4;
    if (
      chunkCount === 0 ||
      chunkCount > MAX_SAMPLES ||
      coPos + 8 + chunkCount * coEntrySize > stco.end
    ) {
      return null;
    }

    const scPos = stsc.start + stsc.headerSize;
    if (scPos + 8 > stsc.end) return null;
    const scCount = readU32(buf, scPos + 4);
    if (scCount === 0 || scCount > MAX_SAMPLES || scPos + 8 + scCount * 12 > stsc.end) {
      return null;
    }

    const tsPos = stts.start + stts.headerSize;
    if (tsPos + 8 > stts.end) return null;
    const tsCount = readU32(buf, tsPos + 4);
    if (tsCount > MAX_SAMPLES || tsPos + 8 + tsCount * 8 > stts.end) {
      return null;
    }

    const sizes = new Uint32Array(count);
    if (uniformSize > 0) {
      sizes.fill(uniformSize);
    } else {
      let p = szPos + 12;
      for (let i = 0; i < count; i++) {
        sizes[i] = readU32(buf, p);
        p += 4;
      }
    }

    const chunkOffsets = new Float64Array(chunkCount);
    let cp = coPos + 8;
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = is64 ? readU64(buf, cp) : readU32(buf, cp);
      cp += coEntrySize;
    }

    const scFirst: number[] = [];
    const scSamples: number[] = [];
    let sp = scPos + 8;
    let prevFirst = 0;
    for (let i = 0; i < scCount; i++) {
      const first = readU32(buf, sp);
      const perChunk = readU32(buf, sp + 4);
      if (first < 1 || first > chunkCount || first <= prevFirst) return null;
      prevFirst = first;
      scFirst.push(first);
      scSamples.push(perChunk);
      sp += 12;
    }

    const offsets = new Float64Array(count);
    let sampleIdx = 0;
    for (let run = 0; run < scCount && sampleIdx < count; run++) {
      const firstChunk = scFirst[run] - 1;
      const lastChunk = run + 1 < scCount ? scFirst[run + 1] - 1 : chunkCount;
      const perChunk = scSamples[run];
      for (let chunk = firstChunk; chunk < lastChunk && sampleIdx < count; chunk++) {
        let bytePos = chunkOffsets[chunk];
        for (let s = 0; s < perChunk && sampleIdx < count; s++) {
          offsets[sampleIdx] = bytePos;
          bytePos += sizes[sampleIdx];
          sampleIdx++;
        }
      }
    }
    if (sampleIdx !== count) return null;

    let totalSttsSamples = 0;
    let checkTp = tsPos + 8;
    for (let i = 0; i < tsCount; i++) {
      totalSttsSamples += readU32(buf, checkTp);
      if (totalSttsSamples > count) return null;
      checkTp += 8;
    }
    if (totalSttsSamples !== count) return null;

    const sampleTimes = new Float64Array(count);
    const sampleDurations = new Uint32Array(count);
    let tp = tsPos + 8;
    let time = 0;
    let si = 0;
    for (let i = 0; i < tsCount; i++) {
      const runLen = readU32(buf, tp);
      const delta = readU32(buf, tp + 4);
      tp += 8;
      for (let k = 0; k < runLen; k++) {
        sampleTimes[si] = time;
        sampleDurations[si] = delta;
        time += delta;
        si++;
      }
    }

    return { offsets, sizes, sampleTimes, sampleDurations, count };
  }

  private trimBufferToNextSample() {
    const table = this.table;
    if (!table) return;
    if (this.sampleIndex >= table.count) {
      if (this.buf.byteLength > 0) {
        this.bufFileOffset += this.buf.byteLength;
        this.buf = new Uint8Array(0);
      }
      return;
    }
    const nextOffset = table.offsets[this.sampleIndex];
    const skip = nextOffset - this.bufFileOffset;
    if (skip > 0) {
      if (skip >= this.buf.byteLength) {
        this.bufFileOffset += this.buf.byteLength;
        this.buf = new Uint8Array(0);
      } else {
        this.buf = this.buf.subarray(skip);
        this.bufFileOffset += skip;
      }
    }
  }

  private emitAvailableSamples(): DemuxedPacket[] {
    const table = this.table;
    const fmt = this.format;
    if (!table || !fmt) return [];
    const packets: DemuxedPacket[] = [];

    while (this.sampleIndex < table.count) {
      const offset = table.offsets[this.sampleIndex];
      const size = table.sizes[this.sampleIndex];
      const localStart = offset - this.bufFileOffset;
      const localEnd = localStart + size;
      if (localStart < 0) {
        // Past this sample already; skip.
        this.sampleIndex++;
        continue;
      }
      if (localEnd > this.buf.byteLength) {
        break;
      }

      const data = this.buf.slice(localStart, localEnd);
      const mediaTime = table.sampleTimes[this.sampleIndex];
      const mediaDur = table.sampleDurations[this.sampleIndex];
      packets.push({
        data,
        timestampUs: Math.round((mediaTime / this.timescale) * 1_000_000),
        durationUs: Math.round((mediaDur / this.timescale) * 1_000_000),
        sampleOffset: Math.round((mediaTime * fmt.sampleRate) / this.timescale),
        samples: Math.round((mediaDur * fmt.sampleRate) / this.timescale),
      });
      this.sampleIndex++;
    }

    this.trimBufferToNextSample();
    return packets;
  }
}
