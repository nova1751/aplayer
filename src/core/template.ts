import type { PlayerOptions, NormalizedTrack } from '../types';
import Icons from './icons';
import utils from './utils';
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

  constructor(
    readonly container: HTMLElement,
    readonly options: PlayerOptions,
  ) {
    this.container.innerHTML = playerMarkup;
    const required = <T extends HTMLElement = HTMLElement>(selector: string): T => {
      const element = container.querySelector<T>(selector);
      if (!element) throw new Error(`APlayer template is missing ${selector}`);
      return element;
    };

    this.lrc = required('.aplayer-lrc-contents');
    this.lrcWrap = required('.aplayer-lrc');
    this.ptime = required('.aplayer-ptime');
    this.info = required('.aplayer-info');
    this.time = required('.aplayer-time');
    this.barWrap = required('.aplayer-bar-wrap');
    this.button = required('.aplayer-button');
    this.body = required('.aplayer-body');
    this.list = required('.aplayer-list');
    this.listOl = required<HTMLOListElement>('.aplayer-list ol');
    this.played = required('.aplayer-played');
    this.loaded = required('.aplayer-loaded');
    this.thumb = required('.aplayer-thumb');
    this.volume = required('.aplayer-volume');
    this.volumeBar = required('.aplayer-volume-bar');
    this.volumeButton = required('.aplayer-volume-wrap > button');
    this.volumeBarWrap = required('.aplayer-volume-bar-wrap');
    this.loop = required('.aplayer-icon-loop');
    this.order = required('.aplayer-icon-order');
    this.menu = required('.aplayer-icon-menu');
    this.pic = required('.aplayer-pic');
    this.title = required('.aplayer-title');
    this.author = required('.aplayer-author');
    this.dtime = required('.aplayer-dtime');
    this.notice = required('.aplayer-notice');
    this.miniSwitcher = required('.aplayer-miniswitcher');
    this.skipBackButton = required('.aplayer-icon-back');
    this.skipForwardButton = required('.aplayer-icon-forward');
    this.skipPlayButton = required('.aplayer-icon-play');
    this.lrcButton = required('.aplayer-icon-lrc');

    for (const element of this.container.querySelectorAll<HTMLElement>('[data-icon]')) {
      element.innerHTML = Icons[element.dataset.icon as keyof typeof Icons];
    }
    this.order.innerHTML = this.options.order === 'random' ? Icons.orderRandom : Icons.orderList;
    this.loop.innerHTML = { one: Icons.loopOne, all: Icons.loopAll, none: Icons.loopNone }[
      this.options.loop
    ];
    if (this.options.fixed) {
      this.body.before(this.list);
      this.body.after(this.lrcWrap);
    }
    this.list.classList.toggle('aplayer-list-hide', Boolean(this.options.listFolded));
    this.lrcButton.setAttribute('aria-pressed', String(Boolean(this.options.lrcType)));
    this.menu.setAttribute('aria-expanded', String(!this.options.listFolded));
    this.list.inert = Boolean(this.options.listFolded);
    this.list.setAttribute('aria-hidden', String(this.list.inert));
    this.order.setAttribute('aria-pressed', String(this.options.order === 'random'));
    this.loop.setAttribute('aria-label', `Repeat: ${this.options.loop}`);
    this.list.style.maxHeight = this.options.listMaxHeight || '';
    this.listOl.style.maxHeight = this.list.style.maxHeight;
    this.pic.style.backgroundColor = this.options.theme;
    for (const element of [this.played, this.thumb, this.volume])
      element.style.background = this.options.theme;
    this.appendTracks(this.options.audio);
  }

  updateSeekPosition(time: number, duration: number) {
    const maximum = Number.isFinite(duration) ? duration : 0;
    const position = Number.isFinite(time) ? Math.min(time, maximum) : 0;
    this.barWrap.setAttribute('aria-valuemax', String(maximum));
    this.barWrap.setAttribute('aria-valuenow', String(position));
    this.barWrap.setAttribute(
      'aria-valuetext',
      `${utils.secondToTime(position)} / ${utils.secondToTime(maximum)}`,
    );
  }

  setPlaybackButton(playing: boolean) {
    const icon = playing ? Icons.pause : Icons.play;
    for (const button of [this.button, this.skipPlayButton]) {
      button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      button.innerHTML = icon;
    }
    this.button.classList.toggle('aplayer-pause', playing);
    this.button.classList.toggle('aplayer-play', !playing);
  }

  appendTracks(tracks: readonly NormalizedTrack[]) {
    const fragment = document.createDocumentFragment();
    const start = this.listOl.children.length;
    tracks.forEach((track, index) => {
      const row = document.createElement('li');
      for (const field of ['cur', 'index', 'title', 'author']) {
        const span = document.createElement('span');
        span.className = `aplayer-list-${field}`;
        if (field !== 'title') span.setAttribute('aria-hidden', 'true');
        row.append(span);
      }
      const [marker, number, title, author] = row.children;
      (marker as HTMLElement).style.backgroundColor = track.theme || this.options.theme;
      number.textContent = String(start + index + 1);
      author.textContent = track.artist;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'aplayer-list-select';
      button.setAttribute('aria-label', `${track.name} — ${track.artist}`);
      button.tabIndex = -1;
      button.textContent = track.name;
      title.append(button);
      fragment.append(row);
    });
    this.listOl.append(fragment);
    this.listCurs = Array.from(this.listOl.querySelectorAll<HTMLElement>('.aplayer-list-cur'));
    this.syncListIndexWidth();
  }

  syncListIndexWidth() {
    const digits = Math.max(1, String(this.listOl.children.length).length);
    this.listOl.style.setProperty('--aplayer-list-index-width', `${digits}ch`);
  }
}

export default Template;
