export type ContainerKind = 'wav' | 'flac' | 'mp4' | 'mp3';

function isMp3Sync(bytes: Uint8Array, offset: number): boolean {
  if (offset + 4 > bytes.byteLength) return false;
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 3;
  return version !== 1 && layer === 1 && bitrateIdx !== 0 && bitrateIdx !== 15 && srIdx !== 3;
}

/**
 * Sniff container format from leading bytes (minimum 12 bytes recommended).
 * Returns null if more bytes are needed or 'unknown' if unsupported for streaming.
 */
export function detectContainer(
  bytes: Uint8Array,
  contentType = '',
  url = '',
): ContainerKind | 'unknown' | null {
  if (bytes.byteLength < 12) return null;

  // RIFF....WAVE
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'wav';
  }

  // fLaC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return 'flac';
  }

  // ISO BMFF / MP4 / M4A (`....ftyp`)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return 'mp4';
  }

  // ID3v2 header (MP3)
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'mp3';
  }

  // Raw MPEG Layer III sync
  if (isMp3Sync(bytes, 0)) {
    return 'mp3';
  }

  // Fallback hint for MP3 with leading zero padding before sync.
  const mime = contentType.toLowerCase();
  if (mime.includes('audio/mpeg') || mime.includes('audio/mp3') || /\.mp3(?:[?#]|$)/i.test(url)) {
    return 'mp3';
  }

  return 'unknown';
}
