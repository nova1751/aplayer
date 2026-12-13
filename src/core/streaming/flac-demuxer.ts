import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';

/**
 * Seconds before the target that an unindexed FLAC seek aims for. Calibration accepts landing
 * up to a few seconds early (the gap is decoded and discarded), so one Range probe usually suffices.
 */
export const FLAC_SEEK_LEAD_SECONDS = 2;

const CRC8_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i;
  for (let b = 0; b < 8; b++) {
    crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  CRC8_TABLE[i] = crc;
}

const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let b = 0; b < 8; b++) {
    crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  CRC16_TABLE[i] = crc;
}

export function flacCrc8(buf: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) crc = CRC8_TABLE[crc ^ buf[i]];
  return crc;
}

export function flacCrc16(buf: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = ((crc << 8) ^ CRC16_TABLE[((crc >> 8) ^ buf[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

const STANDARD_SAMPLE_RATES = [
  0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000,
];

interface FlacFrameHeader {
  pos: number;
  headerEnd: number;
  variableBlockSize: boolean;
  blockSize: number;
  sampleRate: number;
  number: number; // sampleNumber if variableBlockSize, else frameNumber
}

interface SeekPoint {
  sampleNumber: number;
  streamOffset: number;
  frameSamples: number;
}

type Utf8Result =
  | { status: 'ok'; value: number; length: number }
  | { status: 'incomplete' }
  | { status: 'invalid' };

type HeaderResult =
  | { status: 'ok'; header: FlacFrameHeader }
  | { status: 'incomplete' }
  | { status: 'invalid' };

function readUtf8Uint(buf: Uint8Array, pos: number): Utf8Result {
  if (pos >= buf.byteLength) return { status: 'incomplete' };
  const b0 = buf[pos];
  if ((b0 & 0x80) === 0) return { status: 'ok', value: b0, length: 1 };
  let extra = 0;
  let value = 0;
  if ((b0 & 0xe0) === 0xc0) {
    extra = 1;
    value = b0 & 0x1f;
  } else if ((b0 & 0xf0) === 0xe0) {
    extra = 2;
    value = b0 & 0x0f;
  } else if ((b0 & 0xf8) === 0xf0) {
    extra = 3;
    value = b0 & 0x07;
  } else if ((b0 & 0xfc) === 0xf8) {
    extra = 4;
    value = b0 & 0x03;
  } else if ((b0 & 0xfe) === 0xfc) {
    extra = 5;
    value = b0 & 0x01;
  } else if (b0 === 0xfe) {
    extra = 6;
    value = 0;
  } else {
    return { status: 'invalid' };
  }
  if (pos + 1 + extra > buf.byteLength) return { status: 'incomplete' };
  for (let i = 1; i <= extra; i++) {
    const c = buf[pos + i];
    if ((c & 0xc0) !== 0x80) return { status: 'invalid' };
    value = value * 64 + (c & 0x3f);
  }
  return { status: 'ok', value, length: 1 + extra };
}

function parseFlacFrameHeader(
  buf: Uint8Array,
  pos: number,
  streamInfoRate: number,
  streamInfoChannels: number,
): HeaderResult {
  if (pos + 2 > buf.byteLength) return { status: 'incomplete' };
  if (buf[pos] !== 0xff || (buf[pos + 1] & 0xfe) !== 0xf8) return { status: 'invalid' };
  if (pos + 6 > buf.byteLength) return { status: 'incomplete' };
  const variableBlockSize = (buf[pos + 1] & 1) === 1;
  const bsCode = (buf[pos + 2] >> 4) & 0x0f;
  const srCode = buf[pos + 2] & 0x0f;
  const chAssign = (buf[pos + 3] >> 4) & 0x0f;
  const ssCode = (buf[pos + 3] >> 1) & 0x07;
  const reserved = buf[pos + 3] & 1;

  if (bsCode === 0 || srCode === 15 || chAssign > 10 || ssCode === 3 || ssCode === 7 || reserved) {
    return { status: 'invalid' };
  }
  const channels = chAssign < 8 ? chAssign + 1 : 2;
  if (channels !== streamInfoChannels) return { status: 'invalid' };

  const coded = readUtf8Uint(buf, pos + 4);
  if (coded.status !== 'ok') return coded;
  let cursor = pos + 4 + coded.length;

  let blockSize: number;
  if (bsCode === 1) {
    blockSize = 192;
  } else if (bsCode >= 2 && bsCode <= 5) {
    blockSize = 576 << (bsCode - 2);
  } else if (bsCode === 6) {
    if (cursor + 1 > buf.byteLength) return { status: 'incomplete' };
    blockSize = buf[cursor++] + 1;
  } else if (bsCode === 7) {
    if (cursor + 2 > buf.byteLength) return { status: 'incomplete' };
    blockSize = ((buf[cursor] << 8) | buf[cursor + 1]) + 1;
    cursor += 2;
  } else {
    blockSize = 256 << (bsCode - 8);
  }

  let sampleRate: number;
  if (srCode === 0) {
    sampleRate = streamInfoRate;
  } else if (srCode < 12) {
    sampleRate = STANDARD_SAMPLE_RATES[srCode];
  } else if (srCode === 12) {
    if (cursor + 1 > buf.byteLength) return { status: 'incomplete' };
    sampleRate = buf[cursor++] * 1000;
  } else if (srCode === 13) {
    if (cursor + 2 > buf.byteLength) return { status: 'incomplete' };
    sampleRate = (buf[cursor] << 8) | buf[cursor + 1];
    cursor += 2;
  } else {
    if (cursor + 2 > buf.byteLength) return { status: 'incomplete' };
    sampleRate = ((buf[cursor] << 8) | buf[cursor + 1]) * 10;
    cursor += 2;
  }
  if (sampleRate !== streamInfoRate) return { status: 'invalid' };

  if (cursor + 1 > buf.byteLength) return { status: 'incomplete' };
  const expectedCrc = flacCrc8(buf, pos, cursor);
  if (buf[cursor] !== expectedCrc) return { status: 'invalid' };
  cursor++;

  return {
    status: 'ok',
    header: {
      pos,
      headerEnd: cursor,
      variableBlockSize,
      blockSize,
      sampleRate,
      number: coded.value,
    },
  };
}

/**
 * Streaming native FLAC demuxer.
 * Captures the full metadata header as WebCodecs `description`, parses SEEKTABLE
 * entries for fast Range seeking, and verifies frame boundaries via CRC-8,
 * monotonic frame/sample numbering, and CRC-16.
 */
export class FlacDemuxer implements StreamDemuxer {
  format: AudioFormat | null = null;
  private buf: Uint8Array = new Uint8Array(0);
  private headerDone = false;
  private minBlockSize = 0;
  private maxBlockSize = 0;
  private seekTable: SeekPoint[] = [];
  private sampleCursor = 0;
  private scanFrom = 0;

  private readonly contentLength?: number;

  constructor(contentLength?: number) {
    this.contentLength = contentLength;
  }

  push(chunk: Uint8Array): DemuxedPacket[] {
    if (chunk.byteLength === 0) return [];
    this.buf = concat(this.buf, chunk);
    if (!this.headerDone) {
      if (!this.parseMetadata()) return [];
    }
    return this.extractFrames(false);
  }

  flush(): DemuxedPacket[] {
    if (!this.headerDone) return [];
    const packets = this.extractFrames(true);
    this.buf = new Uint8Array(0);
    this.scanFrom = 0;
    return packets;
  }

  seekPlan(targetSeconds: number, contentLength?: number): SeekTarget | null {
    const fmt = this.format;
    if (!fmt) return null;
    const clampedSec = Math.max(
      0,
      fmt.duration ? Math.min(targetSeconds, fmt.duration) : targetSeconds,
    );
    const targetSample = Math.round(clampedSec * fmt.sampleRate);

    if (this.seekTable.length > 0) {
      let best: SeekPoint | null = null;
      for (const point of this.seekTable) {
        if (point.sampleNumber <= targetSample) best = point;
        else break;
      }
      if (best) {
        return {
          byteOffset: fmt.dataOffset + best.streamOffset,
          targetSample,
          streamSample: best.sampleNumber,
        };
      }
    }

    const totalLen = contentLength ?? this.contentLength;
    if (totalLen && fmt.duration && fmt.duration > 0) {
      const dataSize = Math.max(0, totalLen - fmt.dataOffset);
      // Aim slightly early: landing a little before the target only decodes a few extra
      // seconds, while landing past it costs another Range probe to step back.
      const aimSec = Math.max(0, clampedSec - FLAC_SEEK_LEAD_SECONDS);
      const byteOffset = fmt.dataOffset + Math.floor((aimSec / fmt.duration) * dataSize);
      return {
        byteOffset,
        targetSample,
        streamSample: byteOffset === fmt.dataOffset ? 0 : targetSample,
        approximate: byteOffset > fmt.dataOffset,
      };
    }
    return null;
  }

  resetForSeek(target: SeekTarget): void {
    this.buf = new Uint8Array(0);
    this.scanFrom = 0;
    this.sampleCursor = target.streamSample;
  }

  private parseMetadata(): boolean {
    if (this.buf.byteLength < 4) return false;
    if (
      this.buf[0] !== 0x66 ||
      this.buf[1] !== 0x4c ||
      this.buf[2] !== 0x61 ||
      this.buf[3] !== 0x43
    ) {
      throw new Error('Invalid FLAC magic');
    }

    let cursor = 4;
    let sampleRate = 0;
    let channels = 0;
    let totalFrames = 0;
    let streamInfoBody: Uint8Array | null = null;
    this.seekTable = [];

    while (true) {
      if (cursor + 4 > this.buf.byteLength) return false;
      const head = this.buf[cursor];
      const isLast = (head & 0x80) !== 0;
      const blockType = head & 0x7f;
      const blockLen =
        (this.buf[cursor + 1] << 16) | (this.buf[cursor + 2] << 8) | this.buf[cursor + 3];
      const bodyStart = cursor + 4;
      const bodyEnd = bodyStart + blockLen;
      if (bodyEnd > this.buf.byteLength) return false;

      if (blockType === 0 && blockLen >= 34) {
        streamInfoBody = this.buf.slice(bodyStart, bodyStart + 34);
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + bodyStart, blockLen);
        this.minBlockSize = view.getUint16(0, false);
        this.maxBlockSize = view.getUint16(2, false);
        sampleRate =
          (this.buf[bodyStart + 10] << 12) |
          (this.buf[bodyStart + 11] << 4) |
          (this.buf[bodyStart + 12] >> 4);
        channels = ((this.buf[bodyStart + 12] >> 1) & 0x07) + 1;
        totalFrames = (this.buf[bodyStart + 13] & 0x0f) * 0x100000000 + view.getUint32(14, false);
      } else if (blockType === 3) {
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + bodyStart, blockLen);
        for (let off = 0; off + 18 <= blockLen; off += 18) {
          const sHi = view.getUint32(off, false);
          const sLo = view.getUint32(off + 4, false);
          if (sHi === 0xffffffff && sLo === 0xffffffff) continue;
          const oHi = view.getUint32(off + 8, false);
          const oLo = view.getUint32(off + 12, false);
          const frameSamples = view.getUint16(off + 16, false);
          this.seekTable.push({
            sampleNumber: sHi * 0x100000000 + sLo,
            streamOffset: oHi * 0x100000000 + oLo,
            frameSamples,
          });
        }
      }

      cursor = bodyEnd;
      if (isLast) break;
    }

    if (!streamInfoBody || sampleRate < 8000 || channels < 1 || channels > 8) {
      throw new Error('Missing or invalid FLAC STREAMINFO');
    }

    // Build a minimal 42-byte fLaC + STREAMINFO description so large PICTURE blocks are omitted.
    const description = new Uint8Array(42);
    description.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 34], 0);
    description.set(streamInfoBody, 8);
    const dataSize =
      this.contentLength && this.contentLength > cursor ? this.contentLength - cursor : undefined;
    const duration = totalFrames > 0 ? totalFrames / sampleRate : undefined;
    this.format = {
      codec: 'flac',
      sampleRate,
      channels,
      totalFrames: totalFrames > 0 ? totalFrames : undefined,
      duration,
      webCodecsCodec: 'flac',
      description,
      trimStart: 0,
      trimEnd: 0,
      dataOffset: cursor,
      dataSize,
      byteRate: dataSize && duration ? dataSize / duration : undefined,
    };
    this.buf = this.buf.subarray(cursor);
    this.headerDone = true;
    this.scanFrom = 0;
    return true;
  }

  private extractFrames(eof: boolean): DemuxedPacket[] {
    const fmt = this.format;
    if (!fmt) return [];
    const packets: DemuxedPacket[] = [];

    while (this.buf.byteLength >= 2) {
      const f0Res = parseFlacFrameHeader(this.buf, 0, fmt.sampleRate, fmt.channels);
      if (f0Res.status === 'incomplete') {
        if (eof) {
          this.buf = new Uint8Array(0);
          this.scanFrom = 0;
        }
        break;
      }
      if (f0Res.status === 'invalid') {
        // Re-sync after a Range seek into mid-frame bytes.
        let next = 1;
        while (
          next + 1 < this.buf.byteLength &&
          !(this.buf[next] === 0xff && (this.buf[next + 1] & 0xfe) === 0xf8)
        ) {
          next++;
        }
        this.buf = this.buf.subarray(next);
        this.scanFrom = 0;
        continue;
      }
      const f0 = f0Res.header;

      // Search for the next verified frame boundary whose CRC-16 matches the preceding frame.
      let search = Math.max(f0.headerEnd + 2, this.scanFrom);
      let splitPos = -1;
      let incompleteAt = -1;
      const fixedBlock = !f0.variableBlockSize && this.minBlockSize === this.maxBlockSize;
      const expectedNextNumber = f0.variableBlockSize ? f0.number + f0.blockSize : f0.number + 1;

      while (search + 2 <= this.buf.byteLength) {
        if (this.buf[search] === 0xff && (this.buf[search + 1] & 0xfe) === 0xf8) {
          const f1Res = parseFlacFrameHeader(this.buf, search, fmt.sampleRate, fmt.channels);
          if (f1Res.status === 'incomplete') {
            if (!eof) {
              incompleteAt = search;
              break;
            }
          } else if (f1Res.status === 'ok') {
            const f1 = f1Res.header;
            if (f1.variableBlockSize === f0.variableBlockSize) {
              const monotonic =
                f1.number === expectedNextNumber ||
                (!fixedBlock && !f0.variableBlockSize && f1.number === f0.number + 1);
              if (monotonic && search >= f0.headerEnd + 2) {
                const storedCrc16 = (this.buf[search - 2] << 8) | this.buf[search - 1];
                if (flacCrc16(this.buf, 0, search - 2) === storedCrc16) {
                  splitPos = search;
                  break;
                }
              }
            }
          }
        }
        search++;
      }

      if (splitPos > 0) {
        const frameData = this.buf.slice(0, splitPos);
        const exactSample = f0.variableBlockSize || fixedBlock;
        const sampleOffset = f0.variableBlockSize
          ? f0.number
          : fixedBlock
            ? f0.number * this.minBlockSize
            : this.sampleCursor;
        packets.push({
          data: frameData,
          timestampUs: Math.round((sampleOffset / fmt.sampleRate) * 1_000_000),
          durationUs: Math.round((f0.blockSize / fmt.sampleRate) * 1_000_000),
          sampleOffset: exactSample ? sampleOffset : undefined,
          samples: f0.blockSize,
        });
        this.sampleCursor = sampleOffset + f0.blockSize;
        this.buf = this.buf.subarray(splitPos);
        this.scanFrom = 0;
        continue;
      }

      if (eof) {
        const end = this.buf.byteLength;
        if (end >= f0.headerEnd + 2) {
          const storedCrc16 = (this.buf[end - 2] << 8) | this.buf[end - 1];
          if (flacCrc16(this.buf, 0, end - 2) === storedCrc16) {
            const exactSample = f0.variableBlockSize || fixedBlock;
            const sampleOffset = f0.variableBlockSize
              ? f0.number
              : fixedBlock
                ? f0.number * this.minBlockSize
                : this.sampleCursor;
            packets.push({
              data: this.buf.slice(0, end),
              timestampUs: Math.round((sampleOffset / fmt.sampleRate) * 1_000_000),
              durationUs: Math.round((f0.blockSize / fmt.sampleRate) * 1_000_000),
              sampleOffset: exactSample ? sampleOffset : undefined,
              samples: f0.blockSize,
            });
            this.sampleCursor = sampleOffset + f0.blockSize;
          }
        }
        this.buf = new Uint8Array(0);
        this.scanFrom = 0;
        break;
      }

      // Resume scanning at any incomplete sync candidate, or near the tail when the next chunk arrives.
      this.scanFrom =
        incompleteAt >= 0
          ? Math.max(f0.headerEnd + 2, incompleteAt)
          : Math.max(f0.headerEnd + 2, this.buf.byteLength - 1);
      break;
    }

    return packets;
  }
}
