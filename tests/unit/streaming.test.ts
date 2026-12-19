import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { detectContainer } from '../../src/core/streaming/sniff.ts';
import {
  ChunkDiskCache,
  INITIAL_RANGE_BYTES,
  RANGE_CHUNK_BYTES,
  canonicalChunkFor,
  isCanonicalChunk,
  isStrongEtag,
} from '../../src/core/streaming/chunk-disk-cache.ts';
import { downmixToStereo } from '../../src/core/streaming/downmix.ts';
import { FlacDemuxer, flacCrc8, flacCrc16 } from '../../src/core/streaming/flac-demuxer.ts';
import {
  flacDescriptionToDfla,
  probeDescription,
  probeFrame,
} from '../../src/core/streaming/flac-description.ts';
import { Mp3Demuxer } from '../../src/core/streaming/mp3-demuxer.ts';
import { Mp4Demuxer } from '../../src/core/streaming/mp4-demuxer.ts';
import { StreamingResampler } from '../../src/core/streaming/resampler.ts';
import { defaultSongCacheBudget, SongCache } from '../../src/core/streaming/song-cache.ts';
import { decodePcmPacket, WavDemuxer } from '../../src/core/streaming/wav-demuxer.ts';
import { STREAM_WORKLET_CODE } from '../../src/core/streaming/worklet-code.ts';

function buildWav(samples: number[], sampleRate = 44100, extraChunk = false): Uint8Array {
  const junk = extraChunk ? 12 : 0; // 'JUNK' + size(4) + 4 bytes
  const dataSize = samples.length * 2;
  const buf = new Uint8Array(44 + junk + dataSize);
  const view = new DataView(buf.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, buf.byteLength - 8, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  let off = 36;
  if (extraChunk) {
    writeStr(off, 'JUNK');
    view.setUint32(off + 4, 4, true);
    off += 12;
  }
  writeStr(off, 'data');
  view.setUint32(off + 4, dataSize, true);
  off += 8;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(off + i * 2, samples[i], true);
  }
  return buf;
}

function buildMp3Frame(payloadTag?: {
  frames: number;
  bytes: number;
  delay: number;
  padding: number;
}): Uint8Array {
  // MPEG-1 Layer III, 128 kbps (idx 9), 44100 Hz (idx 0), padding=0, mono (mode 3)
  // Frame length = floor(144000 * 128 / 44100) = 417 bytes
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb; // MPEG1 Layer III, no CRC
  frame[2] = 0x90; // 128 kbps, 44100 Hz, padding 0
  frame[3] = 0xc0; // mono
  if (payloadTag) {
    const off = 4 + 17; // mono MPEG-1 side info = 17
    frame.set([0x58, 0x69, 0x6e, 0x67], off); // 'Xing'
    const view = new DataView(frame.buffer);
    view.setUint32(off + 4, 0x07, false); // frames + bytes + toc
    view.setUint32(off + 8, payloadTag.frames, false);
    view.setUint32(off + 12, payloadTag.bytes, false);
    for (let i = 0; i < 100; i++) frame[off + 16 + i] = Math.min(255, Math.round((i / 100) * 256));
    const lameOff = off + 116;
    frame.set([0x4c, 0x41, 0x4d, 0x45, 0x33, 0x2e, 0x31, 0x30, 0x30], lameOff); // LAME3.100
    frame[lameOff + 21] = (payloadTag.delay >> 4) & 0xff;
    frame[lameOff + 22] = ((payloadTag.delay & 0x0f) << 4) | ((payloadTag.padding >> 8) & 0x0f);
    frame[lameOff + 23] = payloadTag.padding & 0xff;
  }
  return frame;
}

/** Build a minimal spec-valid native FLAC stream with CONSTANT 16-bit mono frames. */
function buildMinimalFlac(frameValues: number[], blockSize = 192, sampleRate = 44100): Uint8Array {
  const totalSamples = frameValues.length * blockSize;
  const header = new Uint8Array(4 + 4 + 34);
  header.set([0x66, 0x4c, 0x61, 0x43], 0); // 'fLaC'
  header[4] = 0x80; // isLast=1, type=0 (STREAMINFO)
  header[5] = 0;
  header[6] = 0;
  header[7] = 34;
  const hv = new DataView(header.buffer, 8, 34);
  hv.setUint16(0, blockSize, false);
  hv.setUint16(2, blockSize, false);
  // 44100 (0xAC44), 1 channel (0), 16 bits (15), totalSamples
  header[8 + 10] = (sampleRate >> 12) & 0xff;
  header[8 + 11] = (sampleRate >> 4) & 0xff;
  header[8 + 12] = ((sampleRate & 0x0f) << 4) | (0 << 1) | ((15 >> 4) & 1);
  header[8 + 13] = ((15 & 0x0f) << 4) | Math.floor(totalSamples / 0x100000000);
  hv.setUint32(14, totalSamples >>> 0, false);

  const frames: Uint8Array[] = [];
  for (let idx = 0; idx < frameValues.length; idx++) {
    // Fixed blocksize 192 (bsCode=1), sampleRate 44100 (srCode=9), 1ch (0), 16-bit (4)
    const raw: number[] = [
      0xff,
      0xf8,
      (1 << 4) | 9,
      (0 << 4) | (4 << 1),
      idx, // UTF-8 frame number (< 128)
    ];
    const hBuf = Uint8Array.from(raw);
    raw.push(flacCrc8(hBuf, 0, hBuf.length));
    // Subframe: 0-bit pad, type=0 (CONSTANT, 6 bits), wasted=0 (1 bit) -> byte 0x00, then 16-bit signed value
    const val = frameValues[idx] & 0xffff;
    raw.push(0x00, (val >> 8) & 0xff, val & 0xff);
    const body = Uint8Array.from(raw);
    const crc16 = flacCrc16(body, 0, body.length);
    const full = new Uint8Array(body.length + 2);
    full.set(body, 0);
    full[body.length] = (crc16 >> 8) & 0xff;
    full[body.length + 1] = crc16 & 0xff;
    frames.push(full);
  }

  const totalLen = header.length + frames.reduce((s, f) => s + f.length, 0);
  const out = new Uint8Array(totalLen);
  out.set(header, 0);
  let pos = header.length;
  for (const f of frames) {
    out.set(f, pos);
    pos += f.length;
  }
  return out;
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const payloadLen = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function u32(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function text(value: string): Uint8Array {
  return Uint8Array.from(value, (c) => c.charCodeAt(0));
}

/** iTunes gapless metadata: moov/udta/meta(FullBox)/ilst/----{mean,name,data}. */
function iTunSMPB(priming: number, padding: number, valid: number): Uint8Array {
  const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, '0');
  const value = ` 00000000 ${hex(priming, 8)} ${hex(padding, 8)} ${hex(valid, 16)} 00000000`;
  const freeform = box(
    '----',
    box('mean', u32(0), text('com.apple.iTunes')),
    box('name', u32(0), text('iTunSMPB')),
    box('data', u32(1), u32(0), text(value)),
  );
  return box('udta', box('meta', u32(0), box('hdlr', new Uint8Array(25)), box('ilst', freeform)));
}

function buildMinimalMp4(
  samples: Uint8Array[],
  moovAtEnd = false,
  gapless: 'elst' | 'iTunSMPB' = 'elst',
): Uint8Array {
  const ftyp = box('ftyp', new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]));
  const mdatPayload = new Uint8Array(samples.reduce((s, x) => s + x.byteLength, 0));
  let mp = 0;
  for (const s of samples) {
    mdatPayload.set(s, mp);
    mp += s.byteLength;
  }
  const mdat = box('mdat', mdatPayload);

  const makeMoov = (firstSampleOffset: number) => {
    const mvhd = box('mvhd', new Uint8Array(12), u32(1000), u32(1000));
    const mdhd = box('mdhd', new Uint8Array(12), u32(44100), u32(samples.length * 1024));
    const hdlr = box(
      'hdlr',
      new Uint8Array(8),
      new Uint8Array([0x73, 0x6f, 0x75, 0x6e]), // 'soun'
      new Uint8Array(12),
    );
    // Minimal esds with objectType=0x40 (AAC) and 2-byte ASC (AAC-LC, 44100 Hz idx=4, stereo ch=2)
    const asc = new Uint8Array([0x12, 0x10]);
    const esds = box(
      'esds',
      new Uint8Array([
        0,
        0,
        0,
        0,
        0x03,
        23,
        0,
        0,
        0,
        0x04,
        15,
        0x40,
        0x15,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0x05,
        2,
        asc[0],
        asc[1],
      ]),
    );
    const mp4aHead = new Uint8Array(28);
    const mp4aView = new DataView(mp4aHead.buffer);
    mp4aView.setUint16(16, 2, false); // channels
    mp4aView.setUint16(24, 44100, false); // sampleRate
    const mp4a = box('mp4a', mp4aHead, esds);
    const stsd = box('stsd', u32(0), u32(1), mp4a);
    const stts = box('stts', u32(0), u32(1), u32(samples.length), u32(1024));
    const stsc = box('stsc', u32(0), u32(1), u32(1), u32(samples.length), u32(1));
    const stszEntries = new Uint8Array(samples.length * 4);
    const szv = new DataView(stszEntries.buffer);
    for (const [i, s] of samples.entries()) szv.setUint32(i * 4, s.byteLength, false);
    const stsz = box('stsz', u32(0), u32(0), u32(samples.length), stszEntries);
    const stco = box('stco', u32(0), u32(1), u32(firstSampleOffset));
    const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
    const minf = box('minf', stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    // elst: skip 2112 priming samples, valid duration = 50ms
    const elst = box('elst', u32(0), u32(1), u32(50), u32(2112), u32(0x00010000));
    const edts = box('edts', elst);
    if (gapless === 'iTunSMPB') {
      // iTunes-style files carry no edit list, only the freeform metadata atom.
      return box('moov', mvhd, box('trak', mdia), iTunSMPB(2112, 60, 900));
    }
    const trak = box('trak', edts, mdia);
    return box('moov', mvhd, trak);
  };

  if (moovAtEnd) {
    const moov = makeMoov(ftyp.byteLength + 8);
    const out = new Uint8Array(ftyp.byteLength + mdat.byteLength + moov.byteLength);
    out.set(ftyp, 0);
    out.set(mdat, ftyp.byteLength);
    out.set(moov, ftyp.byteLength + mdat.byteLength);
    return out;
  }

  const probeMoov = makeMoov(0);
  const moov = makeMoov(ftyp.byteLength + probeMoov.byteLength + 8);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength + mdat.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  out.set(mdat, ftyp.byteLength + moov.byteLength);
  return out;
}

