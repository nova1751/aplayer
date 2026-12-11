import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function fourcc(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
}

/**
 * Streaming RIFF/WAVE demuxer for uncompressed PCM (8/16/24/32-bit int and 32-bit float).
 * Emits frame-aligned raw PCM slices as soon as the `data` chunk header arrives.
 */
export class WavDemuxer implements StreamDemuxer {
  format: AudioFormat | null = null;
  private buf: Uint8Array = new Uint8Array(0);
  private fileCursor = 0;
  private inData = false;
  private dataBytesRemaining = Number.POSITIVE_INFINITY;
  private sampleCursor = 0;
  private fmtParsed: {
    channels: number;
    sampleRate: number;
    byteRate: number;
    blockAlign: number;
    bitsPerSample: number;
    isFloat: boolean;
    channelMask?: number;
  } | null = null;
  private riffHeaderParsed = false;
  private riffSize = 0;
  private streamingPlaceholder = false;
  private skipBytes = 0;

  private readonly contentLength?: number;

  constructor(contentLength?: number) {
    this.contentLength = contentLength;
  }

  push(chunk: Uint8Array): DemuxedPacket[] {
    if (chunk.byteLength === 0) return [];
    this.buf = concat(this.buf, chunk);
    const packets: DemuxedPacket[] = [];

    if (!this.inData) {
      if (!this.parseHeaders()) return packets;
    }

    const fmt = this.format;
    if (!fmt?.pcm || this.dataBytesRemaining <= 0) {
      this.buf = new Uint8Array(0);
      return packets;
    }

    const blockAlign = fmt.pcm.blockAlign;
    const available = Math.min(this.buf.byteLength, this.dataBytesRemaining);
    const usable = Math.floor(available / blockAlign) * blockAlign;
    if (usable > 0) {
      const slice = this.buf.slice(0, usable);
      const frames = usable / blockAlign;
      packets.push({
        data: slice,
        timestampUs: Math.round((this.sampleCursor / fmt.sampleRate) * 1_000_000),
        durationUs: Math.round((frames / fmt.sampleRate) * 1_000_000),
        sampleOffset: this.sampleCursor,
        samples: frames,
      });
      this.sampleCursor += frames;
      this.dataBytesRemaining -= usable;
      this.fileCursor += usable;
      this.buf = this.buf.subarray(usable);
    }
    if (this.dataBytesRemaining === 0) {
      this.buf = new Uint8Array(0);
    }
    return packets;
  }

  flush(): DemuxedPacket[] {
    this.buf = new Uint8Array(0);
    return [];
  }

  seekPlan(targetSeconds: number): SeekTarget | null {
    const fmt = this.format;
    if (!fmt?.pcm) return null;
    const total = fmt.totalFrames ?? Number.POSITIVE_INFINITY;
    const clampedSec = Math.max(0, targetSeconds);
    const targetSample = Math.min(Math.round(clampedSec * fmt.sampleRate), total);
    return {
      byteOffset: fmt.dataOffset + targetSample * fmt.pcm.blockAlign,
      targetSample,
      streamSample: targetSample,
    };
  }

  resetForSeek(target: SeekTarget): void {
    const fmt = this.format;
    if (!fmt?.pcm) return;
    this.buf = new Uint8Array(0);
    this.inData = true;
    this.sampleCursor = target.streamSample;
    this.fileCursor = target.byteOffset;
    if (fmt.dataSize !== undefined && !this.streamingPlaceholder) {
      const consumed = target.byteOffset - fmt.dataOffset;
      this.dataBytesRemaining = Math.max(0, fmt.dataSize - consumed);
    } else {
      this.dataBytesRemaining = Number.POSITIVE_INFINITY;
    }
  }

  private consume(n: number) {
    this.buf = this.buf.subarray(n);
    this.fileCursor += n;
  }

