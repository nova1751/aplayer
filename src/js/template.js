import Icons from './icons';
import utils from './utils';
import playerMarkup from '../template/player.html';

class Template {
    constructor (options) {
        this.container = options.container;
        this.options = options.options;
        this.init();
    }

    updateSeekPosition (time, duration) {
        const maximum = Number.isFinite(duration) ? duration : 0;
        const position = Number.isFinite(time) ? Math.min(time, maximum) : 0;
        this.barWrap.setAttribute('aria-valuemax', String(maximum));
        this.barWrap.setAttribute('aria-valuenow', String(position));
        this.barWrap.setAttribute('aria-valuetext', utils.secondToTime(position) + ' / ' + utils.secondToTime(maximum));
    }

    setPlaybackButton (playing) {
        const icon = playing ? Icons.pause : Icons.play;
        for (const button of [this.button, this.skipPlayButton]) {
            button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
            button.innerHTML = icon;
        }
        this.button.classList.toggle('aplayer-pause', playing);
        this.button.classList.toggle('aplayer-play', !playing);
    }

    init () {
        this.container.innerHTML = playerMarkup;

        this.lrc = this.container.querySelector('.aplayer-lrc-contents');
        this.lrcWrap = this.container.querySelector('.aplayer-lrc');
        this.ptime = this.container.querySelector('.aplayer-ptime');
        this.info = this.container.querySelector('.aplayer-info');
        this.time = this.container.querySelector('.aplayer-time');
        this.barWrap = this.container.querySelector('.aplayer-bar-wrap');
        this.button = this.container.querySelector('.aplayer-button');
        this.body = this.container.querySelector('.aplayer-body');
        this.list = this.container.querySelector('.aplayer-list');
        this.listOl = this.container.querySelector('.aplayer-list ol');
        this.listCurs = this.container.querySelectorAll('.aplayer-list-cur');
        this.played = this.container.querySelector('.aplayer-played');
        this.loaded = this.container.querySelector('.aplayer-loaded');
        this.thumb = this.container.querySelector('.aplayer-thumb');
        this.volume = this.container.querySelector('.aplayer-volume');
        this.volumeBar = this.container.querySelector('.aplayer-volume-bar');
        this.volumeButton = this.container.querySelector('.aplayer-volume-wrap > button');
        this.volumeBarWrap = this.container.querySelector('.aplayer-volume-bar-wrap');
        this.loop = this.container.querySelector('.aplayer-icon-loop');
        this.order = this.container.querySelector('.aplayer-icon-order');
        this.menu = this.container.querySelector('.aplayer-icon-menu');
        this.pic = this.container.querySelector('.aplayer-pic');
        this.title = this.container.querySelector('.aplayer-title');
        this.author = this.container.querySelector('.aplayer-author');
        this.dtime = this.container.querySelector('.aplayer-dtime');
        this.notice = this.container.querySelector('.aplayer-notice');
        this.miniSwitcher = this.container.querySelector('.aplayer-miniswitcher');
        this.skipBackButton = this.container.querySelector('.aplayer-icon-back');
        this.skipForwardButton = this.container.querySelector('.aplayer-icon-forward');
        this.skipPlayButton = this.container.querySelector('.aplayer-icon-play');
        this.lrcButton = this.container.querySelector('.aplayer-icon-lrc');

        for (const element of this.container.querySelectorAll('[data-icon]')) {
            element.innerHTML = Icons[element.dataset.icon];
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

    appendTracks (tracks) {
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
            marker.style.backgroundColor = track.theme || this.options.theme;
            number.textContent = String(start + index + 1);
            title.textContent = track.name;
            author.textContent = track.artist;
            fragment.append(row);
        });
        this.listOl.append(fragment);
        this.listCurs = this.listOl.querySelectorAll('.aplayer-list-cur');
    }
}

export default Template;