test('WavDemuxer streams arbitrary byte splits with extra RIFF chunks and exact seek', () => {
  const pcmIn = [0, 16384, -16384, 32767, -32768, 1024, -1024, 512];
  const wav = buildWav(pcmIn, 44100, true);
  assert.equal(detectContainer(wav), 'wav');

  const demuxer = new WavDemuxer(wav.byteLength);
  const decoded: number[] = [];
  // Feed 7 bytes at a time to exercise mid-header and mid-sample boundaries.
  for (let i = 0; i < wav.byteLength; i += 7) {
    for (const pkt of demuxer.push(wav.subarray(i, Math.min(wav.byteLength, i + 7)))) {
      assert.ok(demuxer.format);
      const ch = decodePcmPacket(pkt.data, demuxer.format);
      for (const v of ch[0]) decoded.push(Math.round(v * 32768));
    }
  }
  assert.ok(demuxer.format);
  assert.equal(demuxer.format.sampleRate, 44100);
  assert.equal(demuxer.format.totalFrames, pcmIn.length);
  assert.deepEqual(decoded, pcmIn);

  const plan = demuxer.seekPlan(4 / 44100);
  assert.ok(plan);
  assert.equal(plan.targetSample, 4);
  assert.equal(plan.byteOffset, demuxer.format.dataOffset + 8);
});

test('Mp3Demuxer skips ID3v2, extracts Xing/LAME gapless metadata and strips ID3v1', () => {
  const id3v2 = new Uint8Array(15);
  id3v2.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 5], 0); // 10 + 5 = 15 bytes
  const xingFrame = buildMp3Frame({ frames: 10, bytes: 417 * 10, delay: 576, padding: 1100 });
  const audioFrame1 = buildMp3Frame();
  const audioFrame2 = buildMp3Frame();
  const id3v1 = new Uint8Array(128);
  id3v1.set([0x54, 0x41, 0x47], 0); // 'TAG'

  const stream = new Uint8Array(
    id3v2.length + xingFrame.length + audioFrame1.length + audioFrame2.length + id3v1.length,
  );
  let off = 0;
  for (const part of [id3v2, xingFrame, audioFrame1, audioFrame2, id3v1]) {
    stream.set(part, off);
    off += part.length;
  }

  assert.equal(detectContainer(stream), 'mp3');
  const demuxer = new Mp3Demuxer(stream.byteLength);
  const packets = [...demuxer.push(stream), ...demuxer.flush()];
  assert.equal(demuxer.format?.codec, 'mp3');
  assert.equal(demuxer.format?.sampleRate, 44100);
  assert.equal(demuxer.format?.trimStart, 576);
  assert.equal(demuxer.format?.trimEnd, 1100);
  assert.equal(demuxer.format?.totalFrames, 10 * 1152 - 576 - 1100);
  // Xing metadata frame and ID3v1 tail must not be emitted as audio frames.
  assert.equal(packets.length, 2);
  assert.equal(packets[0].data.byteLength, 417);

  // Seeking to 0 starts at frame 0 and preserves LAME encoderDelay trimming.
  const atStart = demuxer.seekPlan(0);
  assert.deepEqual(atStart, {
    byteOffset: demuxer.format?.dataOffset,
    targetSample: 0,
    streamSample: -576,
  });

  // Seeking into the track steps back 2 frames to warm up the MP3 bit reservoir.
  const mid = demuxer.seekPlan(0.1);
  assert.ok(mid);
  assert.equal(mid.targetSample, 4410);
  assert.equal(mid.streamSample, 4410 - 2 * 1152);
});

/**
 * Build a 128 kbps mono CBR MP3 with LAME's padding schedule (417/418-byte frames), an
 * `Info` header, and each audio frame's index stamped into its payload. Every frame also
 * carries a decoy sync word (a 112 kbps header) that a mid-frame seek landing must reject.
 */
function buildCbrMp3(frameCount: number, delay: number, padding: number): Uint8Array {
  const frac = (144000 * 128) % 44100;
  let slotLag = frac;
  const frames: Uint8Array[] = [];
  for (let i = 0; i <= frameCount; i++) {
    slotLag -= frac;
    const pad = slotLag < 0 ? 1 : 0;
    if (pad) slotLag += 44100;
    const frame = new Uint8Array(417 + pad);
    frame.set([0xff, 0xfb, 0x90 | (pad << 1), 0xc0], 0);
    if (i === 0) {
      const off = 4 + 17;
      frame.set([0x49, 0x6e, 0x66, 0x6f], off); // 'Info'
      const view = new DataView(frame.buffer);
      view.setUint32(off + 4, 0x07, false);
      view.setUint32(off + 8, frameCount, false);
      // Leave bytes at 0 and give a misleading TOC: CBR seeking must not rely on either.
      for (let t = 0; t < 100; t++) frame[off + 16 + t] = Math.min(255, t * 2);
      const lameOff = off + 116;
      frame.set([0x4c, 0x61, 0x76, 0x66], lameOff); // 'Lavf'
      frame[lameOff + 21] = (delay >> 4) & 0xff;
      frame[lameOff + 22] = ((delay & 0x0f) << 4) | ((padding >> 8) & 0x0f);
      frame[lameOff + 23] = padding & 0xff;
    } else {
      new DataView(frame.buffer).setUint16(40, i - 1, false);
      frame.set([0xff, 0xfb, 0x80, 0xc0], 300);
    }
    frames.push(frame);
  }
  const out = new Uint8Array(frames.reduce((sum, f) => sum + f.byteLength, 0));
  let off = 0;
  for (const f of frames) {
    out.set(f, off);
    off += f.byteLength;
  }
  return out;
}

test('Mp3Demuxer seeks CBR streams to the exact planned frame', () => {
  const frameCount = 2000; // ~52 s
  const stream = buildCbrMp3(frameCount, 576, 0);
  const demuxer = new Mp3Demuxer(stream.byteLength);
  demuxer.push(stream);
  demuxer.flush();
  const fmt = demuxer.format;
  assert.ok(fmt);
  assert.equal(fmt.totalFrames, frameCount * 1152 - 576);

  for (const seconds of [0.05, 1, 7.3, 26, 51.5, fmt.duration ?? 0]) {
    const plan = demuxer.seekPlan(seconds, stream.byteLength);
    assert.ok(plan, `plan for ${seconds}s`);
    const frameIndex = (plan.streamSample + 576) / 1152;
    assert.ok(Number.isInteger(frameIndex), `frame-aligned plan for ${seconds}s`);
    const warmup = plan.targetSample - plan.streamSample;
    assert.ok(warmup >= 0 && warmup < 3 * 1152, `warmup ${warmup} for ${seconds}s`);

    demuxer.resetForSeek(plan);
    // Arbitrary chunking, as the network delivers it.
    const tail = stream.subarray(plan.byteOffset);
    const packets = [];
    for (let i = 0; i < tail.byteLength; i += 997) {
      packets.push(...demuxer.push(tail.subarray(i, i + 997)));
    }
    packets.push(...demuxer.flush());
    assert.ok(packets.length > 0, `packets after ${seconds}s`);
    const first = packets[0];
    const stamped = new DataView(first.data.buffer, first.data.byteOffset).getUint16(40, false);
    assert.equal(stamped, frameIndex, `landed on the planned frame for ${seconds}s`);
    assert.equal(first.sampleOffset, frameIndex * 1152);
    assert.equal(packets.length, frameCount - frameIndex);
  }
});

