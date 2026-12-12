import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';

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
  /** `Info` marks a CBR stream; `Xing` and `VBRI` mark VBR. */
  tag: 'Xing' | 'Info' | 'VBRI';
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
      return { tag, frames, bytes, toc, encoderDelay, encoderPadding };
    }
  }

  // Fraunhofer VBRI header sits at byte 36.
  if (frame.byteLength >= 56 && ascii(frame, 36, 4) === 'VBRI') {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const bytes = view.getUint32(46, false);
    const frames = view.getUint32(50, false);
    return { tag: 'VBRI', frames, bytes, encoderDelay: 0, encoderPadding: 0 };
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
  /** Set for CBR streams, where frame `j` starts about `dataOffset + j * frameBytes`. */
  private cbr?: { frameBytes: number; bitrateKbps: number };
  private hasVbrTag = false;
  private observedAudioBytes = 0;
  private observedAudioFrames = 0;
  private observedHighWaterByte = 0;
  private observingSequential = true;
  /** Verified frame checkpoints collected during sequential decode for exact VBR seeks in cached regions. */
  private verifiedIndex: Array<{ byteOffset: number; sample: number }> = [];
  private verifiedIndexStride = 16;
  private verifiedEndSample = Number.NEGATIVE_INFINITY;
  private pendingCheckpoint?: {
    byteOffset: number;
    nextByteOffset: number;
    sample: number;
    sampleRate: number;
    channels: number;
  };
  /** After a seek: the first sync must be confirmed by a second header before it is trusted. */
  private resyncPending = false;
  /** CBR seek: the audio frame index the plan's `streamSample` refers to. */
  private seekFrame?: number;
  /** CBR seek: frames before `seekFrame` that the request started inside of. */
  private skipFrames = 0;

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
    this.pendingCheckpoint = undefined;
    return packets;
  }

  seekPlan(targetSeconds: number, contentLength?: number): SeekTarget | null {
    const fmt = this.format;
    if (!fmt) return null;
    const totalLength = contentLength ?? this.contentLength;
    const clampedSec = Math.max(
      0,
      fmt.duration && (this.cbr || this.hasVbrTag)
        ? Math.min(targetSeconds, fmt.duration)
        : targetSeconds,
    );
    const targetSample = Math.round(clampedSec * fmt.sampleRate);
    // Seeking to 0 starts at frame 0 and must still trim LAME's encoderDelay.
    if (targetSample === 0) {
      return { byteOffset: fmt.dataOffset, targetSample: 0, streamSample: -fmt.trimStart };
    }
    // Step back up to 2 frames so the MP3 bit reservoir warms up cleanly before targetSample.
    const warmupSamples = 2 * this.samplesPerFrame;
    const streamSample = Math.max(-fmt.trimStart, targetSample - warmupSamples);
    const warmupSec = Math.max(0, (streamSample + fmt.trimStart) / fmt.sampleRate);

    if (this.cbr) {
      // CBR frames are evenly spaced, so the frame holding `streamSample` is known exactly.
      // Start inside the frame before it: the first confirmed sync's byte position gives its
      // index (tolerating ±½ frame of padding drift), and whole frames up to the planned one
      // are dropped, so the stream never starts later than the plan.
      const frame = Math.floor((streamSample + fmt.trimStart) / this.samplesPerFrame);
      const byteOffset =
        fmt.dataOffset + Math.max(0, Math.floor((frame - 1.5) * this.cbr.frameBytes));
      return {
        byteOffset,
        targetSample,
        streamSample: frame * this.samplesPerFrame - fmt.trimStart,
      };
    }

    // VBR: prefer verified frame checkpoints already scanned sequentially so cached seeks are sample-exact.
    if (
      this.verifiedIndex.length > 0 &&
      streamSample >= this.verifiedIndex[0].sample &&
      streamSample <= this.verifiedEndSample
    ) {
      let lo = 0;
      let hi = this.verifiedIndex.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.verifiedIndex[mid].sample <= streamSample) lo = mid;
        else hi = mid - 1;
      }
      const checkpoint = this.verifiedIndex[lo];
      return {
        byteOffset: checkpoint.byteOffset,
        targetSample,
        streamSample: checkpoint.sample,
      };
    }

    // VBR: the Xing TOC only resolves 1/256 of the file, so the landing frame is an estimate.
    if (this.toc && fmt.duration && fmt.duration > 0) {
      const dataSize = this.audioDataBytes ?? (totalLength ? totalLength - fmt.dataOffset : 0);
      if (dataSize > 0) {
        const totalEncodedSec =
          (fmt.totalFrames !== undefined
            ? fmt.totalFrames + fmt.trimStart + fmt.trimEnd
            : fmt.duration * fmt.sampleRate) / fmt.sampleRate;
        const percent = Math.max(0, Math.min(99.99, (warmupSec / totalEncodedSec) * 100));
        const idx = Math.floor(percent);
        const fa = this.toc[idx];
        const fb = idx < 99 ? this.toc[idx + 1] : 256;
        const fx = fa + (fb - fa) * (percent - idx);
        const byteOffset = fmt.dataOffset + Math.floor((fx / 256) * dataSize);
        return {
          byteOffset,
          targetSample,
          streamSample: byteOffset === fmt.dataOffset ? -fmt.trimStart : streamSample,
        };
      }
    }

    if (fmt.byteRate && fmt.byteRate > 0) {
      const dataSize = this.audioDataBytes ?? (totalLength ? totalLength - fmt.dataOffset : 0);
      let byteOffset = fmt.dataOffset + Math.floor(warmupSec * fmt.byteRate);
      if (dataSize > 0) byteOffset = Math.min(byteOffset, fmt.dataOffset + dataSize);
      return {
        byteOffset,
        targetSample,
        streamSample: byteOffset === fmt.dataOffset ? -fmt.trimStart : streamSample,
      };
    }

    return null;
  }

  resetForSeek(target: SeekTarget): void {
    this.buf = new Uint8Array(0);
    this.id3Skip = 0;
    this.fileCursor = target.byteOffset;
    this.sampleCursor = target.streamSample + (this.format?.trimStart ?? 0);
    this.resyncPending = true;
    this.skipFrames = 0;
    this.seekFrame = this.cbr ? Math.round(this.sampleCursor / this.samplesPerFrame) : undefined;
    this.observingSequential = target.byteOffset === (this.format?.dataOffset ?? 0);
    this.pendingCheckpoint = undefined;
  }

  private pushVerifiedCheckpoint(byteOffset: number, sample: number): void {
    this.verifiedIndex.push({ byteOffset, sample });
    if (this.verifiedIndex.length >= 4096) {
      this.verifiedIndex = this.verifiedIndex.filter((_, idx) => idx % 2 === 0);
      this.verifiedIndexStride *= 2;
    }
  }

  private isTrailingId3v1(offset: number): boolean {
    const tailLen = this.buf.byteLength - offset;
    return (
      tailLen >= 3 &&
      tailLen <= 128 &&
      this.buf[offset] === 0x54 &&
      this.buf[offset + 1] === 0x41 &&
      this.buf[offset + 2] === 0x47
    );
  }

  /**
   * Confirms the first sync after a seek (a mid-frame landing can hit a false 0xFFE
   * pattern) and, for CBR, works out how many whole frames precede the planned one.
   * Returns false when `header` is not a real frame start.
   */
  private confirmSeekSync(header: Mp3FrameHeader, eof: boolean): boolean | 'wait' {
    if (!eof) {
      if (this.buf.byteLength < header.frameLength + 4) return 'wait';
      if (!this.isTrailingId3v1(header.frameLength)) {
        const next = parseMp3FrameHeader(this.buf, header.frameLength);
        if (!next || next.sampleRate !== header.sampleRate || next.channels !== header.channels) {
          return false;
        }
      }
    }
    this.resyncPending = false;
    const dataOffset = this.format?.dataOffset ?? 0;
    if (this.seekFrame !== undefined && this.cbr && header.bitrateKbps === this.cbr.bitrateKbps) {
      const found = Math.round((this.fileCursor - dataOffset) / this.cbr.frameBytes);
      this.skipFrames = Math.max(0, this.seekFrame - found);
    }
    this.seekFrame = undefined;
    return true;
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
        this.pendingCheckpoint = undefined;
        // Resync byte-by-byte to the next 0xFF sync candidate.
        let next = 1;
        while (next < this.buf.byteLength && this.buf[next] !== 0xff) next++;
        this.consume(next);
        continue;
      }

      if (this.pendingCheckpoint) {
        const pending = this.pendingCheckpoint;
        this.pendingCheckpoint = undefined;
        if (
          this.fileCursor === pending.nextByteOffset &&
          header.sampleRate === pending.sampleRate &&
          header.channels === pending.channels
        ) {
          this.pushVerifiedCheckpoint(pending.byteOffset, pending.sample);
        }
      }

      if (this.buf.byteLength < header.frameLength) {
        break;
      }

      // Before format lock, require either EOF, a trailing ID3v1 tag, or a second valid sync header
      // right after frame 0 to guard against false 0xFFE sync hits inside non-ID3 metadata.
      if (!this.format && !eof) {
        if (this.buf.byteLength < header.frameLength + 4) break;
        const trailingId3v1 = this.isTrailingId3v1(header.frameLength);
        const nextHeader = trailingId3v1 ? null : parseMp3FrameHeader(this.buf, header.frameLength);
        if (!trailingId3v1 && (!nextHeader || nextHeader.sampleRate !== header.sampleRate)) {
          this.consume(1);
          continue;
        }
      }

      if (this.format && this.resyncPending) {
        const confirmed = this.confirmSeekSync(header, eof);
        if (confirmed === 'wait') break;
        if (!confirmed) {
          this.consume(1);
          continue;
        }
      }

      const frameBytes = this.buf.slice(0, header.frameLength);
      const frameOffset = this.fileCursor;
      const remainingAfterFrame = this.buf.byteLength - header.frameLength;
      const nextFrameHeader =
        remainingAfterFrame >= 4 ? parseMp3FrameHeader(this.buf, header.frameLength) : null;
      const hasContiguousNext = Boolean(
        nextFrameHeader &&
          nextFrameHeader.sampleRate === header.sampleRate &&
          nextFrameHeader.channels === header.channels,
      );
      this.consume(header.frameLength);

      if (this.skipFrames > 0) {
        this.skipFrames--;
        continue;
      }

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
        this.observedHighWaterByte = dataOffset;
        this.observingSequential = true;
        this.toc = xing?.toc;
        this.hasVbrTag = Boolean(xing && xing.tag !== 'Info');
        // `Info` is LAME's CBR tag; a stream without any tag is treated as CBR until bitrate varies.
        if (!xing || xing.tag === 'Info') {
          this.cbr = {
            frameBytes:
              (header.samplesPerFrame / 8) * ((header.bitrateKbps * 1000) / header.sampleRate),
            bitrateKbps: header.bitrateKbps,
          };
        }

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

      let statsUpdated = false;
      if (this.observingSequential && frameOffset >= this.observedHighWaterByte) {
        const frameSample = this.sampleCursor - (this.format?.trimStart ?? 0);
        if (this.observedAudioFrames % this.verifiedIndexStride === 0) {
          if (hasContiguousNext) {
            this.pushVerifiedCheckpoint(frameOffset, frameSample);
          } else if (!eof && remainingAfterFrame < 4) {
            this.pendingCheckpoint = {
              byteOffset: frameOffset,
              nextByteOffset: frameOffset + header.frameLength,
              sample: frameSample,
              sampleRate: header.sampleRate,
              channels: header.channels,
            };
          }
        }
        this.verifiedEndSample = frameSample + header.samplesPerFrame;
        this.observedAudioBytes += frameBytes.byteLength;
        this.observedAudioFrames++;
        this.observedHighWaterByte = frameOffset + frameBytes.byteLength;
        statsUpdated = true;
      }
      if (this.cbr && header.bitrateKbps !== this.cbr.bitrateKbps) {
        // Untagged VBR stream: bitrate changed after frame 0, so drop the CBR assumption
        // and switch to an observed average byteRate estimate for subsequent seeks.
        this.cbr = undefined;
        statsUpdated = true;
      }
      if (
        statsUpdated &&
        !this.cbr &&
        !this.hasVbrTag &&
        this.format &&
        this.observedAudioFrames > 0
      ) {
        const observedSec = (this.observedAudioFrames * header.samplesPerFrame) / header.sampleRate;
        if (observedSec > 0) {
          const byteRate = this.observedAudioBytes / observedSec;
          const duration =
            this.audioDataBytes && byteRate > 0
              ? this.audioDataBytes / byteRate
              : this.format.duration;
          this.format = {
            ...this.format,
            byteRate,
            duration,
          };
        }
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
