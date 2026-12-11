import type { PlayerEvents as EventMap, MediaEvent } from '../types';

class Events {
  private readonly listeners = new Map<keyof EventMap, Set<(data: unknown) => void>>();

  readonly audioEvents: readonly MediaEvent[] = [
    'abort',
    'canplay',
    'canplaythrough',
    'durationchange',
    'emptied',
    'ended',
    'error',
    'loadeddata',
    'loadedmetadata',
    'loadstart',
    'mozaudioavailable',
    'pause',
    'play',
    'playing',
    'progress',
    'ratechange',
    'seeked',
    'seeking',
    'stalled',
    'suspend',
    'timeupdate',
    'volumechange',
    'waiting',
  ];
  readonly playerEvents: readonly string[] = [
    'destroy',
    'trackchange',
    'listshow',
    'listhide',
    'listadd',
    'listremove',
    'listswitch',
    'listclear',
    'noticeshow',
    'noticehide',
    'lrcshow',
    'lrchide',
  ];

  on<K extends keyof EventMap>(name: K, callback: (value: EventMap[K]) => void) {
    if (!this.type(name) || typeof callback !== 'function') return () => {};
    const listeners = this.listeners.get(name) ?? new Set<(data: unknown) => void>();
    this.listeners.set(name, listeners);
    // Each bucket is keyed by the same event name used by trigger().
    const entry = (data: unknown) => callback(data as EventMap[K]);
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
    };
  }

  trigger<K extends keyof EventMap>(
    name: K,
    ...args: EventMap[K] extends void ? [] : [EventMap[K]]
  ) {
    for (const listener of Array.from(this.listeners.get(name) ?? [])) listener(args[0]);
  }

  clear() {
    this.listeners.clear();
  }

  type(name: string) {
    if (this.playerEvents.includes(name)) return 'player';
    if (this.audioEvents.some((event) => event === name)) return 'audio';
    console.error(`Unknown event name: ${name}`);
    return null;
  }
}

export default Events;