test('FlacDemuxer captures STREAMINFO description and splits CRC-verified frames progressively', () => {
  const flac = buildMinimalFlac([100, -200, 300], 192, 44100);
  assert.equal(detectContainer(flac), 'flac');

  const demuxer = new FlacDemuxer(flac.byteLength);
  const packets = [];
  for (let i = 0; i < flac.byteLength; i += 11) {
    packets.push(...demuxer.push(flac.subarray(i, Math.min(flac.byteLength, i + 11))));
  }
  packets.push(...demuxer.flush());

  assert.equal(demuxer.format?.codec, 'flac');
  assert.equal(demuxer.format?.sampleRate, 44100);
  assert.equal(demuxer.format?.channels, 1);
  assert.equal(demuxer.format?.totalFrames, 192 * 3);
  assert.equal(demuxer.format?.description?.byteLength, 42);
  assert.equal(packets.length, 3);
  assert.deepEqual(
    packets.map((p) => p.sampleOffset),
    [0, 192, 384],
  );
});

test('Mp4Demuxer streams fast-start and tail-moov M4A files with edit-list gapless trim', () => {
  const samples = [
    Uint8Array.from([1, 2, 3, 4]),
    Uint8Array.from([5, 6, 7, 8, 9]),
    Uint8Array.from([10, 11, 12]),
  ];
  const fastStart = buildMinimalMp4(samples, false);
  assert.equal(detectContainer(fastStart), 'mp4');

  const demuxer = new Mp4Demuxer();
  const packets = [];
  for (let i = 0; i < fastStart.byteLength; i += 13) {
    packets.push(...demuxer.push(fastStart.subarray(i, Math.min(fastStart.byteLength, i + 13))));
  }
  packets.push(...demuxer.flush());
  assert.equal(demuxer.format?.webCodecsCodec, 'mp4a.40.2');
  assert.equal(demuxer.format?.trimStart, 2112);
  assert.equal(packets.length, 3);
  assert.deepEqual(Array.from(packets[1].data), [5, 6, 7, 8, 9]);

  // Tail-moov detection & Range supply:
  const tailFile = buildMinimalMp4(samples, true);
  const tailDemuxer = new Mp4Demuxer();
  tailDemuxer.push(tailFile.subarray(0, 40));
  assert.ok(tailDemuxer.pendingMoovOffset !== undefined && tailDemuxer.pendingMoovOffset > 0);
  const supplied = tailDemuxer.supplyMoov(tailFile.subarray(tailDemuxer.pendingMoovOffset));
  assert.equal(supplied.length, 3);
  assert.deepEqual(Array.from(supplied[2].data), [10, 11, 12]);
});

test('Mp4Demuxer reads iTunSMPB gapless metadata and seeks with priming in sample units', () => {
  const samples = [Uint8Array.from([1, 2]), Uint8Array.from([3, 4]), Uint8Array.from([5, 6])];
  const demuxer = new Mp4Demuxer();
  demuxer.push(buildMinimalMp4(samples, false, 'iTunSMPB'));
  const format = demuxer.format;
  assert.equal(format?.trimStart, 2112);
  assert.equal(format?.trimEnd, 3 * 1024 - 2112 - 900);
  assert.equal(format?.totalFrames, 900);

  // Seeking to 0 lands inside the priming: decode from packet 1 (sample time 1024)
  // and drop the rest of the priming, so output starts on the first real sample.
  const fromStart = demuxer.seekPlan(0);
  assert.ok(fromStart);
  assert.equal(fromStart.streamSample, 1024 - 2112);
  assert.equal(1024 + (fromStart.targetSample - fromStart.streamSample), 2112);

  // 441 frames in: start one AAC packet early (sample time 1024) and trim up to 2112 + 441.
  const inside = demuxer.seekPlan(441 / 44100);
  assert.ok(inside);
  assert.equal(inside.targetSample, 441);
  assert.equal(inside.streamSample, 1024 - 2112);
  assert.equal(1024 + (inside.targetSample - inside.streamSample), 2112 + 441);
});

test('StreamingResampler is bit-exact on matching rates and continuous across chunks when resampling', () => {
  const exact = new StreamingResampler(44100, 44100, 1);
  const input = [Float32Array.from([0.1, -0.2, 0.3, -0.4])];
  assert.strictEqual(exact.process(input), input);

  // Resample a 440 Hz sine wave from 44100 Hz to 48000 Hz in small chunks.
  const srcRate = 44100;
  const dstRate = 48000;
  const srcLen = 4410; // 0.1s
  const sine = new Float32Array(srcLen);
  for (let i = 0; i < srcLen; i++) sine[i] = Math.sin((2 * Math.PI * 440 * i) / srcRate);

  const resampler = new StreamingResampler(srcRate, dstRate, 1);
  const chunks: Float32Array[] = [];
  for (let i = 0; i < srcLen; i += 257) {
    const out = resampler.process([sine.subarray(i, Math.min(srcLen, i + 257))]);
    if (out[0].length > 0) chunks.push(out[0]);
  }
  const tail = resampler.flush();
  if (tail && tail[0].length > 0) chunks.push(tail[0]);

  const totalOut = chunks.reduce((s, c) => s + c.length, 0);
  assert.ok(Math.abs(totalOut - 4800) <= 3, `Expected ~4800 output frames, got ${totalOut}`);

  // Check continuity against ideal sine at the middle of the output.
  const merged = new Float32Array(totalOut);
  let p = 0;
  for (const c of chunks) {
    merged.set(c, p);
    p += c.length;
  }
  for (let i = 10; i < totalOut - 10; i++) {
    const expected = Math.sin((2 * Math.PI * 440 * i) / dstRate);
    assert.ok(
      Math.abs(merged[i] - expected) < 0.005,
      `Sample ${i} drifted: ${merged[i]} vs ${expected}`,
    );
  }
});

test('WavDemuxer honors explicit zero-length data chunk without decoding trailing JUNK', () => {
  const wav = new Uint8Array(56);
  const view = new DataView(wav.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) wav[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 48, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 44100, true);
  view.setUint32(28, 88200, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, 0, true);
  writeStr(44, 'JUNK');
  view.setUint32(48, 4, true);

  const demuxer = new WavDemuxer(wav.byteLength);
  const packets = [...demuxer.push(wav), ...demuxer.flush()];
  assert.equal(packets.length, 0);
  assert.equal(demuxer.format?.totalFrames, 0);
});

test('FlacDemuxer preserves split frame headers and emits a minimal 42-byte STREAMINFO description', () => {
  const raw = buildMinimalFlac([1000, 2000], 192, 44100);
  // Insert a 128-byte PICTURE metadata block (type 6) after STREAMINFO.
  const streamInfo = raw.slice(0, 42);
  streamInfo[4] = 0x00; // clear isLast on STREAMINFO
  const pictureBlock = new Uint8Array(4 + 128);
  pictureBlock[0] = 0x86; // isLast=1, type=6 (PICTURE)
  pictureBlock[3] = 128;
  const audioFrames = raw.slice(42);

  const flac = new Uint8Array(
    streamInfo.byteLength + pictureBlock.byteLength + audioFrames.byteLength,
  );
  flac.set(streamInfo, 0);
  flac.set(pictureBlock, streamInfo.byteLength);
  flac.set(audioFrames, streamInfo.byteLength + pictureBlock.byteLength);

  const headerLen = streamInfo.byteLength + pictureBlock.byteLength;
  const demuxer = new FlacDemuxer(flac.byteLength);
  // Split right inside the first audio frame's header.
  const packets = [
    ...demuxer.push(flac.subarray(0, headerLen + 3)),
    ...demuxer.push(flac.subarray(headerLen + 3, headerLen + 5)),
    ...demuxer.push(flac.subarray(headerLen + 5)),
    ...demuxer.flush(),
  ];
  assert.deepEqual(
    packets.map((p) => p.sampleOffset),
    [0, 192],
  );
  assert.equal(demuxer.format?.description?.byteLength, 42);
  assert.equal(demuxer.format?.description?.[4], 0x80);
});

