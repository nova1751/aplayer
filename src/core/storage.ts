import type APlayer from './player';

class Storage {
  private readonly storageName: string;
  private data: { volume: number };
  constructor(player: APlayer) {
    this.storageName = player.options.storageName;
    this.data = { volume: player.options.volume };
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageName) || 'null');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.data = saved;
    } catch {
      // Storage can be blocked or contain data left by an older integration.
    }
    if (!Number.isFinite(this.data.volume)) this.data.volume = player.options.volume;
  }

  get(key: 'volume') {
    return this.data[key];
  }

  /** Update the in-memory value after another player sharing this key writes to localStorage. */
  sync(key: 'volume', value: number) {
    this.data[key] = value;
  }

  set(key: 'volume', value: number) {
    this.data[key] = value;
    try {
      localStorage.setItem(this.storageName, JSON.stringify(this.data));
    } catch {
      // The current instance keeps working with its in-memory preferences.
    }
  }
}

export default Storage;
