/**
 * Stateful per-channel polyphase Kaiser-windowed sinc FIR resampler for
 * streaming audio chunks.
 *
 * - When `sourceRate === targetRate` this is a zero-allocation pass-through so
 *   sample-accurate playback stays bit-exact.
 * - When rates differ (for example 44.1 kHz → 48 kHz upsampling or 96 kHz → 48 kHz
 *   downsampling), a 32-tap (16-wing) Kaiser-windowed sinc filter with automatic
 *   anti-aliasing cutoff and 512 precomputed polyphase banks yields >75–100 dB
 *   stopband rejection, flat passband, exact integer frame accounting, and
 *   chunk-size-independent output across arbitrary chunk boundaries.
 */

const BASE_HALF_TAPS = 16;
const MAX_HALF_TAPS = 128;
const PHASES = 512;
const KAISER_BETA = 7.0;

interface PolyphaseBank {
  readonly halfTaps: number;
  readonly taps: number;
  readonly table: Float32Array;
}

const tableCache = new Map<string, PolyphaseBank>();

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const half = x * 0.5;
  for (let k = 1; k <= 25; k++) {
    const ratio = half / k;
    term *= ratio * ratio;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

function getPolyphaseBank(sourceRate: number, targetRate: number): PolyphaseBank {
  const key = `${sourceRate}:${targetRate}`;
  const cached = tableCache.get(key);
  if (cached) return cached;

  // Scale half-wing taps with decimation ratio so high-ratio downsampling (e.g. 192->48 or 384->48)
  // preserves a sharp anti-aliasing transition band in target frequency units.
  const downRatio = sourceRate > targetRate ? sourceRate / targetRate : 1;
  const halfTaps = Math.min(
    MAX_HALF_TAPS,
    Math.max(BASE_HALF_TAPS, Math.ceil(BASE_HALF_TAPS * downRatio)),
  );
  const taps = halfTaps * 2;

  const cutoff = targetRate < sourceRate ? 0.9 * (targetRate / sourceRate) : 0.94;
  const table = new Float32Array((PHASES + 1) * taps);
  const invI0Beta = 1 / besselI0(KAISER_BETA);

  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    const base = p * taps;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const x = k - (halfTaps - 1) - frac;
      const norm = x / halfTaps;
      const win =
        Math.abs(norm) < 1 ? besselI0(KAISER_BETA * Math.sqrt(1 - norm * norm)) * invI0Beta : 0;
      const sinc = Math.abs(x) < 1e-9 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x);
      const coeff = sinc * win;
      table[base + k] = coeff;
      sum += coeff;
    }
    if (sum !== 0) {
      const invSum = 1 / sum;
      for (let k = 0; k < taps; k++) table[base + k] *= invSum;
    }
  }

  // Bound the module cache in case unusual dynamic rates are tested.
  if (tableCache.size >= 16) {
    const first = tableCache.keys().next().value;
    if (first !== undefined) tableCache.delete(first);
  }
  const bank: PolyphaseBank = { halfTaps, taps, table };
  tableCache.set(key, bank);
  return bank;
}

export class StreamingResampler {
  readonly sourceRate: number;
  readonly targetRate: number;
  readonly channels: number;
  private readonly ratio: number;
  private readonly passthrough: boolean;
  private readonly bank: PolyphaseBank | null;
  private readonly historyLen: number;
  private totalIn = 0;
  private totalOut = 0;
  private history: Float32Array[] = [];
  private primed = false;
  private flushed = false;

