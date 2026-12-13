/**
 * How this browser's WebCodecs FLAC decoder wants its `description`:
 * - `standard`: the registered form, the "fLaC" marker followed by the metadata blocks.
 * - `dfla`: AudioToolbox's magic cookie, a 'dfLa' box holding STREAMINFO alone. WebKit before
 *   https://bugs.webkit.org/show_bug.cgi?id=328807 (Safari 26.x and earlier) forwards the
 *   description to AudioToolbox unchanged, so the standard form fails every decode while
 *   `isConfigSupported()` still reports support.
 */
export type FlacDescriptionForm = 'standard' | 'dfla';

const STREAMINFO_SIZE = 34;
const PROBE_TIMEOUT = 2000;

/**
 * Convert a standard WebCodecs FLAC description into the 'dfLa' box AudioToolbox accepts.
 * Returns null when the description does not start with "fLaC" and a STREAMINFO block.
 */
export function flacDescriptionToDfla(description: Uint8Array): Uint8Array | null {
  if (
    description.byteLength < 8 + STREAMINFO_SIZE ||
    description[0] !== 0x66 ||
    description[1] !== 0x4c ||
    description[2] !== 0x61 ||
    description[3] !== 0x43 ||
    (description[4] & 0x7f) !== 0 ||
    ((description[5] << 16) | (description[6] << 8) | description[7]) !== STREAMINFO_SIZE
  ) {
    return null;
  }
  const boxSize = 4 + 4 + 4 + 4 + STREAMINFO_SIZE;
  const box = new Uint8Array(boxSize);
  box.set([0, 0, 0, boxSize, 0x64, 0x66, 0x4c, 0x61, 0, 0, 0, 0, 0x80, 0, 0, STREAMINFO_SIZE]);
  box.set(description.subarray(8, 8 + STREAMINFO_SIZE), 16);
  return box;
}

/** "fLaC" + a last-block STREAMINFO for 192 samples of 44.1 kHz 16-bit stereo. */
export function probeDescription(): Uint8Array {
  const description = new Uint8Array(8 + STREAMINFO_SIZE);
  description.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, STREAMINFO_SIZE]);
  description.set(
    [
      0x00,
      0xc0,
      0x00,
      0xc0, // min / max block size: 192
      0,
      0,
      0,
      0,
      0,
      0, // min / max frame size: unknown
      // 44100 Hz (20 bits), 2 channels (3 bits, minus one), 16 bits (5 bits, minus one),
      // then 192 total samples (36 bits).
      0x0a,
      0xc4,
      0x42,
      0xf0,
      0x00,
      0x00,
      0x00,
      0xc0,
    ],
    8,
  );
  return description;
}

/**
 * One fixed-blocksize FLAC frame: 192 samples of silence as two CONSTANT subframes.
 * Header: sync + fixed blocksize, block size 192 / 44.1 kHz, independent stereo / 16-bit,
 * frame number 0, CRC-8 0xed. Two CONSTANT subframes (header 0x00) with a 16-bit zero value,
 * then CRC-16 0x9bba. The unit tests verify both CRCs with the demuxer's implementation.
 */
export function probeFrame(): Uint8Array {
  return new Uint8Array([
    0xff, 0xf8, 0x19, 0x18, 0x00, 0xed, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9b, 0xba,
  ]);
}

async function decodesWith(description: Uint8Array): Promise<boolean> {
  let outputs = 0;
  let failed = false;
  const decoder = new AudioDecoder({
    output: (data) => {
      outputs += data.numberOfFrames > 0 ? 1 : 0;
      data.close();
    },
    error: () => {
      failed = true;
    },
  });
  try {
    decoder.configure({ codec: 'flac', sampleRate: 44100, numberOfChannels: 2, description });
    decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data: probeFrame() }));
    let timer: number | undefined;
    await Promise.race([
      decoder.flush(),
      new Promise((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('FLAC probe timeout')), PROBE_TIMEOUT);
      }),
    ]).finally(() => clearTimeout(timer));
  } catch {
    return false;
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  return !failed && outputs > 0;
}

async function detect(): Promise<FlacDescriptionForm | null> {
  if (typeof AudioDecoder !== 'function' || typeof EncodedAudioChunk !== 'function') return null;
  const description = probeDescription();
  if (await decodesWith(description)) return 'standard';
  const box = flacDescriptionToDfla(description);
  if (box && (await decodesWith(box))) return 'dfla';
  return null;
}

let detected: Promise<FlacDescriptionForm | null> | undefined;

/**
 * The FLAC description form this browser's WebCodecs decoder actually decodes with, or null
 * when FLAC cannot be decoded at all. Probed once per page by decoding one generated frame.
 */
export function flacDescriptionForm(): Promise<FlacDescriptionForm | null> {
  detected ??= detect().catch(() => null);
  return detected;
}