  private parseHeaders(): boolean {
    if (!this.riffHeaderParsed) {
      if (this.buf.byteLength < 12) return false;
      if (fourcc(this.buf, 0) !== 'RIFF' || fourcc(this.buf, 8) !== 'WAVE') {
        throw new Error('Invalid WAV header');
      }
      const riffView = new DataView(this.buf.buffer, this.buf.byteOffset, 12);
      this.riffSize = riffView.getUint32(4, true);
      this.riffHeaderParsed = true;
      this.consume(12);
    }

    while (true) {
      if (this.skipBytes > 0) {
        if (this.buf.byteLength < this.skipBytes) {
          this.skipBytes -= this.buf.byteLength;
          this.fileCursor += this.buf.byteLength;
          this.buf = new Uint8Array(0);
          return false;
        }
        this.consume(this.skipBytes);
        this.skipBytes = 0;
      }

      if (this.buf.byteLength < 8) return false;
      const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
      const id = fourcc(this.buf, 0);
      const size = view.getUint32(4, true);

      if (id === 'fmt ') {
        if (this.buf.byteLength < 8 + size) return false;
        if (size < 16) throw new Error('Invalid WAV fmt chunk');
        let tag = view.getUint16(8, true);
        const channels = view.getUint16(10, true);
        const sampleRate = view.getUint32(12, true);
        const byteRate = view.getUint32(16, true);
        const blockAlign = view.getUint16(20, true);
        const bitsPerSample = view.getUint16(22, true);
        let channelMask: number | undefined;
        if (tag === 0xfffe && size >= 40) {
          channelMask = view.getUint32(28, true) || undefined;
          tag = view.getUint16(32, true);
        }
        if ((tag !== 1 && tag !== 3) || channels < 1 || channels > 8 || sampleRate < 8000) {
          throw new Error(`Unsupported WAV format tag ${tag}`);
        }
        const isFloat = tag === 3;
        if (
          (isFloat && bitsPerSample !== 32) ||
          (!isFloat && ![8, 16, 24, 32].includes(bitsPerSample)) ||
          blockAlign !== channels * (bitsPerSample / 8)
        ) {
          throw new Error(`Unsupported WAV PCM layout (${bitsPerSample}-bit)`);
        }
        this.fmtParsed = {
          channels,
          sampleRate,
          byteRate,
          blockAlign,
          bitsPerSample,
          isFloat,
          channelMask,
        };
        const padded = size + (size & 1);
        if (this.buf.byteLength >= 8 + padded) {
          this.consume(8 + padded);
        } else {
          this.skipBytes = 8 + padded - this.buf.byteLength;
          this.fileCursor += this.buf.byteLength;
          this.buf = new Uint8Array(0);
          return false;
        }
        continue;
      }

      if (id === 'data') {
        if (!this.fmtParsed) throw new Error('WAV data chunk preceded fmt chunk');
        this.consume(8);
        const dataOffset = this.fileCursor;
        const streamingPlaceholder =
          size === 0xffffffff ||
          (size === 0 && (this.riffSize === 0 || this.riffSize === 0xffffffff));
        this.streamingPlaceholder = streamingPlaceholder;
        let dataSize: number | undefined;
        if (!streamingPlaceholder) {
          dataSize = size;
        } else if (this.contentLength && this.contentLength > dataOffset) {
          dataSize = this.contentLength - dataOffset;
        }
        const totalFrames =
          dataSize !== undefined ? Math.floor(dataSize / this.fmtParsed.blockAlign) : undefined;
        const duration =
          totalFrames !== undefined ? totalFrames / this.fmtParsed.sampleRate : undefined;
        // Never cap streaming placeholder WAVs by an external Content-Length hint;
        // let the stream drain until actual EOF so transparent decompression cannot truncate PCM.
        this.dataBytesRemaining = streamingPlaceholder ? Number.POSITIVE_INFINITY : size;
        this.format = {
          codec: 'pcm',
          sampleRate: this.fmtParsed.sampleRate,
          channels: this.fmtParsed.channels,
          totalFrames,
          duration,
          trimStart: 0,
          trimEnd: 0,
          dataOffset,
          dataSize,
          byteRate: this.fmtParsed.byteRate,
          pcm: {
            bitsPerSample: this.fmtParsed.bitsPerSample,
            isFloat: this.fmtParsed.isFloat,
            blockAlign: this.fmtParsed.blockAlign,
            ...(this.fmtParsed.channelMask !== undefined
              ? { channelMask: this.fmtParsed.channelMask }
              : {}),
          },
        };
        this.inData = true;
        return true;
      }

      // Skip any other RIFF chunk (LIST, JUNK, bext, fact, etc.).
      const padded = size + (size & 1);
      if (this.buf.byteLength >= 8 + padded) {
        this.consume(8 + padded);
      } else {
        this.skipBytes = 8 + padded - this.buf.byteLength;
        this.fileCursor += this.buf.byteLength;
        this.buf = new Uint8Array(0);
        return false;
      }
    }
  }
}

/** Convert a frame-aligned PCM packet directly to planar Float32Array channels. */
export function decodePcmPacket(data: Uint8Array, format: AudioFormat): Float32Array[] {
  const pcm = format.pcm;
  if (!pcm) throw new Error('Missing PCM metadata');
  const { channels } = format;
  const { bitsPerSample, isFloat, blockAlign } = pcm;
  const frames = Math.floor(data.byteLength / blockAlign);
  const output: Float32Array[] = [];
  for (let c = 0; c < channels; c++) output.push(new Float32Array(frames));
  if (frames === 0) return output;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (isFloat && bitsPerSample === 32) {
    let pos = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < channels; c++) {
        output[c][f] = view.getFloat32(pos, true);
        pos += 4;
      }
    }
  } else if (bitsPerSample === 16) {
    let pos = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < channels; c++) {
        output[c][f] = view.getInt16(pos, true) / 32768;
        pos += 2;
      }
    }
  } else if (bitsPerSample === 24) {
    let pos = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < channels; c++) {
        const b0 = data[pos];
        const b1 = data[pos + 1];
        const b2 = data[pos + 2];
        const sample = ((b2 << 24) | (b1 << 16) | (b0 << 8)) >> 8;
        output[c][f] = sample / 8388608;
        pos += 3;
      }
    }
  } else if (bitsPerSample === 32) {
    let pos = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < channels; c++) {
        output[c][f] = view.getInt32(pos, true) / 2147483648;
        pos += 4;
      }
    }
  } else if (bitsPerSample === 8) {
    let pos = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < channels; c++) {
        output[c][f] = (data[pos++] - 128) / 128;
      }
    }
  }
  return output;
}