  constructor(sourceRate: number, targetRate: number, channels: number) {
    this.sourceRate = sourceRate;
    this.targetRate = targetRate;
    this.channels = channels;
    this.passthrough = sourceRate === targetRate;
    this.ratio = sourceRate / targetRate;
    this.bank = this.passthrough ? null : getPolyphaseBank(sourceRate, targetRate);
    // Keep enough trailing source history so an output delayed by the cumulative
    // rounded-frame cap (at extreme decimation ratios where 0.5*ratio > halfTaps)
    // still has its complete left tap wing available on the next chunk.
    this.historyLen = this.bank
      ? Math.max(this.bank.taps, Math.ceil(0.5 * this.ratio) + this.bank.halfTaps + 2)
      : 0;
    if (this.bank) {
      for (let c = 0; c < channels; c++) {
        this.history.push(new Float32Array(this.historyLen));
      }
    }
  }

  get isPassthrough(): boolean {
    return this.passthrough;
  }

  get halfTaps(): number {
    return this.bank?.halfTaps ?? 0;
  }

  /**
   * Emit all remaining output samples belonging to the current segment (`o * sourceRate < totalIn * targetRate`)
   * using the next track's leading source samples as the right FIR filter wing, while preserving
   * `history`, `totalIn`, and `totalOut` so the successor can continue seamlessly on the same instance.
   */
  finishSegmentWithLookahead(lookahead: Float32Array[]): Float32Array[] | null {
    if (this.passthrough || !this.primed || this.flushed) return null;
    const bank = this.bank;
    if (!bank) return null;
    const { halfTaps, taps, table } = bank;
    const histLen = this.historyLen;

    const targetOut = Math.round((this.totalIn * this.targetRate) / this.sourceRate);
    const count = Math.max(0, targetOut - this.totalOut);
    if (count === 0) return null;

    const windowStart = this.totalIn - histLen;
    const lookLen = lookahead[0]?.length ?? 0;
    const output: Float32Array[] = [];
    for (let c = 0; c < this.channels; c++) {
      const hist = this.history[c];
      const nextSrc = lookahead[c];
      const fallbackLast = hist[histLen - 1];
      const out = new Float32Array(count);
      for (let o = 0; o < count; o++) {
        const pos = (this.totalOut + o) * this.ratio;
        const i = Math.floor(pos);
        const phase = Math.round((pos - i) * PHASES);
        const phaseBase = phase * taps;
        const localStart = i - (halfTaps - 1) - windowStart;

        let acc = 0;
        for (let k = 0; k < taps; k++) {
          const idx = localStart + k;
          let sample: number;
          if (idx < 0) {
            sample = hist[0];
          } else if (idx < histLen) {
            sample = hist[idx];
          } else {
            const aheadIdx = idx - histLen;
            sample =
              nextSrc && lookLen > 0
                ? nextSrc[aheadIdx < lookLen ? aheadIdx : lookLen - 1]
                : fallbackLast;
          }
          acc += sample * table[phaseBase + k];
        }
        out[o] = acc;
      }
      output.push(out);
    }
    this.totalOut += count;
    return output;
  }

  reset() {
    this.totalIn = 0;
    this.totalOut = 0;
    this.primed = false;
    this.flushed = false;
    for (const h of this.history) h.fill(0);
  }

