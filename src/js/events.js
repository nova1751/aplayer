class Events {
    constructor () {
        this.events = {};

        this.audioEvents = [
            'abort', 'canplay', 'canplaythrough', 'durationchange', 'emptied', 'ended', 'error',
            'loadeddata', 'loadedmetadata', 'loadstart', 'mozaudioavailable', 'pause', 'play',
            'playing', 'progress', 'ratechange', 'seeked', 'seeking', 'stalled', 'suspend',
            'timeupdate', 'volumechange', 'waiting'
        ];
        this.playerEvents = [
            'destroy', 'trackchange',
            'listshow', 'listhide', 'listadd', 'listremove', 'listswitch', 'listclear',
            'noticeshow', 'noticehide',
            'lrcshow', 'lrchide',
        ];
    }

    on (name, callback) {
        if (this.type(name) && typeof callback === 'function') {
            if (!this.events[name]) {
                this.events[name] = [];
            }
            // Each subscription owns its listener, including repeated callbacks.
            const entry = (data) => callback(data);
            this.events[name].push(entry);
            return () => {
                const listeners = this.events[name];
                const index = listeners?.indexOf(entry) ?? -1;
                if (index !== -1) listeners.splice(index, 1);
            };
        }
    }

    trigger (name, data) {
        // A consumer may unsubscribe while handling this event.
        this.events[name]?.slice().forEach((listener) => listener(data));
    }

    clear () {
        this.events = {};
    }

    type (name) {
        if (this.playerEvents.indexOf(name) !== -1) {
            return 'player';
        }
        else if (this.audioEvents.indexOf(name) !== -1) {
            return 'audio';
        }

        console.error(`Unknown event name: ${name}`);
        return null;
    }
}

export default Events;
