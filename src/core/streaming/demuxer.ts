import { FlacDemuxer } from './flac-demuxer.js';
import { Mp3Demuxer } from './mp3-demuxer.js';
import { Mp4Demuxer } from './mp4-demuxer.js';
import type { ContainerKind } from './sniff.js';
import type { StreamDemuxer } from './types.js';
import { WavDemuxer } from './wav-demuxer.js';

export { type ContainerKind, detectContainer } from './sniff.js';

export function createDemuxer(kind: ContainerKind, contentLength?: number): StreamDemuxer {
  switch (kind) {
    case 'wav':
      return new WavDemuxer(contentLength);
    case 'flac':
      return new FlacDemuxer(contentLength);
    case 'mp4':
      return new Mp4Demuxer();
    case 'mp3':
      return new Mp3Demuxer(contentLength);
  }
}