test('Mp3Demuxer handles single-frame MP3 with ID3v1 and drops CBR assumption on untagged VBR', () => {
  const frame = buildMp3Frame();
  const id3v1 = new Uint8Array(128);
  id3v1.set([0x54, 0x41, 0x47], 0); // 'TAG'
  const single = new Uint8Array(frame.byteLength + id3v1.byteLength);
  single.set(frame, 0);
  single.set(id3v1, frame.byteLength);

  const d1 = new Mp3Demuxer(single.byteLength);
  const p1 = [...d1.push(single), ...d1.flush()];
  assert.equal(p1.length, 1);
  assert.equal(d1.format?.codec, 'mp3');
  const plan0 = d1.seekPlan(0, single.byteLength);
  assert.ok(plan0);
  d1.resetForSeek(plan0);
  assert.equal(d1.push(single.subarray(plan0.byteOffset)).length, 1);

  // Untagged VBR: frame 0 is 128 kbps (417 B), frame 1+ are 192 kbps (626 B).
  const frame192 = new Uint8Array(626);
  frame192.set([0xff, 0xfb, 0xb0, 0xc0]); // 192 kbps, 44100 Hz, mono
  const vbr = new Uint8Array(frame.byteLength + frame192.byteLength * 3);
  vbr.set(frame, 0);
  for (let i = 0; i < 3; i++) vbr.set(frame192, frame.byteLength + i * frame192.byteLength);

  const d2 = new Mp3Demuxer(vbr.byteLength);
  const p2 = [...d2.push(vbr), ...d2.flush()];
  assert.equal(p2.length, 4);
  // Observed byteRate should reflect the higher bitrate frames instead of staying at 16000 B/s.
  const initialRate = d2.format?.byteRate ?? 0;
  assert.ok(initialRate > 18000);
  const initialPlan = d2.seekPlan(0.06, vbr.byteLength);
  assert.ok(initialPlan);
  // Repeated non-zero seeks must not double-count re-read frames or drift the byteRate estimate.
  for (let pass = 0; pass < 3; pass++) {
    const plan = d2.seekPlan(0.06, vbr.byteLength);
    assert.ok(plan);
    d2.resetForSeek(plan);
    d2.push(vbr.subarray(plan.byteOffset));
    d2.flush();
    assert.equal(d2.format?.byteRate, initialRate);
    assert.equal(d2.seekPlan(0.06, vbr.byteLength)?.byteOffset, initialPlan.byteOffset);
  }
});

test('Mp4Demuxer rejects malformed sample tables and discards bytes after the last sample', () => {
  const samples = [Uint8Array.from([1, 2]), Uint8Array.from([3, 4])];
  const valid = buildMinimalMp4(samples, false);
  // Corrupt stsz sample_count to an out-of-bounds value.
  const malformed = valid.slice();
  const stszIdx = malformed.findIndex(
    (_, i) =>
      malformed[i] === 0x73 &&
      malformed[i + 1] === 0x74 &&
      malformed[i + 2] === 0x73 &&
      malformed[i + 3] === 0x7a,
  );
  assert.ok(stszIdx >= 0);
  new DataView(malformed.buffer).setUint32(stszIdx + 12, 999999, false);
  const badDemuxer = new Mp4Demuxer();
  assert.throws(() => badDemuxer.push(malformed));

  // Trailing bytes after the last sample should not stay buffered.
  const withTrailer = new Uint8Array(valid.byteLength + 4096);
  withTrailer.set(valid, 0);
  const okDemuxer = new Mp4Demuxer();
  const packets = okDemuxer.push(withTrailer);
  assert.equal(packets.length, 2);
  assert.equal(okDemuxer.flush().length, 0);
});

test('StreamingResampler output length is chunk-independent and flush is one-shot', () => {
  const srcLen = 147;
  const input = Float32Array.from({ length: srcLen }, (_, i) => Math.sin(i * 0.1));

  const bulk = new StreamingResampler(44100, 48000, 1);
  const bulkOut = bulk.process([input])[0];
  const bulkTail = bulk.flush()?.[0] ?? new Float32Array(0);
  assert.equal(bulk.flush(), null);
  const bulkTotal = bulkOut.length + bulkTail.length;

  const single = new StreamingResampler(44100, 48000, 1);
  let singleTotal = 0;
  for (let i = 0; i < srcLen; i++) {
    singleTotal += single.process([input.subarray(i, i + 1)])[0].length;
  }
  singleTotal += single.flush()?.[0]?.length ?? 0;
  assert.equal(single.flush(), null);
  assert.equal(singleTotal, bulkTotal);
});

test('AudioWorklet attributes recovery to the stalled track even when it ends in the same quantum', () => {
  type WorkletProc = {
    onMessage(msg: Record<string, unknown>): void;
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  };
  let Ctor!: new () => WorkletProc;
  const messages: Record<string, unknown>[] = [];
  vm.runInNewContext(STREAM_WORKLET_CODE, {
    sampleRate: 48000,
    currentTime: 1,
    AudioWorkletProcessor: class {
      port = { postMessage: (m: Record<string, unknown>) => messages.push(m) };
    },
    registerProcessor: (_name: string, def: new () => WorkletProc) => {
      Ctor = def;
    },
  });
  const proc = new Ctor();
  const out = [[new Float32Array(128), new Float32Array(128)]];
  proc.onMessage({ type: 'reset', minTrackId: 1, bufferFrames: 64 });
  proc.onMessage({ type: 'play' });
  // First quantum is empty -> underrun on track 1.
  proc.process([], out);
  assert.equal(messages.at(-1)?.type, 'underrun');
  assert.equal(messages.at(-1)?.trackId, 1);

  // Track 1 gets a short tail and ends, while track 2 is queued right behind it.
  proc.onMessage({
    type: 'push',
    trackId: 1,
    channels: [new Float32Array(64).fill(0.5), new Float32Array(64).fill(0.5)],
    frames: 64,
  });
  proc.onMessage({ type: 'endTrack', trackId: 1 });
  proc.onMessage({
    type: 'push',
    trackId: 2,
    channels: [new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.25)],
    frames: 128,
  });
  messages.length = 0;
  proc.process([], out);

  const resumed = messages.find((m) => m.type === 'resumed');
  const ended = messages.find((m) => m.type === 'trackEnded');
  assert.equal(resumed?.trackId, 1);
  assert.equal(ended?.trackId, 1);
  assert.equal(ended?.nextTrackId, 2);
});

test('StreamingResampler FIR rejects ultrasonic aliasing on 96kHz->48kHz and stays flat in passband', () => {
  // 1) Passband flatness at 15 kHz during 44.1 kHz -> 48 kHz upsampling.
  const srcRateUp = 44100;
  const dstRateUp = 48000;
  const upInput = new Float32Array(4410);
  for (let i = 0; i < upInput.length; i++) {
    upInput[i] = Math.sin((2 * Math.PI * 15000 * i) / srcRateUp);
  }
  const up = new StreamingResampler(srcRateUp, dstRateUp, 1);
  const upOut = up.process([upInput])[0];
  let upPeak = 0;
  for (let i = 100; i < upOut.length - 100; i++) upPeak = Math.max(upPeak, Math.abs(upOut[i]));
  assert.ok(upPeak > 0.99 && upPeak < 1.01, `15 kHz passband peak=${upPeak}`);

  // 2) Anti-aliasing stopband rejection: 30 kHz sine at 96 kHz downsampled to 48 kHz (Nyquist 24 kHz).
  const srcRateDown = 96000;
  const dstRateDown = 48000;
  const downInput = new Float32Array(9600);
  for (let i = 0; i < downInput.length; i++) {
    downInput[i] = Math.sin((2 * Math.PI * 30000 * i) / srcRateDown);
  }
  const down = new StreamingResampler(srcRateDown, dstRateDown, 1);
  const downOut = down.process([downInput])[0];
  let aliasPeak = 0;
  for (let i = 100; i < downOut.length - 100; i++) {
    aliasPeak = Math.max(aliasPeak, Math.abs(downOut[i]));
  }
  const attenuationDb = -20 * Math.log10(Math.max(aliasPeak, 1e-12));
  assert.ok(
    attenuationDb > 65,
    `expected >65 dB stopband attenuation, got ${attenuationDb.toFixed(1)} dB`,
  );

  // 3) High-ratio 384 kHz -> 48 kHz (8x) downsampling rejects 35 kHz aliasing (>60 dB).
  const hiIn = new Float32Array(19200);
  for (let i = 0; i < hiIn.length; i++) hiIn[i] = Math.sin((2 * Math.PI * 35000 * i) / 384000);
  const hiDown = new StreamingResampler(384000, 48000, 1);
  const hiOut = hiDown.process([hiIn])[0];
  let hiAlias = 0;
  for (let i = 100; i < hiOut.length - 100; i++) hiAlias = Math.max(hiAlias, Math.abs(hiOut[i]));
  const hiAttenDb = -20 * Math.log10(Math.max(hiAlias, 1e-12));
  assert.ok(
    hiAttenDb > 60,
    `expected >60 dB 384->48 stopband rejection, got ${hiAttenDb.toFixed(1)} dB`,
  );

  // 4) Extreme decimation (384 -> 8 kHz, 65 frames): process() + flush() never exceeds rounded frame count (1).
  const ext = new StreamingResampler(384000, 8000, 1);
  const extP = ext.process([new Float32Array(65).fill(0.5)])[0].length;
  const extF = ext.flush()?.[0]?.length ?? 0;
  assert.equal(extP + extF, Math.round((65 * 8000) / 384000));

  // 5) Extreme decimation (3,072,000 -> 8,000 Hz) split 191 + 1 must retain full left tap wing (no NaN).
  const ultra = new StreamingResampler(3072000, 8000, 1);
  const p1 = ultra.process([new Float32Array(191).fill(0.5)])[0];
  const p2 = ultra.process([new Float32Array(1).fill(0.5)])[0];
  assert.equal(p1.length, 0);
  assert.equal(p2.length, 1);
  assert.ok(Number.isFinite(p2[0]) && Math.abs(p2[0] - 0.5) < 1e-4, `got ${p2[0]}`);
});

