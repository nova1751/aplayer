import type { PlayerOptions, NormalizedTrack } from '../types.js';
import Icons from './icons.js';
import utils from './utils.js';
import playerMarkup from '../template/player.html';

class Template {
    readonly lrc;
    readonly lrcWrap;
    readonly ptime;
    readonly info;
    readonly time;
    readonly barWrap;
    readonly button;
    readonly body;
    readonly list;
    readonly listOl;
    readonly played;
    readonly loaded;
    readonly thumb;
    readonly volume;
    readonly volumeBar;
    readonly volumeButton;
    readonly volumeBarWrap;
    readonly loop;
    readonly order;
    readonly menu;
    readonly pic;
    readonly title;
    readonly author;
    readonly dtime;
    readonly notice;
    readonly miniSwitcher;
    readonly skipBackButton;
    readonly skipForwardButton;
    readonly skipPlayButton;
    readonly lrcButton;
    listCurs: readonly HTMLElement[] = [];

    constructor (readonly container: HTMLElement, readonly options: PlayerOptions) {
        this.container.innerHTML = playerMarkup;

        this.lrc = this.container.querySelector<HTMLElement>('.aplayer-lrc-contents')!;
        this.lrcWrap = this.container.querySelector<HTMLElement>('.aplayer-lrc')!;
        this.ptime = this.container.querySelector<HTMLElement>('.aplayer-ptime')!;
        this.info = this.container.querySelector<HTMLElement>('.aplayer-info')!;
        this.time = this.container.querySelector<HTMLElement>('.aplayer-time')!;
        this.barWrap = this.container.querySelector<HTMLElement>('.aplayer-bar-wrap')!;
        this.button = this.container.querySelector<HTMLElement>('.aplayer-button')!;
        this.body = this.container.querySelector<HTMLElement>('.aplayer-body')!;
        this.list = this.container.querySelector<HTMLElement>('.aplayer-list')!;
        this.listOl = this.container.querySelector<HTMLOListElement>('.aplayer-list ol')!;
        this.played = this.container.querySelector<HTMLElement>('.aplayer-played')!;
        this.loaded = this.container.querySelector<HTMLElement>('.aplayer-loaded')!;
        this.thumb = this.container.querySelector<HTMLElement>('.aplayer-thumb')!;
        this.volume = this.container.querySelector<HTMLElement>('.aplayer-volume')!;
        this.volumeBar = this.container.querySelector<HTMLElement>('.aplayer-volume-bar')!;
        this.volumeButton = this.container.querySelector<HTMLElement>('.aplayer-volume-wrap > button')!;
        this.volumeBarWrap = this.container.querySelector<HTMLElement>('.aplayer-volume-bar-wrap')!;
        this.loop = this.container.querySelector<HTMLElement>('.aplayer-icon-loop')!;
        this.order = this.container.querySelector<HTMLElement>('.aplayer-icon-order')!;
        this.menu = this.container.querySelector<HTMLElement>('.aplayer-icon-menu')!;
        this.pic = this.container.querySelector<HTMLElement>('.aplayer-pic')!;
        this.title = this.container.querySelector<HTMLElement>('.aplayer-title')!;
        this.author = this.container.querySelector<HTMLElement>('.aplayer-author')!;
        this.dtime = this.container.querySelector<HTMLElement>('.aplayer-dtime')!;
        this.notice = this.container.querySelector<HTMLElement>('.aplayer-notice')!;
        this.miniSwitcher = this.container.querySelector<HTMLElement>('.aplayer-miniswitcher')!;
        this.skipBackButton = this.container.querySelector<HTMLElement>('.aplayer-icon-back')!;
        this.skipForwardButton = this.container.querySelector<HTMLElement>('.aplayer-icon-forward')!;
        this.skipPlayButton = this.container.querySelector<HTMLElement>('.aplayer-icon-play')!;
        this.lrcButton = this.container.querySelector<HTMLElement>('.aplayer-icon-lrc')!;

        for (const element of this.container.querySelectorAll<HTMLElement>('[data-icon]')) {
            element.innerHTML = Icons[element.dataset.icon as keyof typeof Icons];
        }
        this.order.innerHTML = this.options.order === 'random' ? Icons.orderRandom : Icons.orderList;
        this.loop.innerHTML = { one: Icons.loopOne, all: Icons.loopAll, none: Icons.loopNone }[this.options.loop];
        if (this.options.fixed) {
            this.body.before(this.list);
            this.body.after(this.lrcWrap);
            this.info.style.display = 'none';
        }
        this.list.classList.toggle('aplayer-list-hide', Boolean(this.options.listFolded));
        this.list.style.maxHeight = this.listOl.style.maxHeight = this.options.listMaxHeight || '';
        this.pic.style.backgroundColor = this.options.theme;
        for (const element of [this.played, this.thumb, this.volume]) element.style.background = this.options.theme;
        this.appendTracks(this.options.audio);
    }

    updateSeekPosition (time: number, duration: number) {
        const maximum = Number.isFinite(duration) ? duration : 0;
        const position = Number.isFinite(time) ? Math.min(time, maximum) : 0;
        this.barWrap.setAttribute('aria-valuemax', String(maximum));
        this.barWrap.setAttribute('aria-valuenow', String(position));
        this.barWrap.setAttribute('aria-valuetext', utils.secondToTime(position) + ' / ' + utils.secondToTime(maximum));
    }

    setPlaybackButton (playing: boolean) {
        const icon = playing ? Icons.pause : Icons.play;
        for (const button of [this.button, this.skipPlayButton]) {
            button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
            button.innerHTML = icon;
        }
        this.button.classList.toggle('aplayer-pause', playing);
        this.button.classList.toggle('aplayer-play', !playing);
    }

    appendTracks (tracks: readonly NormalizedTrack[]) {
        const fragment = document.createDocumentFragment();
        const start = this.listOl.children.length;
        tracks.forEach((track, index) => {
            const row = document.createElement('li');
            for (const field of ['cur', 'index', 'title', 'author']) {
                const span = document.createElement('span');
                span.className = 'aplayer-list-' + field;
                row.append(span);
            }
            const [marker, number, title, author] = row.children;
            (marker as HTMLElement).style.backgroundColor = track.theme || this.options.theme;
            number.textContent = String(start + index + 1);
            title.textContent = track.name;
            author.textContent = track.artist;
            fragment.append(row);
        });
        this.listOl.append(fragment);
        this.listCurs = Array.from(this.listOl.querySelectorAll<HTMLElement>('.aplayer-list-cur'));
    }
}

export default Template;
