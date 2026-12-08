import type APlayer from './player.js';
import type { Track } from '../types.js';
type Cue = [time: number, text: string];

class Lrc {
    readonly container: HTMLElement;
    readonly async: boolean;
    private readonly player: APlayer;
    private cache = new WeakMap<Track, { source: string; cues: Cue[] }>();
    private request?: AbortController;
    current: Cue[] = [];
    index = -1;

    constructor ({ container, async, player }: { container: HTMLElement; async: boolean; player: APlayer }) {
        this.container = container;
        this.async = async;
        this.player = player;
    }

    show () {
        this.player.events.trigger('lrcshow');
        this.player.template.lrcWrap.classList.remove('aplayer-lrc-hide');
    }

    hide () {
        this.player.events.trigger('lrchide');
        this.player.template.lrcWrap.classList.add('aplayer-lrc-hide');
    }

    toggle () {
        if (this.player.template.lrcWrap.classList.contains('aplayer-lrc-hide')) this.show();
        else this.hide();
    }

    update (time = this.player.audio.currentTime) {
        if (!this.current.length) return;
        // A seek can cross many lines. Pick the last cue at or before the clock.
        let low = 0;
        let high = this.current.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.current[mid][0] <= time) low = mid + 1;
            else high = mid;
        }
        const index = Math.max(0, low - 1);
        if (index === this.index) return;
        this.container.children[this.index]?.classList.remove('aplayer-lrc-current');
        this.index = index;
        this.container.children[index]?.classList.add('aplayer-lrc-current');
        this.container.style.transform = `translateY(${-index * 16}px)`;
    }

    render (cues: Cue[]) {
        const fragment = document.createDocumentFragment();
        for (const [, text] of cues) {
            const line = document.createElement('p');
            line.textContent = text;
            fragment.append(line);
        }
        this.current = cues;
        this.index = -1;
        this.container.replaceChildren(fragment);
        this.container.style.transform = 'translateY(0)';
        this.update();
    }

    switch (index: number) {
        this.request?.abort();
        const track = this.player.list.audios[index];
        const source = track?.lrc;
        if (!source) {
            this.render([[0, 'Not available']]);
            return;
        }
        const cached = this.cache.get(track);
        if (cached?.source === source) {
            this.render(cached.cues);
        } else if (this.async) {
            this.render([[0, 'Loading']]);
            this.request = new AbortController();
            void this.load(track, source, this.request.signal);
        } else {
            const cues = this.parse(source);
            this.cache.set(track, { source, cues });
            this.render(cues);
        }
    }

    private async load (track: Track, source: string, signal: AbortSignal) {
        try {
            const response = await fetch(source, { signal });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const text = await response.text();
            if (signal.aborted) return;
            const cues = this.parse(text);
            this.cache.set(track, { source, cues });
            this.render(cues);
        } catch (error) {
            if (signal.aborted) return;
            this.player.notice('LRC file request failed: ' + (error instanceof Error ? error.message : String(error)));
            this.render([[0, 'Not available']]);
        }
    }

    parse (source: string) {
        const cues: Cue[] = [];
        const offset = Number(source.match(/\[offset:\s*([+-]?\d+)\s*\]/i)?.[1] || 0) / 1000;
        const lines = source.replace(/([^\]\n])(?=\[\d{1,3}:\d{2})/g, '$1\n').split(/\r?\n/);
        for (const line of lines) {
            const stamp = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
            const text = line.replace(stamp, '').replace(/<\d{1,3}:\d{2}(?:\.\d{1,3})?>/g, '').trim();
            if (!text) continue;
            for (const [, minutes, seconds, fraction] of line.matchAll(stamp)) {
                const time = Number(minutes) * 60 + Number(seconds) + Number('0.' + (fraction || '0'));
                cues.push([Math.max(0, time - offset), text]);
            }
        }
        return cues.sort((a, b) => a[0] - b[0]);
    }

    clear () {
        this.request?.abort();
        this.cache = new WeakMap();
        this.render([]);
    }
}

export default Lrc;
