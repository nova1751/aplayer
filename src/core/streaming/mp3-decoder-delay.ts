/**
 * MPEG Layer III synthesis delay (528 + 1 samples). Decoders built on FFmpeg
 * (Chromium, Firefox) emit it ahead of the audio; Apple's decoder (WebKit)
 * removes it itself. LAME's `encoderDelay` header field excludes it.
 */
export const MP3_DECODER_DELAY = 529;

const FRAME_SAMPLES = 1152;
const PROBE_FRAME = 2;
const PROBE_TIMEOUT = 2000;

/**
 * One MPEG-1 Layer III mono 44.1 kHz 128 kbps frame (417 bytes). When `tone`
 * is set, granule 0 carries a single low-frequency spectral line (Huffman
 * table 1 pair x=1,y=0 = '01' + positive sign), every other line is zero.
 */
function probeFrame(tone: boolean): Uint8Array {
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0xc0]);
  // main_data_begin, private_bits, scfsi
  const fields: [value: number, bits: number][] = [
    [0, 9],
    [0, 5],
    [0, 4],
  ];
  const granule = (bits: number, bigValues: number, gain: number, table: number) =>
    fields.push(
      [bits, 12], // part2_3_length
      [bigValues, 9],
      [gain, 8],
      [0, 4], // scalefac_compress
      [0, 1], // window_switching_flag
      [table, 5],
      [0, 5],
      [0, 5],
      [0, 4], // region0_count
      [0, 3], // region1_count
      [0, 1],
      [0, 1],
      [0, 1],
    );
  if (tone) granule(3, 1, 190, 1);
  else granule(0, 0, 0, 0);
  granule(0, 0, 0, 0);
  let pos = 32;
  for (const [value, bits] of fields) {
    for (let i = bits - 1; i >= 0; i--, pos++) {
      if ((value >> i) & 1) frame[pos >> 3] |= 0x80 >> (pos & 7);
    }
  }
  if (tone) frame[21] = 0x40;
  return frame;
}

async function measure(): Promise<number> {
  const peak = { value: 0, at: -1 };
  let offset = 0;
  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        const plane = new Float32Array(data.numberOfFrames);
        data.copyTo(plane, { planeIndex: 0, format: 'f32-planar' });
        for (let i = 0; i < plane.length; i++) {
          const v = Math.abs(plane[i]);
          if (v > peak.value) {
            peak.value = v;
            peak.at = offset + i;
          }
        }
        offset += plane.length;
      } finally {
        data.close();
      }
    },
    error: () => {},
  });
  try {
    decoder.configure({ codec: 'mp3', sampleRate: 44100, numberOfChannels: 1 });
    for (let i = 0; i < 9; i++) {
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((i * FRAME_SAMPLES * 1e6) / 44100),
          data: probeFrame(i === PROBE_FRAME),
        }),
      );
    }
    let timer: number | undefined;
    await Promise.race([
      decoder.flush(),
      new Promise((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('MP3 probe timeout')), PROBE_TIMEOUT);
      }),
    ]).finally(() => clearTimeout(timer));
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  if (peak.at < 0) throw new Error('MP3 probe produced no signal');
  // The tone peaks ~385 samples into its frame without the synthesis delay, ~915 with it.
  const lag = peak.at - PROBE_FRAME * FRAME_SAMPLES;
  return lag > 385 + MP3_DECODER_DELAY / 2 ? MP3_DECODER_DELAY : 0;
}

let measured: Promise<number> | undefined;

/**
 * Samples of synthesis delay this browser's WebCodecs MP3 decoder leaves at the
 * head of its output. Measured once per page; assumes FFmpeg behavior if the
 * probe cannot run.
 */
export function mp3DecoderDelay(): Promise<number> {
  measured ??= measure().catch(() => MP3_DECODER_DELAY);
  return measured;
}