test('SongCache stores sparse intervals, evicts unpinned LRU regions, protects overlapping puts, and prunes empty sources', () => {
  const cache = new SongCache(100);
  const a = Uint8Array.from({ length: 40 }, (_, i) => i);
  const b = Uint8Array.from({ length: 40 }, (_, i) => i + 100);
  cache.updateMeta('u1', { contentLength: 100, etag: '"v1"' });
  assert.equal(cache.put('u1', 0, a), true);
  assert.equal(cache.put('u1', 60, b), true);
  assert.equal(cache.bytes, 80);
  assert.equal(cache.contiguousEnd('u1', 0), 40);
  assert.equal(cache.contiguousEnd('u1', 60), 100);
  assert.equal(cache.readSlice('u1', 50), null);

  // Pin region around offset 0 so LRU eviction drops offset 60 first instead of offset 0.
  const pin = cache.pin('u1', 0, 40);
  const c = new Uint8Array(40).fill(7);
  assert.equal(cache.put('u2', 0, c), true);
  assert.ok(cache.readSlice('u1', 0) !== null);
  assert.equal(cache.readSlice('u1', 60), null);
  cache.unpin(pin);

  // Overlapping fill bridges gaps without duplicating bytes.
  const bridge = new Uint8Array(60).fill(9);
  assert.equal(cache.put('u1', 20, bridge), true);
  assert.equal(cache.contiguousEnd('u1', 0), 80);
  assert.equal(cache.readSlice('u1', 10)?.[0], 10);

  // ETag change bumps version and invalidates stale intervals; outdated callers see stale=true.
  const verBefore = cache.getVersion('u1');
  const res = cache.updateMeta('u1', { etag: '"v2"' }, verBefore);
  assert.equal(res.changed, true);
  assert.equal(res.stale, false);
  assert.ok(res.version > verBefore);
  assert.equal(cache.readSlice('u1', 0), null);
  const staleRes = cache.updateMeta('u1', { etag: '"v1"' }, verBefore);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.changed, false);

  // Overlapping put under tight budget must not evict its own reused interval and report true,
  // nor partially evict another key when the write cannot fit.
  const tight = new SongCache(8);
  assert.equal(tight.put('k1', 0, new Uint8Array(4).fill(1)), true);
  assert.equal(tight.put('k2', 0, new Uint8Array(4).fill(2)), true);
  assert.equal(tight.put('k1', 2, new Uint8Array(8).fill(3)), false);
  assert.ok(tight.readSlice('k2', 0) !== null, 'failed put must not evict sibling key');

  // Evicting the only prior part of the same key during put() must not prune the active source.
  const tiny = new SongCache(4);
  assert.equal(tiny.put('same', 0, new Uint8Array(4).fill(1)), true);
  assert.equal(tiny.put('same', 4, new Uint8Array(4).fill(2)), true);
  assert.equal(tiny.bytes, 4);
  assert.equal(tiny.sourceCount, 1);
  assert.equal(tiny.readSlice('same', 4)?.[0], 2);

  // Failed oversized puts without handles must not leave empty source entries behind.
  const oversize = new SongCache(4);
  for (let i = 0; i < 8; i++) {
    assert.equal(oversize.put(`big-${i}`, 0, new Uint8Array(5)), false);
  }
  assert.equal(oversize.bytes, 0);
  assert.equal(oversize.sourceCount, 0);

  // Confirmed EOF offset persists across head eviction so followers do not request past EOF.
  const eofCache = new SongCache(8);
  const verEof = eofCache.updateMeta('eof', { acceptRanges: true }).version;
  assert.equal(eofCache.put('eof', 0, new Uint8Array(4), verEof), true);
  assert.equal(eofCache.put('eof', 4, new Uint8Array(4), verEof), true);
  eofCache.markEof('eof', 8, verEof);
  assert.equal(eofCache.put('other', 0, new Uint8Array(4)), true);
  assert.equal(eofCache.getMeta('eof', verEof)?.complete, false);
  assert.equal(eofCache.getMeta('eof', verEof)?.eofOffset, 8);

  // Empty failed sources are pruned once listeners/pins release (no Map growth leak).
  const leakCache = new SongCache(1024);
  for (let i = 0; i < 50; i++) {
    const k = `err-${i}`;
    const unsub = leakCache.subscribe(k, () => {});
    const h = leakCache.pin(k, 0, 64);
    leakCache.unpin(h);
    unsub();
  }
  assert.equal(leakCache.sourceCount, 0);
});

test('downmixToStereo folds 5.1/6.1 and non-standard 2-channel masks without clipping', () => {
  const stereo = [new Float32Array([0.5]), new Float32Array([-0.5])];
  assert.equal(downmixToStereo(stereo), stereo);
  assert.equal(downmixToStereo(stereo, 0x0003), stereo);

  // 2-channel FC + LFE (0x000c): LFE-only signal must be muted rather than routed to Right.
  const frames = 4;
  const zero = new Float32Array(frames);
  const lfe = new Float32Array(frames).fill(1);
  const mixedFcLfe = downmixToStereo([zero, lfe], 0x000c);
  assert.equal(mixedFcLfe[0][0], 0);
  assert.equal(mixedFcLfe[1][0], 0);

  // 5.1: only center channel active -> equal energy in L and R, non-zero and <= 1.
  const center = new Float32Array(frames).fill(1);
  const mixed = downmixToStereo([zero, zero, center, zero, zero, zero]);
  assert.equal(mixed.length, 2);
  assert.ok(mixed[0][0] > 0.25 && mixed[0][0] <= 1);
  assert.equal(mixed[0][0], mixed[1][0]);

  // 7-channel 6.1 WAVE_FORMAT_EXTENSIBLE (mask 0x70f: FL|FR|FC|LFE|BC|SL|SR): Side Right must route only to R.
  const sideRight = new Float32Array(frames).fill(1);
  const mixed61 = downmixToStereo([zero, zero, zero, zero, zero, zero, sideRight], 0x70f);
  assert.equal(mixed61[0][0], 0);
  assert.ok(mixed61[1][0] > 0.2 && mixed61[1][0] <= 1);

  // Full-scale on all channels must not clip.
  const ones = new Float32Array(frames).fill(1);
  const full = downmixToStereo([ones, ones, ones, ones, ones, ones]);
  assert.ok(full[0][0] <= 1.00001 && full[1][0] <= 1.00001);
});

test('WavDemuxer streaming placeholder never truncates PCM to a smaller Content-Length hint', () => {
  const pcmBytes = 1600; // 800 mono 16-bit frames
  const wav = new Uint8Array(44 + pcmBytes);
  const v = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  v.setUint32(4, 0xffffffff, true);
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  wav.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // data
  v.setUint32(40, 0xffffffff, true);

  const demuxer = new WavDemuxer(244);
  const pkts = [...demuxer.push(wav.subarray(0, 100)), ...demuxer.push(wav.subarray(100))];
  const decodedFrames = pkts.reduce((acc, p) => acc + (p.samples ?? 0), 0);
  assert.equal(decodedFrames, 800);

  // Seeking back to 0 on a streaming placeholder WAV must also preserve unbounded PCM decoding.
  const plan = demuxer.seekPlan(0);
  assert.ok(plan);
  demuxer.resetForSeek(plan);
  const afterSeek = demuxer.push(wav.subarray(plan.byteOffset));
  assert.equal(
    afterSeek.reduce((acc, p) => acc + (p.samples ?? 0), 0),
    800,
  );
});

