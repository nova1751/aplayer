import type Player from '../src/index.js';

declare global {
  interface Window {
    APlayer: typeof Player;
    player: Player;
    p: Player;
    submitted?: boolean;
    sequence: number[];
    gestures: string[];
    mp3Delay: { mp3DecoderDelay(): Promise<number> };
    ranges: string[];
    times: number[];
    nativeFrom?: number;
  }
}
