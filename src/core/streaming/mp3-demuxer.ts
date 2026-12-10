import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types.js';

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

interface Mp3FrameHeader {
  version: number;
  sampleRate: number;
  channels: number;
  bitrateKbps: number;
  samplesPerFrame: number;
  frameLength: number;
  sideInfoSize: number;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export function parseMp3FrameHeader(buf: Uint8Array, offset: number): Mp3FrameHeader | null {
  if (offset + 4 > buf.byteLength) return null;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  if (version === 1 || layer !== 1) return null; // Layer III only

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 3;
  if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return null;

  const rates = SAMPLE_RATES[version];
  if (!rates) return null;
  const sampleRate = rates[srIdx];
  const bitrateKbps = version === 3 ? MPEG1_L3_BITRATES[bitrateIdx] : MPEG2_L3_BITRATES[bitrateIdx];
  const padding = (b2 >> 1) & 1;
  const channels = b3 >> 6 === 3 ? 1 : 2;
  const samplesPerFrame = version === 3 ? 1152 : 576;
  const coeff = version === 3 ? 144000 : 72000;
  const frameLength = Math.floor((coeff * bitrateKbps) / sampleRate) + padding;
  if (frameLength < 24) return null;

  const sideInfoSize = version === 3 ? (channels === 1 ? 17 : 32) : channels === 1 ? 9 : 17;
  return {
    version,
    sampleRate,
    channels,
    bitrateKbps,
    samplesPerFrame,
    frameLength,
    sideInfoSize,
  };
}

function ascii(buf: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(buf[offset + i]);
  return out;
}

interface XingInfo {
  frames?: number;
  bytes?: number;
  toc?: Uint8Array;
  encoderDelay: number;
  encoderPadding: number;
}

function parseXingOrVbri(frame: Uint8Array, header: Mp3FrameHeader): XingInfo | null {
  const xingOffset = 4 + header.sideInfoSize;
  if (xingOffset + 8 <= frame.byteLength) {
    const tag = ascii(frame, xingOffset, 4);
    if (tag === 'Xing' || tag === 'Info') {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const flags = view.getUint32(xingOffset + 4, false);
      let cursor = xingOffset + 8;
      let frames: number | undefined;
      let bytes: number | undefined;
      let toc: Uint8Array | undefined;
      if (flags & 0x01 && cursor + 4 <= frame.byteLength) {
        frames = view.getUint32(cursor, false);
        cursor += 4;
      }
      if (flags & 0x02 && cursor + 4 <= frame.byteLength) {
        bytes = view.getUint32(cursor, false);
        cursor += 4;
      }
      if (flags & 0x04 && cursor + 100 <= frame.byteLength) {
        toc = frame.slice(cursor, cursor + 100);
        cursor += 100;
      }
      if (flags & 0x08 && cursor + 4 <= frame.byteLength) {
        cursor += 4;
      }
      let encoderDelay = 0;
      let encoderPadding = 0;
      // LAME / Lavf gapless header sits immediately after Xing fields:
      // 9 bytes encoder version, +12 bytes misc, then 3 bytes of 12-bit delay & padding.
      if (cursor + 24 <= frame.byteLength) {
        const encoder = ascii(frame, cursor, 4);
        if (encoder === 'LAME' || encoder === 'Lavf' || encoder === 'Lavc' || encoder === 'GOGO') {
          const b0 = frame[cursor + 21];
          const b1 = frame[cursor + 22];
          const b2 = frame[cursor + 23];
          encoderDelay = (b0 << 4) | (b1 >> 4);
          encoderPadding = ((b1 & 0x0f) << 8) | b2;
        }
      }
      return { frames, bytes, toc, encoderDelay, encoderPadding };
    }
  }

  // Fraunhofer VBRI header sits at byte 36.
  if (frame.byteLength >= 56 && ascii(frame, 36, 4) === 'VBRI') {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const bytes = view.getUint32(46, false);
    const frames = view.getUint32(50, false);
    return { frames, bytes, encoderDelay: 0, encoderPadding: 0 };
  }

  return null;
}

/**
 * Streaming MPEG-1/2/2.5 Layer III (MP3) demuxer.
 * Handles ID3v2 headers, Xing/Info/LAME/VBRI gapless metadata, VBR TOC seeking,
 * and trailing ID3v1 tag stripping.
 */
export class Mp3Demuxer implements StreamDemuxer {
  format: AudioFormat | null = null;
  private buf: Uint8Array = new Uint8Array(0);
  private fileCursor = 0;
  private id3Skip = 0;
  private sampleCursor = 0;
  private toc?: Uint8Array;
  private samplesPerFrame = 1152;
  private audioDataBytes?: number;
  private expectedSampleRate = 0;

  private readonly contentLength?: number;

  constructor(contentLength?: number) {
    this.contentLength = contentLength;
  }

  push(chunk: Uint8Array): DemuxedPacket[] {
    if (chunk.byteLength === 0) return [];
    this.buf = concat(this.buf, chunk);
    return this.extract(false);
  }

  flush(): DemuxedPacket[] {
    const packets = this.extract(true);
    this.buf = new Uint8Array(0);
    return packets;
  }