test('Mp3Demuxer uses verified sequential checkpoints for exact VBR seeks in cached regions', () => {
  // Build an untagged VBR MP3: first 200 frames at 64 kbps (208 B), next 200 frames at 320 kbps (1044 B).
  const bitrateIdxFor = (kbps: number) => (kbps === 64 ? 5 : 14);
  const frames: Uint8Array[] = [];
  const offsets: number[] = [];
  let cursor = 0;
  for (let i = 0; i < 400; i++) {
    const kbps = i < 200 ? 64 : 320;
    const len = Math.floor((144000 * kbps) / 44100);
    const frame = new Uint8Array(len);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = bitrateIdxFor(kbps) << 4;
    frame[3] = 0xc0; // mono
    new DataView(frame.buffer).setUint16(24, i, false);
    offsets.push(cursor);
    cursor += len;
    frames.push(frame);
  }
  const stream = new Uint8Array(cursor);
  for (let i = 0; i < frames.length; i++) stream.set(frames[i], offsets[i]);

  const demuxer = new Mp3Demuxer(stream.byteLength);
  demuxer.push(stream);
  demuxer.flush();

  // Seek to frame 150 (in the 64 kbps region where average-bitrate estimation would be far off).
  const targetFrame = 150;
  const targetSec = (targetFrame * 1152) / 44100;
  const plan = demuxer.seekPlan(targetSec, stream.byteLength);
  assert.ok(plan);
  // Checkpoint must land at or before frame 150-2 (warmup) with exact verified byteOffset & sample.
  const checkpointFrame = plan.streamSample / 1152;
  assert.ok(Number.isInteger(checkpointFrame));
  assert.ok(checkpointFrame <= targetFrame - 2);
  assert.equal(plan.byteOffset, offsets[checkpointFrame]);

  demuxer.resetForSeek(plan);
  const resynced = [...demuxer.push(stream.subarray(plan.byteOffset)), ...demuxer.flush()];
  assert.ok(resynced.length > 0);
  const landedFrame = new DataView(resynced[0].data.buffer, resynced[0].data.byteOffset).getUint16(
    24,
    false,
  );
  assert.equal(landedFrame, checkpointFrame);

  // Feeding 1 frame per push() chunk must still record verified checkpoints across boundaries.
  const chunked = new Mp3Demuxer(stream.byteLength);
  for (const frame of frames) chunked.push(frame);
  chunked.flush();
  const chunkedPlan = chunked.seekPlan(targetSec, stream.byteLength);
  assert.ok(chunkedPlan);
  assert.equal(chunkedPlan.byteOffset, plan.byteOffset);
  assert.equal(chunkedPlan.streamSample, plan.streamSample);
});

test('StreamingResampler finishSegmentWithLookahead emits exact split segments bit-identically', () => {
  // 48002 samples at 96 kHz split at an odd frame (24001 + 24001) -> 24001 output frames at 48 kHz.
  const totalSamples = 48002;
  const full = new Float32Array(totalSamples);
  for (let n = 0; n < totalSamples; n++) {
    full[n] = Math.sin((2 * Math.PI * 1000 * n) / 96000);
  }
  const split = 24001;
  const partA = full.subarray(0, split);
  const partB = full.subarray(split);

  const concat = (chunks: Float32Array[]) => {
    const out = new Float32Array(chunks.reduce((s, c) => s + c.length, 0));
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  };

  // Reference unbroken stream.
  const ref = new StreamingResampler(96000, 48000, 1);
  const refParts = [ref.process([full])[0]];
  const refTail = ref.flush();
  if (refTail) refParts.push(refTail[0]);
  const expected = concat(refParts);

  // Split stream using finishSegmentWithLookahead + continued resampler instance.
  const r = new StreamingResampler(96000, 48000, 1);
  const aParts = [r.process([partA])[0]];
  const aTail = r.finishSegmentWithLookahead([partB.subarray(0, r.halfTaps)]);
  if (aTail) aParts.push(aTail[0]);
  const outA = concat(aParts);

  const bParts = [r.process([partB])[0]];
  const bTail = r.flush();
  if (bTail) bParts.push(bTail[0]);
  const outB = concat(bParts);

  // Track A owns all samples strictly < split (0..12000 -> 12001 samples); Track B owns 12001..24000 (12000 samples).
  assert.equal(outA.length, 12001);
  assert.equal(outB.length, 12000);
  const stitched = concat([outA, outB]);
  assert.equal(stitched.length, expected.length);
  let maxDiff = 0;
  for (let i = 0; i < expected.length; i++) {
    maxDiff = Math.max(maxDiff, Math.abs(stitched[i] - expected[i]));
  }
  assert.equal(maxDiff, 0);

  // 96 -> 44.1 kHz with 135 + 1 frames must not emit an extra frame past Math.round(136 * 44100 / 96000) = 62.
  const shortFull = Float32Array.from({ length: 136 }, (_, i) => Math.sin(i * 0.2));
  const refShort = new StreamingResampler(96000, 44100, 1);
  const refShortLen =
    refShort.process([shortFull])[0].length + (refShort.flush()?.[0]?.length ?? 0);
  const splitShort = new StreamingResampler(96000, 44100, 1);
  const seg1Len =
    splitShort.process([shortFull.subarray(0, 135)])[0].length +
    (splitShort.finishSegmentWithLookahead([shortFull.subarray(135)])?.[0]?.length ?? 0);
  const seg2Len =
    splitShort.process([shortFull.subarray(135)])[0].length +
    (splitShort.flush()?.[0]?.length ?? 0);
  assert.equal(seg1Len + seg2Len, refShortLen);
});

test('SongCache ignores a stalled download when deciding coverage and wakes waiters once', () => {
  // A same-URL preload that filled its prebuffer stops reading. If it still counted as
  // covering the bytes ahead, a foreground stream (e.g. loop:'one' rewound to the start)
  // would wait for it forever instead of fetching the gap itself.
  const cache = new SongCache(1024);
  let wakes = 0;
  const unsubscribe = cache.subscribe('u', () => wakes++);
  const preload = cache.registerDownload('u', 0, 100);
  assert.equal(cache.hasCoveringDownload('u', 500), true);

  cache.setDownloadStalled(preload, true);
  assert.equal(wakes, 1, 'stalling wakes readers waiting on this download');
  assert.equal(cache.hasCoveringDownload('u', 500), false, 'a stalled download covers nothing');
  cache.setDownloadStalled(preload, true);
  assert.equal(wakes, 1, 'repeating the same state does not notify again');

  cache.setDownloadStalled(preload, false);
  assert.equal(cache.hasCoveringDownload('u', 500), true, 'a resumed download covers again');

  // An active download of the same URL still counts while the preload is stalled.
  cache.setDownloadStalled(preload, true);
  const foreground = cache.registerDownload('u', 0, 300);
  assert.equal(cache.hasCoveringDownload('u', 500), true);
  cache.unregisterDownload(foreground);
  cache.unregisterDownload(preload);
  unsubscribe();
});

test('FLAC probe stream is valid and converts to the AudioToolbox dfLa cookie', () => {
  const description = probeDescription();
  const frame = probeFrame();
  assert.equal(frame[5], flacCrc8(frame, 0, 5), 'frame header CRC-8');
  assert.equal((frame[12] << 8) | frame[13], flacCrc16(frame, 0, 12), 'frame CRC-16');

  // The demuxer only emits a frame once the next sync confirms its end, so append frame 1.
  const second = frame.slice();
  second[4] = 1;
  second[5] = flacCrc8(second, 0, 5);
  const crc = flacCrc16(second, 0, 12);
  second[12] = crc >> 8;
  second[13] = crc & 0xff;
  const file = new Uint8Array(description.length + frame.length * 2);
  file.set(description);
  file.set(frame, description.length);
  file.set(second, description.length + frame.length);
  const demuxer = new FlacDemuxer(file.length);
  const packets = demuxer.push(file);
  assert.equal(packets[0]?.sampleOffset, 0);
  assert.equal(packets[0]?.data.byteLength, frame.length);
  assert.equal(demuxer.format?.sampleRate, 44100);
  assert.equal(demuxer.format?.channels, 2);

  const box = flacDescriptionToDfla(description);
  assert.ok(box);
  assert.deepEqual(
    [...box.subarray(0, 16)],
    [0, 0, 0, 50, 0x64, 0x66, 0x4c, 0x61, 0, 0, 0, 0, 0x80, 0, 0, 34],
  );
  assert.deepEqual([...box.subarray(16)], [...description.subarray(8)]);

  // Later metadata blocks (e.g. a SEEKTABLE after STREAMINFO) are dropped from the cookie.
  const withSeekTable = new Uint8Array(description.length + 4 + 18);
  withSeekTable.set(description);
  withSeekTable[4] = 0x00; // STREAMINFO is no longer the last block
  withSeekTable.set([0x83, 0, 0, 18], description.length);
  assert.deepEqual(flacDescriptionToDfla(withSeekTable), box);

  assert.equal(flacDescriptionToDfla(box), null, 'a dfLa box is not a standard description');
  assert.equal(flacDescriptionToDfla(description.subarray(0, 20)), null, 'truncated STREAMINFO');
});

