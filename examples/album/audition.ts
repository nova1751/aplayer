import type Player from '../../src/index.js';
declare const APlayer: typeof Player;

// Generate one master recording, then cut its PCM frames without fades or padding.
const rate = 44100;
const total = Math.round(14.4 * rate);
const master = new Int16Array(total);
const melody = [64, 71, 74, 78, 71, 69, 66, 62, 62, 69, 73, 76, 69, 66, 64, 61];
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12);
for (let i = 0; i < total; i++) {
  const t = i / rate;
  const beat = Math.floor(t / 0.3);
  let sample = 0.06 * Math.sin(2 * Math.PI * hz(59) * t);
  for (let j = Math.max(0, beat - 4); j <= beat; j++) {
    const age = t - j * 0.3;
    const phase = 2 * Math.PI * hz(melody[j % melody.length]) * age;
    const envelope = (1 - Math.exp(-age * 60)) * Math.exp(-age * 4.2);
    sample += envelope * (Math.sin(phase) + 0.2 * Math.sin(2 * phase)) * 0.24;
  }
  master[i] = Math.round(sample * Math.min(1, t / 0.1, (total - i) / (rate * 0.6)) * 32767);
}

function wavUrl(frames: Int16Array<ArrayBuffer>) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const ascii = (offset: number, value: string) =>
    [...value].forEach((c, i) => {
      view.setUint8(offset + i, c.charCodeAt(0));
    });
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + frames.byteLength, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, frames.byteLength, true);
  return URL.createObjectURL(new Blob([header, frames], { type: 'audio/wav' }));
}

const cuts = [0, 192727, 390773, total];
const audio = ['第一段', '第二段', '第三段'].map((name, i) => ({
  name,
  artist: '水面',
  url: wavUrl(master.subarray(cuts[i], cuts[i + 1])),
}));
const container = document.querySelector<HTMLElement>('#album');
const reference = document.querySelector<HTMLAudioElement>('#whole');
const version = document.querySelector<HTMLElement>('#version');
if (!container || !reference || !version) throw new Error('Album audition markup is incomplete');
const player = new APlayer({
  container,
  gapless: { sampleRate: rate },
  theme: '#367b69',
  order: 'list',
  loop: 'none',
  audio,
});
reference.src = wavUrl(master);
reference.volume = player.volume();
player.on('play', () => reference.pause());
reference.addEventListener('play', () => player.pause());
version.textContent = `APlayer ${APlayer.version}`;
