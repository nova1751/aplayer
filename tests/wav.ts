export const rate = 44100;
const noteFrequencies = [261.63, 329.63, 392, 523.25, 440, 392, 329.63, 293.66];
const framesPerNote = Math.round(rate * 0.36);

function signal(frame: number) {
  // Use the absolute frame so track slices match the corresponding part of the whole WAV.
  const note = Math.floor(frame / framesPerNote) % noteFrequencies.length;
  const noteFrame = frame % framesPerNote;
  const time = noteFrame / rate;
  const phase = 2 * Math.PI * noteFrequencies[note] * time;

  // Keep the first sample nonzero at 16-bit resolution for playback alignment.
  const attack = Math.min(1, (noteFrame + 1) / (rate * 0.008));
  const release = Math.min(1, (framesPerNote - noteFrame - 1) / (rate * 0.05));
  const decay = Math.exp(-6 * time);
  const tone = Math.cos(phase) + 0.15 * decay * Math.cos(2 * phase);
  return Math.round(400 * tone * attack * decay * release);
}

export function wav(first: number, frames: number) {
  const data = Buffer.alloc(44 + frames * 2);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) data.writeInt16LE(signal(first + i), 44 + 2 * i);
  return data;
}