test('default SongCache budget scales with reported device memory and form factor', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const withNavigator = (value: object, run: () => void) => {
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
    try {
      run();
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
    }
  };
  const MB = 1024 * 1024;
  const desktop = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148';
  withNavigator({ userAgent: desktop, deviceMemory: 2 }, () =>
    assert.equal(defaultSongCacheBudget(), 32 * MB),
  );
  withNavigator({ userAgent: desktop, deviceMemory: 8 }, () =>
    assert.equal(defaultSongCacheBudget(), 256 * MB),
  );
  withNavigator({ userAgent: desktop, deviceMemory: 6 }, () =>
    assert.equal(defaultSongCacheBudget(), 128 * MB),
  );
  withNavigator({ userAgent: desktop }, () => assert.equal(defaultSongCacheBudget(), 256 * MB));
  withNavigator({ userAgent: phone }, () => assert.equal(defaultSongCacheBudget(), 64 * MB));
});

test('SongCache getRanges merges adjacent intervals and nextCachedStart finds the next cached region', () => {
  const cache = new SongCache(1024);
  const key = 'https://example.com/hi-res.flac';
  assert.deepEqual(cache.getRanges(key), []);
  assert.equal(cache.nextCachedStart(key, 0), undefined);

  cache.put(key, 0, new Uint8Array(100));
  cache.put(key, 100, new Uint8Array(50));
  cache.put(key, 300, new Uint8Array(100));
  cache.put(key, 600, new Uint8Array(120));

  assert.deepEqual(cache.getRanges(key), [
    [0, 150],
    [300, 400],
    [600, 720],
  ]);
  assert.equal(cache.nextCachedStart(key, 0), 100);
  assert.equal(cache.nextCachedStart(key, 150), 300);
  assert.equal(cache.nextCachedStart(key, 300), 600);
  assert.equal(cache.nextCachedStart(key, 400), 600);
  assert.equal(cache.nextCachedStart(key, 600), undefined);
  assert.deepEqual(cache.readExactRange(key, 50, 150), new Uint8Array(100));
  assert.equal(cache.readExactRange(key, 50, 200), null);
});

test('ChunkDiskCache persists canonical chunks, enforces LRU & TTL, reloads index, and degrades gracefully', async () => {
  const total = 10 * 1024 * 1024;
  assert.deepEqual(canonicalChunkFor(0, total), [0, INITIAL_RANGE_BYTES]);
  assert.deepEqual(canonicalChunkFor(INITIAL_RANGE_BYTES, total), [
    INITIAL_RANGE_BYTES,
    RANGE_CHUNK_BYTES,
  ]);
  assert.deepEqual(canonicalChunkFor(RANGE_CHUNK_BYTES + 123, total), [
    RANGE_CHUNK_BYTES,
    RANGE_CHUNK_BYTES * 2,
  ]);
  assert.deepEqual(canonicalChunkFor(RANGE_CHUNK_BYTES * 2, total), [RANGE_CHUNK_BYTES * 2, total]);
  assert.equal(isCanonicalChunk(RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2, total), true);
  assert.equal(isCanonicalChunk(RANGE_CHUNK_BYTES + 1, RANGE_CHUNK_BYTES * 2, total), false);
  assert.equal(isStrongEtag('"abc-1"'), true);
  assert.equal(isStrongEtag('W/"abc-1"'), false);
  assert.equal(isStrongEtag(''), false);

  // In-memory CacheStorage mock implementing the subset ChunkDiskCache uses.
  const store = new Map<string, Response>();
  const mockCache = {
    async match(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return store.get(key)?.clone();
    },
    async put(req: RequestInfo | URL, res: Response) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      store.set(key, res.clone());
    },
    async delete(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return store.delete(key);
    },
    async keys() {
      return [...store.keys()].map((url) => ({ url }) as Request);
    },
  } as unknown as Cache;
  const storage = {
    async open() {
      return mockCache;
    },
  } as unknown as CacheStorage;

  const etag = '"strong-1"';
  const c0 = new Uint8Array(INITIAL_RANGE_BYTES).fill(0x11);
  const c1 = new Uint8Array(INITIAL_RANGE_BYTES).fill(0x22);
  const c2 = new Uint8Array(RANGE_CHUNK_BYTES).fill(0x33);

  // Default minFileBytes (20 MiB) skips small files so MP3s do not churn disk or evict FLACs.
  const defaultSized = new ChunkDiskCache({ maxBytes: 64 * 1024 * 1024, storage });
  await defaultSized.put(etag, total, 0, INITIAL_RANGE_BYTES, c0);
  assert.equal(await defaultSized.get(etag, total, 0, INITIAL_RANGE_BYTES), null);

  // Budget of 6 MiB fits c0 (2 MiB) + c1 (2 MiB), then c2 (4 MiB) must evict LRU c0.
  const disk = new ChunkDiskCache({ maxBytes: 6 * 1024 * 1024, minFileBytes: 0, storage });
  await disk.put(etag, total, 0, INITIAL_RANGE_BYTES, c0);
  await disk.put(etag, total, INITIAL_RANGE_BYTES, RANGE_CHUNK_BYTES, c1);
  // Touch c1 so c0 is strictly older.
  const got1 = await disk.get(etag, total, INITIAL_RANGE_BYTES, RANGE_CHUNK_BYTES);
  assert.equal(got1?.byteLength, INITIAL_RANGE_BYTES);
  assert.equal(got1?.[0], 0x22);

  await disk.put(etag, total, RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2, c2);
  assert.equal(await disk.get(etag, total, 0, INITIAL_RANGE_BYTES), null, 'LRU c0 evicted');
  assert.equal(
    (await disk.get(etag, total, RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2))?.[0],
    0x33,
    'c2 present',
  );
  // Weak ETag is never persisted or read.
  await disk.put('W/"weak"', total, 0, INITIAL_RANGE_BYTES, c0);
  assert.equal(await disk.get('W/"weak"', total, 0, INITIAL_RANGE_BYTES), null);
  await disk.flushIndex();

  // A new instance reloads the persisted index and reads c2 cleanly.
  const reloaded = new ChunkDiskCache({ maxBytes: 6 * 1024 * 1024, minFileBytes: 0, storage });
  assert.equal(
    (await reloaded.get(etag, total, RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2))?.[0],
    0x33,
  );

  // Unavailable/blocked CacheStorage degrades silently to a no-op.
  const failing = new ChunkDiskCache({
    storage: {
      async open() {
        throw new Error('SecurityError');
      },
    } as unknown as CacheStorage,
  });
  await failing.put(etag, total, 0, INITIAL_RANGE_BYTES, c0);
  assert.equal(await failing.get(etag, total, 0, INITIAL_RANGE_BYTES), null);
});

test('SongCache coalesces contiguous small stream chunks while preserving exact byte reads and ranges', () => {
  const cache = new SongCache(64 * 1024 * 1024);
  const key = 'https://example.com/hires.flac';
  const chunkSize = 16 * 1024;
  const count = 512; // 8 MiB arriving in 16 KiB stream reads
  for (let i = 0; i < count; i++) {
    const chunk = new Uint8Array(chunkSize);
    chunk.fill(i & 0xff);
    assert.equal(cache.put(key, i * chunkSize, chunk), true);
  }
  const total = count * chunkSize;
  assert.equal(cache.bytes, total);
  assert.equal(cache.contiguousEnd(key, 0), total);
  assert.deepEqual(cache.getRanges(key), [[0, total]]);
  assert.ok(
    cache.getPartCount(key) <= 16,
    `expected <= 16 coalesced parts, got ${cache.getPartCount(key)}`,
  );

  // Spot-check random reads and exact ranges spanning coalesced boundaries.
  for (const idx of [0, 7, 63, 64, 255, 511]) {
    const slice = cache.readSlice(key, idx * chunkSize + 123);
    assert.ok(slice);
    assert.equal(slice[0], idx & 0xff);
  }
  const spanning = cache.readExactRange(key, 63 * chunkSize + 100, 65 * chunkSize + 200);
  assert.ok(spanning);
  assert.equal(spanning[0], 63);
  assert.equal(spanning[chunkSize - 100], 64);
  assert.equal(spanning[2 * chunkSize - 100], 65);

  // Add a disjoint tail region and confirm nextCachedStart + getRanges stay exact.
  const tailOffset = total + 1024 * 1024;
  cache.put(key, tailOffset, new Uint8Array(chunkSize).fill(0xab));
  assert.equal(cache.nextCachedStart(key, total), tailOffset);
  assert.deepEqual(cache.getRanges(key), [
    [0, total],
    [tailOffset, tailOffset + chunkSize],
  ]);
});