  seekPlan(targetSeconds: number, contentLength?: number): SeekTarget | null {
    const fmt = this.format;
    if (!fmt) return null;
    const totalLength = contentLength ?? this.contentLength;
    const clampedSec = Math.max(
      0,
      fmt.duration ? Math.min(targetSeconds, fmt.duration) : targetSeconds,
    );
    const targetSample = Math.round(clampedSec * fmt.sampleRate);

    if (this.toc && fmt.duration && fmt.duration > 0) {
      const dataSize = this.audioDataBytes ?? (totalLength ? totalLength - fmt.dataOffset : 0);
      if (dataSize > 0) {
        const percent = Math.max(0, Math.min(99.99, (clampedSec / fmt.duration) * 100));
        const idx = Math.floor(percent);
        const fa = this.toc[idx];
        const fb = idx < 99 ? this.toc[idx + 1] : 256;
        const fx = fa + (fb - fa) * (percent - idx);
        const byteOffset = fmt.dataOffset + Math.floor((fx / 256) * dataSize);
        return { byteOffset, targetSample, streamSample: targetSample };
      }
    }

    if (fmt.byteRate && fmt.byteRate > 0) {
      const byteOffset = fmt.dataOffset + Math.floor(clampedSec * fmt.byteRate);
      return { byteOffset, targetSample, streamSample: targetSample };
    }

    return null;
  }

  resetForSeek(target: SeekTarget): void {
    this.buf = new Uint8Array(0);
    this.id3Skip = 0;
    this.fileCursor = target.byteOffset;
    this.sampleCursor = target.streamSample + (this.format?.trimStart ?? 0);
  }

  private consume(n: number) {
    this.buf = this.buf.subarray(n);
    this.fileCursor += n;
  }

  private skipId3v2(): boolean {
    while (true) {
      if (this.id3Skip > 0) {
        if (this.buf.byteLength < this.id3Skip) {
          this.id3Skip -= this.buf.byteLength;
          this.fileCursor += this.buf.byteLength;
          this.buf = new Uint8Array(0);
          return false;
        }
        this.consume(this.id3Skip);
        this.id3Skip = 0;
      }

      if (this.buf.byteLength < 10) return !!this.format;
      if (this.buf[0] === 0x49 && this.buf[1] === 0x44 && this.buf[2] === 0x33) {
        const flags = this.buf[5];
        const size =
          ((this.buf[6] & 0x7f) << 21) |
          ((this.buf[7] & 0x7f) << 14) |
          ((this.buf[8] & 0x7f) << 7) |
          (this.buf[9] & 0x7f);
        this.id3Skip = 10 + size + (flags & 0x10 ? 10 : 0);
        continue;
      }
      return true;
    }
  }

  private extract(eof: boolean): DemuxedPacket[] {
    const packets: DemuxedPacket[] = [];
    if (!this.skipId3v2()) return packets;

    while (this.buf.byteLength >= 4) {
      // Stop before trailing ID3v1 tag (`TAG` at final 128 bytes).
      if (
        this.format &&
        this.buf[0] === 0x54 &&
        this.buf[1] === 0x41 &&
        this.buf[2] === 0x47 &&
        this.buf.byteLength <= 128
      ) {
        break;
      }

      const header = parseMp3FrameHeader(this.buf, 0);
      if (!header || (this.expectedSampleRate && header.sampleRate !== this.expectedSampleRate)) {
        // Resync byte-by-byte to the next 0xFF sync candidate.
        let next = 1;
        while (next < this.buf.byteLength && this.buf[next] !== 0xff) next++;
        this.consume(next);
        continue;
      }

      if (this.buf.byteLength < header.frameLength) {
        break;
      }

      // Before format lock, require either EOF or a second valid sync header right after frame 0
      // to guard against false 0xFFE sync hits inside non-ID3 metadata.
      if (!this.format && !eof) {
        if (this.buf.byteLength < header.frameLength + 4) break;
        const nextHeader = parseMp3FrameHeader(this.buf, header.frameLength);
        if (!nextHeader || nextHeader.sampleRate !== header.sampleRate) {
          this.consume(1);
          continue;
        }
      }

      const frameBytes = this.buf.slice(0, header.frameLength);
      const frameOffset = this.fileCursor;
      this.consume(header.frameLength);

      if (!this.format) {
        this.expectedSampleRate = header.sampleRate;
        this.samplesPerFrame = header.samplesPerFrame;
        const xing = parseXingOrVbri(frameBytes, header);
        const dataOffset = xing ? this.fileCursor : frameOffset;
        const trimStart = xing?.encoderDelay ?? 0;
        const trimEnd = xing?.encoderPadding ?? 0;
        const rawBytes =
          xing?.bytes ??
          (this.contentLength && this.contentLength > dataOffset
            ? this.contentLength - dataOffset
            : undefined);
        this.audioDataBytes = rawBytes;
        this.toc = xing?.toc;

        let totalFrames: number | undefined;
        let duration: number | undefined;
        let byteRate = (header.bitrateKbps * 1000) / 8;

        if (xing?.frames && xing.frames > 0) {
          totalFrames = Math.max(0, xing.frames * header.samplesPerFrame - trimStart - trimEnd);
          duration = totalFrames / header.sampleRate;
          if (rawBytes && duration > 0) byteRate = rawBytes / duration;
        } else if (rawBytes && byteRate > 0) {
          duration = rawBytes / byteRate;
          totalFrames = Math.round(duration * header.sampleRate);
        }

        this.format = {
          codec: 'mp3',
          sampleRate: header.sampleRate,
          channels: header.channels,
          totalFrames,
          duration,
          webCodecsCodec: 'mp3',
          trimStart,
          trimEnd,
          dataOffset,
          dataSize: rawBytes,
          byteRate,
        };

        // Xing / Info / VBRI frame is a silent metadata frame — do not decode it as audio.
        if (xing) continue;
      }

      packets.push({
        data: frameBytes,
        timestampUs: Math.round((this.sampleCursor / header.sampleRate) * 1_000_000),
        durationUs: Math.round((header.samplesPerFrame / header.sampleRate) * 1_000_000),
        sampleOffset: this.sampleCursor,
        samples: this.samplesPerFrame,
      });
      this.sampleCursor += header.samplesPerFrame;
    }

    return packets;
  }
}