  process(input: Float32Array[]): Float32Array[] {
    if (this.passthrough) return input;
    const inLen = input[0]?.length ?? 0;
    if (inLen === 0) return input;
    const bank = this.bank;
    if (!bank) return input;
    const { halfTaps, taps, table } = bank;

    const chCount = Math.min(this.channels, input.length);
    if (!this.primed) {
      // Edge-extend the leading sample across the filter wing so output[0] has no startup click.
      for (let c = 0; c < chCount; c++) {
        this.history[c].fill(input[c][0] ?? 0);
      }
      this.primed = true;
    }

    // Combined window covers global source coordinates [windowStart, this.totalIn + inLen - 1]
    // where local indices 0..historyLen-1 live in `history` and historyLen..historyLen+inLen-1 live in `input`.
    const histLen = this.historyLen;
    const windowStart = this.totalIn - histLen;
    // Tap k = taps - 1 reads global index `floor(pos) + halfTaps`, so we require
    // `floor(pos) + halfTaps < totalIn + inLen` <=> `pos < totalIn + inLen - halfTaps`.
    const nextTotalIn = this.totalIn + inLen;
    const limitGlobal = nextTotalIn - halfTaps;
    let outLen = 0;
    if (limitGlobal > 0 && this.totalOut * this.sourceRate < limitGlobal * this.targetRate) {
      const targetEnd = Math.ceil((limitGlobal * this.targetRate) / this.sourceRate);
      outLen = Math.max(0, targetEnd - this.totalOut);
      while (
        outLen > 0 &&
        (this.totalOut + outLen - 1) * this.sourceRate >= limitGlobal * this.targetRate
      ) {
        outLen--;
      }
      while ((this.totalOut + outLen) * this.sourceRate < limitGlobal * this.targetRate) {
        outLen++;
      }
      // Never emit past the final rounded output frame count for the cumulative input seen so far.
      const maxForCumulative = Math.round((nextTotalIn * this.targetRate) / this.sourceRate);
      outLen = Math.min(outLen, Math.max(0, maxForCumulative - this.totalOut));
    }

    const output: Float32Array[] = [];
    for (let c = 0; c < chCount; c++) {
      const hist = this.history[c];
      const src = input[c];
      const out = new Float32Array(outLen);

      for (let o = 0; o < outLen; o++) {
        const pos = (this.totalOut + o) * this.ratio;
        const i = Math.floor(pos);
        const phase = Math.round((pos - i) * PHASES);
        const phaseBase = phase * taps;
        const localStart = i - (halfTaps - 1) - windowStart;

        let acc = 0;
        if (localStart >= histLen) {
          // Fast path: all taps lie strictly inside `src`.
          const srcBase = localStart - histLen;
          for (let k = 0; k < taps; k++) {
            acc += src[srcBase + k] * table[phaseBase + k];
          }
        } else {
          for (let k = 0; k < taps; k++) {
            const idx = localStart + k;
            const sample = idx < 0 ? hist[0] : idx < histLen ? hist[idx] : src[idx - histLen];
            acc += sample * table[phaseBase + k];
          }
        }
        out[o] = acc;
      }
      output.push(out);

      // Update trailing historyLen-sample history.
      if (inLen >= histLen) {
        hist.set(src.subarray(inLen - histLen));
      } else {
        hist.copyWithin(0, inLen);
        hist.set(src, histLen - inLen);
      }
    }

    this.totalIn = nextTotalIn;
    this.totalOut += outLen;
    return output;
  }

  /** Flush remaining tail samples at EOF by edge-clamping past the final sample. */
  flush(): Float32Array[] | null {
    if (this.passthrough || !this.primed || this.flushed) return null;
    this.flushed = true;
    const bank = this.bank;
    if (!bank) return null;
    const { halfTaps, taps, table } = bank;
    const histLen = this.historyLen;

    const totalExpected = Math.round((this.totalIn * this.targetRate) / this.sourceRate);
    const remaining = Math.max(0, totalExpected - this.totalOut);
    if (remaining === 0) return null;

    const windowStart = this.totalIn - histLen;
    const output: Float32Array[] = [];
    for (let c = 0; c < this.channels; c++) {
      const hist = this.history[c];
      const last = hist[histLen - 1];
      const out = new Float32Array(remaining);
      for (let o = 0; o < remaining; o++) {
        const pos = (this.totalOut + o) * this.ratio;
        const i = Math.floor(pos);
        const phase = Math.round((pos - i) * PHASES);
        const phaseBase = phase * taps;
        const localStart = i - (halfTaps - 1) - windowStart;

        let acc = 0;
        for (let k = 0; k < taps; k++) {
          const idx = localStart + k;
          const sample = idx >= histLen ? last : idx < 0 ? hist[0] : hist[idx];
          acc += sample * table[phaseBase + k];
        }
        out[o] = acc;
      }
      output.push(out);
    }
    this.totalOut += remaining;
    return output;
  }
}