test('ChunkDiskCache putLazy reads chunks just-in-time, deduplicates pending keys, and skips evicted reads', async () => {
  const total = 10 * 1024 * 1024;
  const store = new Map<string, Response>();
  const mockCache = {
    async match(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return store.get(key)?.clone();
    },
    async put(req: RequestInfo | URL, res: Response) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      store.set(key, res.clone());
    },
    async delete(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return store.delete(key);
    },
    async keys() {
      return [...store.keys()].map((url) => ({ url }) as Request);
    },
  } as unknown as Cache;
  const storage = {
    async open() {
      return mockCache;
    },
  } as unknown as CacheStorage;

  const disk = new ChunkDiskCache({ maxBytes: 32 * 1024 * 1024, minFileBytes: 0, storage });
  const etag = '"lazy-v1"';
  const reads: number[] = [];

  // Queue three canonical chunks (including a duplicate and an evicted/null chunk).
  void disk.putLazy(etag, total, 0, INITIAL_RANGE_BYTES, () => {
    reads.push(0);
    return new Uint8Array(INITIAL_RANGE_BYTES).fill(0x41);
  });
  // Duplicate call while chunk 0 is still queued must be deduplicated.
  void disk.putLazy(etag, total, 0, INITIAL_RANGE_BYTES, () => {
    reads.push(999);
    return new Uint8Array(INITIAL_RANGE_BYTES).fill(0xff);
  });
  void disk.putLazy(etag, total, INITIAL_RANGE_BYTES, RANGE_CHUNK_BYTES, () => {
    reads.push(1);
    return null; // Simulates RAM eviction before disk write executes.
  });
  void disk.putLazy(etag, total, RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2, () => {
    reads.push(2);
    return new Uint8Array(RANGE_CHUNK_BYTES).fill(0x43);
  });

  // Zero synchronous copies happened on the caller's turn.
  assert.deepEqual(reads, []);

  await disk.flush();
  assert.deepEqual(reads, [0, 1, 2]);
  assert.equal((await disk.get(etag, total, 0, INITIAL_RANGE_BYTES))?.[0], 0x41);
  assert.equal(await disk.get(etag, total, INITIAL_RANGE_BYTES, RANGE_CHUNK_BYTES), null);
  assert.equal((await disk.get(etag, total, RANGE_CHUNK_BYTES, RANGE_CHUNK_BYTES * 2))?.[0], 0x43);
});

test('AudioWorklet honors dynamic rebufferFrames on mid-track underrun', () => {
  type WorkletProc = {
    onMessage(msg: Record<string, unknown>): void;
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  };
  let Ctor!: new () => WorkletProc;
  const messages: Record<string, unknown>[] = [];
  vm.runInNewContext(STREAM_WORKLET_CODE, {
    sampleRate: 48000,
    currentTime: 1,
    AudioWorkletProcessor: class {
      port = { postMessage: (m: Record<string, unknown>) => messages.push(m) };
    },
    registerProcessor: (_name: string, def: new () => WorkletProc) => {
      Ctor = def;
    },
  });
  const proc = new Ctor();
  const out = [[new Float32Array(128), new Float32Array(128)]];
  proc.onMessage({ type: 'reset', minTrackId: 1, bufferFrames: 128, rebufferFrames: 256 });
  proc.onMessage({ type: 'play' });
  proc.onMessage({
    type: 'push',
    trackId: 1,
    channels: [new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.5)],
    frames: 128,
  });
  // Play the initial 128 frames, then drain into mid-track underrun.
  proc.process([], out);
  proc.process([], out);
  assert.equal(messages.at(-1)?.type, 'underrun');

  // 128 frames (< 256 rebufferFrames) stays paused; another 128 frames (= 256) resumes immediately.
  messages.length = 0;
  proc.onMessage({
    type: 'push',
    trackId: 1,
    channels: [new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.25)],
    frames: 128,
  });
  proc.process([], out);
  assert.equal(
    messages.some((m) => m.type === 'resumed'),
    false,
  );

  proc.onMessage({
    type: 'push',
    trackId: 1,
    channels: [new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.25)],
    frames: 128,
  });
  proc.process([], out);
  assert.equal(
    messages.some((m) => m.type === 'resumed'),
    true,
  );
});

test('FlacDemuxer builds verified frame checkpoints during decode for exact local seeks and upper bounds', () => {
  // Build a 120-frame 8 kHz FLAC (~2.88 s, no SEEKTABLE) so checkpoints land every ~0.5 s.
  const sampleRate = 8000;
  const blockSize = 192;
  const frameCount = 120;
  const totalSamples = frameCount * blockSize;
  const header = new Uint8Array(42);
  header.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34], 0);
  const hv = new DataView(header.buffer, 8, 34);
  hv.setUint16(0, blockSize, false);
  hv.setUint16(2, blockSize, false);
  header[8 + 10] = (sampleRate >> 12) & 0xff;
  header[8 + 11] = (sampleRate >> 4) & 0xff;
  header[8 + 12] = ((sampleRate & 0x0f) << 4) | (0 << 1) | ((15 >> 4) & 1);
  header[8 + 13] = ((15 & 0x0f) << 4) | Math.floor(totalSamples / 0x100000000);
  hv.setUint32(14, totalSamples >>> 0, false);

  const frames: Uint8Array[] = [];
  const frameOffsets: number[] = [];
  let cursor = header.length;
  for (let idx = 0; idx < frameCount; idx++) {
    // bsCode=1 (192), srCode=4 (8000 Hz), 1ch (0), 16-bit (4)
    const raw: number[] = [0xff, 0xf8, (1 << 4) | 4, (0 << 4) | (4 << 1), idx];
    raw.push(flacCrc8(Uint8Array.from(raw), 0, raw.length));
    const val = (idx * 17) & 0xffff;
    raw.push(0x00, (val >> 8) & 0xff, val & 0xff);
    const body = Uint8Array.from(raw);
    const crc16 = flacCrc16(body, 0, body.length);
    const full = new Uint8Array(body.length + 2);
    full.set(body, 0);
    full[body.length] = (crc16 >> 8) & 0xff;
    full[body.length + 1] = crc16 & 0xff;
    frameOffsets.push(cursor);
    cursor += full.length;
    frames.push(full);
  }
  const stream = new Uint8Array(cursor);
  stream.set(header, 0);
  for (let i = 0; i < frameCount; i++) stream.set(frames[i], frameOffsets[i]);

  const demuxer = new FlacDemuxer(stream.byteLength);
  // Feed only the header + first 2 frames: seeking to 2.5 s (> 2 s lead) must be approximate with file upperBound.
  demuxer.push(stream.subarray(0, frameOffsets[2]));
  const coldPlan = demuxer.seekPlan(2.5, stream.byteLength);
  assert.ok(coldPlan);
  assert.equal(coldPlan.approximate, true);
  assert.equal(coldPlan.upperBound?.byteOffset, stream.byteLength);

  // After decoding the full stream, verified checkpoints yield an exact non-approximate plan <= 0.5 s away.
  demuxer.push(stream.subarray(frameOffsets[2]));
  demuxer.flush();
  const warmPlan = demuxer.seekPlan(1.75, stream.byteLength);
  assert.ok(warmPlan);
  assert.equal(warmPlan.approximate, undefined);
  assert.ok(warmPlan.targetSample - warmPlan.streamSample <= sampleRate * 0.6);
  const expectedIdx = warmPlan.streamSample / blockSize;
  assert.ok(Number.isInteger(expectedIdx));
  assert.equal(warmPlan.byteOffset, frameOffsets[expectedIdx]);
  assert.ok(warmPlan.upperBound && warmPlan.upperBound.sample > warmPlan.targetSample);

  demuxer.resetForSeek(warmPlan);
  const resynced = [...demuxer.push(stream.subarray(warmPlan.byteOffset)), ...demuxer.flush()];
  assert.equal(resynced[0]?.sampleOffset, warmPlan.streamSample);
});
