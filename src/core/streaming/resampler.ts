/**
 * Stateful per-channel Catmull-Rom cubic resampler for streaming audio chunks.
 *
 * When sourceRate === targetRate this is a zero-allocation pass-through so
 * sample-accurate playback stays bit-exact. When rates differ (for example a
 * 44.1 kHz track playing on a 48 kHz AudioContext), the 4-sample history and
 * integer-exact frame accounting carry smoothly across chunk boundaries with
 * no clicks, drift, or chunk-size-dependent output length variation.
 */
export class StreamingResampler {
  readonly sourceRate: number;
  readonly targetRate: number;
  readonly channels: number;
  private readonly ratio: number;
  private readonly passthrough: boolean;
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
    if (!this.passthrough) {
      for (let c = 0; c < channels; c++) {
        this.history.push(new Float32Array(4));
      }
    }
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

    const chCount = Math.min(this.channels, input.length);
    if (!this.primed) {
      // Prime 4-sample history with first sample so output[0] starts cleanly at src[0].
      for (let c = 0; c < chCount; c++) {
        const first = input[c][0] ?? 0;
        this.history[c].fill(first);
      }
      this.primed = true;
    }

    // Window spans source coordinates [windowStart, this.totalIn + inLen - 1] where
    // local index 0..3 is history and 4..4+inLen-1 is `input`.
    const windowStart = this.totalIn - 4;
    // Catmull-Rom needs i-1, i, i+1, i+2 < totalLen, so global source floor(pos) <= totalIn + inLen - 3,
    // equivalently pos < totalIn + inLen - 2 (tested with exact integer arithmetic).
    const limitGlobal = this.totalIn + inLen - 2;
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
    }

    const output: Float32Array[] = [];
    for (let c = 0; c < chCount; c++) {
      const hist = this.history[c];
      const src = input[c];
      const out = new Float32Array(outLen);
      const sampleAt = (idx: number) => (idx < 4 ? hist[idx] : src[idx - 4]);

      for (let o = 0; o < outLen; o++) {
        const p = (this.totalOut + o) * this.ratio - windowStart;
        const i = Math.floor(p);
        const t = p - i;
        const y0 = sampleAt(i - 1);
        const y1 = sampleAt(i);
        const y2 = sampleAt(i + 1);
        const y3 = sampleAt(i + 2);
        const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
        const a1 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
        const a2 = -0.5 * y0 + 0.5 * y2;
        out[o] = ((a0 * t + a1) * t + a2) * t + y1;
      }
      output.push(out);

      // Update 4-sample tail history.
      if (inLen >= 4) {
        hist.set(src.subarray(inLen - 4));
      } else {
        hist.copyWithin(0, inLen);
        hist.set(src, 4 - inLen);
      }
    }

    this.totalIn += inLen;
    this.totalOut += outLen;
    return output;
  }

  /** Flush the 2 remaining lookahead samples at end-of-stream (one-shot per reset). */
  flush(): Float32Array[] | null {
    if (this.passthrough || !this.primed || this.flushed) return null;
    this.flushed = true;
    const pad: Float32Array[] = [];
    for (let c = 0; c < this.channels; c++) {
      const last = this.history[c][3] ?? 0;
      const tail = new Float32Array(2);
      tail.fill(last);
      pad.push(tail);
    }
    const out = this.process(pad);
    return (out[0]?.length ?? 0) > 0 ? out : null;
  }
}
