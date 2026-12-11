const SQRT1_2 = Math.SQRT1_2;

// Standard WAVE_FORMAT_EXTENSIBLE speaker bit positions and their stereo downmix gains [L, R].
const SPEAKER_WEIGHTS: ReadonlyArray<readonly [bit: number, left: number, right: number]> = [
  [0x0001, 1, 0], // Front Left
  [0x0002, 0, 1], // Front Right
  [0x0004, SQRT1_2, SQRT1_2], // Front Center
  [0x0008, 0, 0], // LFE (omitted per ITU-R BS.775)
  [0x0010, SQRT1_2, 0], // Back Left
  [0x0020, 0, SQRT1_2], // Back Right
  [0x0040, SQRT1_2, 0], // Front Left of Center
  [0x0080, 0, SQRT1_2], // Front Right of Center
  [0x0100, SQRT1_2, SQRT1_2], // Back Center (6.1)
  [0x0200, SQRT1_2, 0], // Side Left
  [0x0400, 0, SQRT1_2], // Side Right
  [0x0800, SQRT1_2, SQRT1_2], // Top Center
  [0x1000, SQRT1_2, 0], // Top Front Left
  [0x2000, SQRT1_2, SQRT1_2], // Top Front Center
  [0x4000, 0, SQRT1_2], // Top Front Right
  [0x8000, SQRT1_2, 0], // Top Back Left
  [0x10000, SQRT1_2, SQRT1_2], // Top Back Center
  [0x20000, 0, SQRT1_2], // Top Back Right
];

const DEFAULT_WEIGHTS: Readonly<Record<number, ReadonlyArray<readonly [number, number]>>> = {
  // 3.0: L, R, C
  3: [
    [1, 0],
    [0, 1],
    [SQRT1_2, SQRT1_2],
  ],
  // 4.0: L, R, Ls, Rs
  4: [
    [1, 0],
    [0, 1],
    [SQRT1_2, 0],
    [0, SQRT1_2],
  ],
  // 5.0: L, R, C, Ls, Rs
  5: [
    [1, 0],
    [0, 1],
    [SQRT1_2, SQRT1_2],
    [SQRT1_2, 0],
    [0, SQRT1_2],
  ],
  // 5.1: L, R, C, LFE, Ls, Rs
  6: [
    [1, 0],
    [0, 1],
    [SQRT1_2, SQRT1_2],
    [0, 0],
    [SQRT1_2, 0],
    [0, SQRT1_2],
  ],
  // 6.1: L, R, C, LFE, BC, SL, SR
  7: [
    [1, 0],
    [0, 1],
    [SQRT1_2, SQRT1_2],
    [0, 0],
    [SQRT1_2, SQRT1_2],
    [SQRT1_2, 0],
    [0, SQRT1_2],
  ],
  // 7.1: L, R, C, LFE, BL, BR, SL, SR
  8: [
    [1, 0],
    [0, 1],
    [SQRT1_2, SQRT1_2],
    [0, 0],
    [SQRT1_2, 0],
    [0, SQRT1_2],
    [SQRT1_2, 0],
    [0, SQRT1_2],
  ],
};

function matchChannelMask(
  count: number,
  channelMask?: number,
): ReadonlyArray<readonly [number, number]> | null {
  if (!channelMask || channelMask <= 0) return null;
  const matched: Array<readonly [number, number]> = [];
  for (const [bit, l, r] of SPEAKER_WEIGHTS) {
    if (channelMask & bit) matched.push([l, r]);
  }
  return matched.length === count ? matched : null;
}

function resolveWeights(
  count: number,
  channelMask?: number,
): ReadonlyArray<readonly [number, number]> {
  const matched = matchChannelMask(count, channelMask);
  if (matched) return matched;
  const preset = DEFAULT_WEIGHTS[count];
  if (preset) return preset;
  // Generic fallback for >8 channels: map even channels to L, odd to R.
  return Array.from({ length: count }, (_, idx) =>
    idx < 2 ? (idx === 0 ? [1, 0] : [0, 1]) : idx % 2 === 0 ? [SQRT1_2, 0] : [0, SQRT1_2],
  );
}

/**
 * Downmix multichannel PCM (>2 channels, e.g. 5.1 / 6.1 / 7.1) and non-standard
 * 2-channel WAVE_FORMAT_EXTENSIBLE layouts (e.g. FC + LFE) to stereo using ITU-R BS.775
 * coefficients with peak-safe normalization so center dialogue and surrounds are preserved
 * without clipping. Mono and standard stereo (FL + FR) are returned unchanged without allocation.
 */
export function downmixToStereo(channels: Float32Array[], channelMask?: number): Float32Array[] {
  const count = channels.length;
  if (count <= 1) return channels;
  if (count === 2) {
    if (!channelMask || channelMask === 0x0003) return channels;
    if (!matchChannelMask(count, channelMask)) return channels;
  }
  const frames = channels[0]?.length ?? 0;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const weights = resolveWeights(count, channelMask);

  let sumL = 0;
  let sumR = 0;
  for (const [wl, wr] of weights) {
    sumL += wl;
    sumR += wr;
  }
  const norm = 1 / Math.max(1, sumL, sumR);

  for (let c = 0; c < count; c++) {
    const [wl, wr] = weights[c];
    if (wl === 0 && wr === 0) continue;
    const src = channels[c];
    const gl = wl * norm;
    const gr = wr * norm;
    if (gl > 0 && gr > 0) {
      for (let i = 0; i < frames; i++) {
        const sample = src[i];
        left[i] += sample * gl;
        right[i] += sample * gr;
      }
    } else if (gl > 0) {
      for (let i = 0; i < frames; i++) left[i] += src[i] * gl;
    } else if (gr > 0) {
      for (let i = 0; i < frames; i++) right[i] += src[i] * gr;
    }
  }
  return [left, right];
}
