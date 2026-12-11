import { FlacDemuxer } from './flac-demuxer';
import { Mp3Demuxer } from './mp3-demuxer';
import { Mp4Demuxer } from './mp4-demuxer';
import type { ContainerKind } from './sniff';
import type { StreamDemuxer } from './types';
import { WavDemuxer } from './wav-demuxer';

export { type ContainerKind, detectContainer } from './sniff';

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
