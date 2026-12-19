/**
 * Inlined AudioWorkletProcessor for sample-accurate streaming gapless playback.
 *
 * Receives planar Float32Array chunks tagged by monotonic `trackId` over
 * Transferable MessagePort messages (no SharedArrayBuffer / COOP-COEP needed).
 * When a track's final sample is rendered, playback continues on the queued
 * successor's very first sample within the same 128-frame render quantum.
 *
 * Output (re)starts only once enough audio is queued: a short cushion after a
 * reset (start, seek, manual switch) and a longer one after a real underrun, so
 * a slow network yields one clean pause instead of a train of audible stutters.
 * Track boundaries never wait: a queued successor plays on immediately.
 */
export const STREAM_WORKLET_NAME = 'aplayer-stream-processor';

/** Audio queued before output starts after a reset (start, seek, manual switch). */
export const START_BUFFER_SECONDS = 0.25;
/**
 * Cushion when seeking within bytes already buffered locally (RAM or L2 disk cache).
 * Long enough to cover multiple Hi-Res FLAC frames / FIR resampler bursts so playback
 * does not immediately underrun 30–50 ms after starting and trigger a second loading flash.
 */
export const CACHED_SEEK_BUFFER_SECONDS = 0.12;
/** Audio queued before output resumes after an uncached / network mid-track underrun. */
export const REBUFFER_SECONDS = 1;
/** Shorter recovery cushion when an underrun occurred while audio ahead is already cached locally. */
export const CACHED_REBUFFER_SECONDS = 0.25;

export const STREAM_WORKLET_CODE = `
const START_FRAMES = Math.ceil(${START_BUFFER_SECONDS} * sampleRate);
const REBUFFER_FRAMES = Math.ceil(${REBUFFER_SECONDS} * sampleRate);

class APlayerStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.tracks = [];
    this.playing = false;
    this.alive = true;
    this.minTrackId = 0;
    this.droppedIds = new Set();
    this.underrunTrackId = 0;
    this.notifyStartTrackId = 0;
    this.quantaSinceStatus = 0;
    // Hold output until the head track has this many frames queued (or is complete).
    this.bufferFrames = START_FRAMES;
    this.rebufferFrames = REBUFFER_FRAMES;
    this.port.onmessage = ({ data }) => this.onMessage(data);
  }

  hasEnoughBuffered() {
    if (this.bufferFrames === 0) return true;
    const head = this.tracks[0];
    if (!head) return false;
    if (head.ended || head.queuedFrames >= this.bufferFrames) {
      this.bufferFrames = 0;
      return true;
    }
    return false;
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
        this.underrunTrackId = 0;
        if (this.bufferFrames > 0) {
          const active = this.tracks[0];
          this.notifyStartTrackId = active ? active.id : this.minTrackId;
        }
        this.postStatus();
        break;
      case 'reset':
        this.tracks = [];
        this.minTrackId = msg.minTrackId || 0;
        this.droppedIds.clear();
        this.underrunTrackId = 0;
        this.notifyStartTrackId = msg.notifyStart ? this.minTrackId : 0;
        this.quantaSinceStatus = 0;
        this.bufferFrames =
          typeof msg.bufferFrames === 'number' ? msg.bufferFrames : START_FRAMES;
        this.rebufferFrames =
          typeof msg.rebufferFrames === 'number' ? msg.rebufferFrames : REBUFFER_FRAMES;
        break;
      case 'rebuffer':
        if (typeof msg.rebufferFrames === 'number') {
          this.rebufferFrames = msg.rebufferFrames;
        }
        break;
      case 'dropAfter': {
        const idx = this.tracks.findIndex((t) => t.id === msg.trackId);
        if (idx >= 0) {
          for (let i = idx + 1; i < this.tracks.length; i++) {
            this.droppedIds.add(this.tracks[i].id);
          }
          this.tracks.length = idx + 1;
        } else if (msg.dropId) {
          const dropIdx = this.tracks.findIndex((t) => t.id === msg.dropId);
          if (dropIdx >= 0) this.tracks.splice(dropIdx, 1);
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
    let underrun = !this.hasEnoughBuffered();

    while (!underrun && written < blockFrames) {
      const track = this.tracks[0];
      if (!track) {
        underrun = written === 0;
        break;
      }
      if (track.chunks.length === 0) {
        if (track.ended) {
          const finishedId = track.id;
          const totalPlayed = track.playedFrames;
          if (this.underrunTrackId === finishedId) this.underrunTrackId = 0;
          if (this.notifyStartTrackId === finishedId) this.notifyStartTrackId = 0;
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
        // Ran dry mid-track: collect a cushion sized for local cache vs network streaming.
        this.bufferFrames = this.rebufferFrames;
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
      if (this.underrunTrackId === track.id || this.notifyStartTrackId === track.id) {
        this.underrunTrackId = 0;
        this.notifyStartTrackId = 0;
        this.postStatus();
        this.port.postMessage({
          type: 'resumed',
          trackId: track.id,
          playedFrames: track.playedFrames,
          contextTime: currentTime,
        });
      }
      if (track.chunkOffset >= chunkLen) {
        track.chunks.shift();
        track.chunkOffset = 0;
      }
    }

    if (underrun) {
      const active = this.tracks[0];
      // After a reset, report minTrackId before the first chunk arrives so the main
      // thread holds the clock and can hand off to native playback if the stream fails.
      const trackId = active ? active.id : this.bufferFrames > 0 ? this.minTrackId : 0;
      if (trackId === 0) {
        this.underrunTrackId = 0;
      } else if (trackId !== this.underrunTrackId) {
        this.underrunTrackId = trackId;
        this.port.postMessage({
          type: 'underrun',
          trackId,
          playedFrames: active ? active.playedFrames : 0,
          contextTime: currentTime,
        });
      }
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
