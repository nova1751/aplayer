class Storage {
    constructor (player) {
        this.storageName = player.options.storageName;
        this.data = {};
        try {
            const saved = JSON.parse(localStorage.getItem(this.storageName));
            if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.data = saved;
        } catch {
            // Storage can be blocked or contain data left by an older integration.
        }
        if (!Number.isFinite(this.data.volume)) this.data.volume = player.options.volume;
    }

    get (key) {
        return this.data[key];
    }

    set (key, value) {
        this.data[key] = value;
        try {
            localStorage.setItem(this.storageName, JSON.stringify(this.data));
        } catch {
            // The current instance keeps working with its in-memory preferences.
        }
    }
}

export default Storage;
