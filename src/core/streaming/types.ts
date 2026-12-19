export type StreamCodec = 'pcm' | 'mp3' | 'flac' | 'aac' | 'opus';

export interface PcmFormat {
  bitsPerSample: number;
  isFloat: boolean;
  blockAlign: number;
  /** Optional WAVE_FORMAT_EXTENSIBLE speaker bitmask (`dwChannelMask`). */
  channelMask?: number;
}

export interface AudioFormat {
  codec: StreamCodec;
  sampleRate: number;
  channels: number;
  /** Total valid audio frames after priming/padding trim, when known from headers. */
  totalFrames?: number;
  /** Duration in seconds, when known or estimated from container/content-length. */
  duration?: number;
  /** WebCodecs codec string (e.g. 'mp3', 'flac', 'mp4a.40.2', 'opus'). */
  webCodecsCodec?: string;
  /** Codec initialization description required by WebCodecs (e.g. FLAC header, AAC ASC, OpusHead). */
  description?: Uint8Array;
  /** Decoded frames to discard at the start of the stream (priming / encoder delay). */
  trimStart: number;
  /** Decoded frames to discard at the end of the stream (encoder padding). */
  trimEnd: number;
  /** Byte offset in the resource where encoded audio payload begins. */
  dataOffset: number;
  /** Byte length of encoded audio payload, when known. */
  dataSize?: number;
  /** Estimated byte rate (bytes per second) for CBR seek / duration fallback. */
  byteRate?: number;
  /** PCM layout details when codec === 'pcm'. */
  pcm?: PcmFormat;
}

export interface DemuxedPacket {
  data: Uint8Array;
  /** Timestamp in microseconds relative to stream start. */
  timestampUs: number;
  /** Duration in microseconds, when known. */
  durationUs?: number;
  /** Exact source sample index before trimming, when known. */
  sampleOffset?: number;
  /** Number of audio frames represented by this packet, when known. */
  samples?: number;
}

export interface SeekTarget {
  /** Byte offset in the HTTP resource to begin fetching from. */
  byteOffset: number;
  /** Exact target sample index (after trimStart) requested by the caller. */
  targetSample: number;
  /**
   * Source sample index (after trimStart) corresponding to byteOffset. Negative
   * when byteOffset lies inside the priming region that must still be trimmed.
   */
  streamSample: number;
  /** True when byteOffset was estimated without a seek index and should be calibrated from frame headers. */
  approximate?: boolean;
  /** Optional known upper bound strictly after `targetSample` for tighter in-memory binary refinement. */
  upperBound?: {
    byteOffset: number;
    sample: number;
  };
}

export interface StreamDemuxer {
  readonly format: AudioFormat | null;
  /**
   * When an MP4/M4A file places `moov` after `mdat`, reports the byte offset of
   * the tail metadata so the stream reader can fetch it via a Range request.
   */
  readonly pendingMoovOffset?: number;
  push(chunk: Uint8Array): DemuxedPacket[];
  flush(): DemuxedPacket[];
  seekPlan(targetSeconds: number, contentLength?: number): SeekTarget | null;
  resetForSeek(target: SeekTarget): void;
  /** Provide a Range-fetched tail `moov` buffer for non-fast-start MP4 files. */
  supplyMoov?(bytes: Uint8Array): DemuxedPacket[];
}
