/**
 * Inlined AudioWorkletProcessor for sample-accurate streaming gapless playback.
 *
 * Receives planar Float32Array chunks tagged by monotonic `trackId` over
 * Transferable MessagePort messages (no SharedArrayBuffer / COOP-COEP needed).
 * When a track's final sample is rendered, playback continues on the queued
 * successor's very first sample within the same 128-frame render quantum.
 */
export const STREAM_WORKLET_NAME = 'aplayer-stream-processor';

export const STREAM_WORKLET_CODE = `
class APlayerStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.tracks = [];
    this.playing = false;
    this.alive = true;
    this.minTrackId = 0;
    this.droppedIds = new Set();
    this.wasUnderrun = false;
    this.quantaSinceStatus = 0;
    this.port.onmessage = ({ data }) => this.onMessage(data);
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'push': {
        const { trackId, channels, frames } = msg;
        if (trackId < this.minTrackId || this.droppedIds.has(trackId) || !frames) return;
        let track = this.tracks.find((t) => t.id === trackId);
        if (!track) {
          track = { id: trackId, chunks: [], chunkOffset: 0, queuedFrames: 0, playedFrames: 0, ended: false };
          this.tracks.push(track);
        }
        track.chunks.push(channels);
        track.queuedFrames += frames;
        break;
      }
      case 'endTrack': {
        const { trackId } = msg;
        if (trackId < this.minTrackId || this.droppedIds.has(trackId)) return;
        let track = this.tracks.find((t) => t.id === trackId);
        if (!track) {
          track = { id: trackId, chunks: [], chunkOffset: 0, queuedFrames: 0, playedFrames: 0, ended: true };
          this.tracks.push(track);
        } else {
          track.ended = true;
        }
        break;
      }
      case 'play':
        this.playing = true;
        break;
      case 'pause':
        this.playing = false;
        this.wasUnderrun = false;
        this.postStatus();
        break;
      case 'reset':
        this.tracks = [];
        this.minTrackId = msg.minTrackId || 0;
        this.droppedIds.clear();
        this.wasUnderrun = false;
        this.quantaSinceStatus = 0;
        break;
      case 'dropAfter': {
        const idx = this.tracks.findIndex((t) => t.id === msg.trackId);
        if (idx >= 0) {
          for (let i = idx + 1; i < this.tracks.length; i++) {
            this.droppedIds.add(this.tracks[i].id);
          }
          this.tracks.length = idx + 1;
        }
        if (msg.dropId) this.droppedIds.add(msg.dropId);
        break;
      }
      case 'destroy':
        this.playing = false;
        this.tracks = [];
        this.alive = false;
        break;
    }
  }

  postStatus() {
    const active = this.tracks[0];
    const next = this.tracks[1];
    this.port.postMessage({
      type: 'status',
      trackId: active ? active.id : 0,
      playedFrames: active ? active.playedFrames : 0,
      queuedFrames: active ? active.queuedFrames : 0,
      nextTrackId: next ? next.id : 0,
      nextQueuedFrames: next ? next.queuedFrames : 0,
      contextTime: currentTime,
    });
  }

  process(_inputs, outputs) {
    if (!this.alive) return false;
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outChannels = out.length;
    const blockFrames = out[0].length;
    for (let c = 0; c < outChannels; c++) out[c].fill(0);
    if (!this.playing) return true;

    let written = 0;
    let underrun = false;

    while (written < blockFrames) {
      const track = this.tracks[0];
      if (!track) {
        underrun = written === 0;
        break;
      }
      if (track.chunks.length === 0) {
        if (track.ended) {
          const finishedId = track.id;
          const totalPlayed = track.playedFrames;
          this.tracks.shift();
          const next = this.tracks[0];
          this.port.postMessage({
            type: 'trackEnded',
            trackId: finishedId,
            nextTrackId: next ? next.id : 0,
            playedFrames: totalPlayed,
            contextTime: currentTime,
          });
          continue;
        }
        underrun = true;
        break;
      }

      const chunk = track.chunks[0];
      const chunkLen = chunk[0].length;
      const avail = chunkLen - track.chunkOffset;
      const take = Math.min(blockFrames - written, avail);
      const srcChCount = chunk.length;
      for (let c = 0; c < outChannels; c++) {
        const src = chunk[c < srcChCount ? c : 0];
        out[c].set(src.subarray(track.chunkOffset, track.chunkOffset + take), written);
      }
      written += take;
      track.chunkOffset += take;
      track.queuedFrames -= take;
      track.playedFrames += take;
      if (track.chunkOffset >= chunkLen) {
        track.chunks.shift();
        track.chunkOffset = 0;
      }
    }

    if (underrun && !this.wasUnderrun) {
      this.wasUnderrun = true;
      const active = this.tracks[0];
      this.port.postMessage({
        type: 'underrun',
        trackId: active ? active.id : 0,
      });
    } else if (!underrun && written > 0 && this.wasUnderrun) {
      this.wasUnderrun = false;
      this.postStatus();
      const active = this.tracks[0];
      this.port.postMessage({
        type: 'resumed',
        trackId: active ? active.id : 0,
        playedFrames: active ? active.playedFrames : 0,
        contextTime: currentTime,
      });
    }

    this.quantaSinceStatus++;
    if (this.quantaSinceStatus >= 16) {
      this.quantaSinceStatus = 0;
      this.postStatus();
    }

    return true;
  }
}

registerProcessor('${STREAM_WORKLET_NAME}', APlayerStreamProcessor);
`;
