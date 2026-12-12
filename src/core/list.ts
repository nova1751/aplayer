import type APlayer from './player';
import type { Track, NormalizedTrack } from '../types';
import { refreshMediaSessionNextArtwork } from './media-session';
import { normalizeTracks } from './options';
import utils from './utils';

class List {
  index: number;
  audios: NormalizedTrack[];
  private scrollRevision = 0;
  constructor(private readonly player: APlayer) {
    this.index = 0;
    this.audios = this.player.options.audio;

    this.bindEvents();
  }

  bindEvents() {
    const list = this.player.template.listOl;
    list.addEventListener('keydown', (event) => {
      const button = event.target;
      if (!(button instanceof HTMLButtonElement)) return;
      const row = button.closest('li');
      if (!row || row.parentElement !== list) return;
      const index = Array.prototype.indexOf.call(list.children, row);
      const targets: Record<string, number> = {
        ArrowDown: Math.min(list.children.length - 1, index + 1),
        ArrowUp: Math.max(0, index - 1),
        Home: 0,
        End: list.children.length - 1,
      };
      const target = targets[event.key];
      if (typeof target !== 'number') return;
      event.preventDefault();
      list.children[target]?.querySelector('button')?.focus();
    });
    this.player.template.list.addEventListener('click', (e) => {
      const row = e.target instanceof Element ? e.target.closest('li') : null;
      if (!row || row.parentElement !== list) return;
      const audioIndex = Array.prototype.indexOf.call(list.children, row);
      if (audioIndex !== this.index) {
        this.switch(audioIndex);
        this.player.play();
      } else {
        this.player.toggle();
      }
    });
  }

  scrollToCurrentTrack(animate: boolean) {
    const { list, listOl } = this.player.template;
    const active = listOl.children[this.index];
    if (!active || list.classList.contains('aplayer-list-hide')) return;
    const top = listOl.getBoundingClientRect().top + listOl.clientTop;
    const rect = active.getBoundingClientRect();
    const offset =
      rect.top < top ? rect.top - top : Math.max(0, rect.bottom - top - listOl.clientHeight);
    const target = listOl.scrollTop + offset;
    const revision = ++this.scrollRevision;
    const smooth =
      animate && offset && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    listOl.scrollTo({ top: target, behavior: smooth ? 'smooth' : 'instant' });
    if (animate && !offset)
      requestAnimationFrame(() => {
        if (this.scrollRevision === revision && listOl.scrollTop !== target) {
          listOl.scrollTo({ top: target, behavior: 'instant' });
        }
      });
  }

  show() {
    this.player.events.trigger('listshow');
    this.player.template.list.classList.remove('aplayer-list-hide');
    this.player.template.list.inert = false;
    this.player.template.list.setAttribute('aria-hidden', 'false');
    this.player.template.menu.setAttribute('aria-expanded', 'true');
    this.scrollToCurrentTrack(false);
  }

  hide() {
    this.player.events.trigger('listhide');
    this.player.template.list.classList.add('aplayer-list-hide');
    if (this.player.template.list.contains(document.activeElement))
      this.player.template.menu.focus();
    this.player.template.list.inert = true;
    this.player.template.list.setAttribute('aria-hidden', 'true');
    this.player.template.menu.setAttribute('aria-expanded', 'false');
  }

  toggle() {
    if (!this.player.template.list.classList.contains('aplayer-list-hide')) {
      this.hide();
    } else {
      this.show();
    }
  }

  add(input: Track | readonly Track[]) {
    this.player.events.trigger('listadd', {
      audios: input,
    });

    const audios = normalizeTracks(input);
    if (!audios.length) return;
    const prevLength = this.audios.length;
    const wasSingle = !(prevLength > 1);
    const wasEmpty = prevLength === 0;

    this.player.template.appendTracks(audios);
    this.audios.push(...audios);

    if (wasSingle && this.audios.length > 1) {
      this.player.container.classList.add('aplayer-withlist');
    }

    if (wasEmpty) {
      this.player.randomOrder = utils.randomOrder(this.audios.length);
      if (this.player.options.order === 'random') {
        this.switch(this.player.randomOrder[0]);
      } else {
        this.switch(0);
      }
    } else {
      const addedIndices = Array.from({ length: audios.length }, (_, i) => prevLength + i);
      const currentPos = this.player.randomOrder.indexOf(this.index);
      const prefix =
        currentPos >= 0
          ? this.player.randomOrder.slice(0, currentPos + 1)
          : this.player.randomOrder;
      const suffix =
        currentPos >= 0
          ? [...this.player.randomOrder.slice(currentPos + 1), ...addedIndices]
          : [...addedIndices];
      const shuffledSuffix = utils.randomOrder(suffix.length).map((i) => suffix[i]);
      this.player.randomOrder = [...prefix, ...shuffledSuffix];
    }
    this.player.albumAudio?.refreshNext();
    refreshMediaSessionNextArtwork(this.player);
  }

  remove(index: number) {
    this.player.events.trigger('listremove', {
      index: index,
    });
    if (this.audios[index]) {
      if (this.audios.length > 1) {
        const list = this.player.container.querySelectorAll('.aplayer-list li');
        list[index].remove();
        this.player.template.listCurs = Array.from(
          this.player.template.listOl.querySelectorAll<HTMLElement>('.aplayer-list-cur'),
        );

        this.audios.splice(index, 1);
        this.player.randomOrder = this.player.randomOrder
          .filter((i) => i !== index)
          .map((i) => (i > index ? i - 1 : i));

        if (index === this.index) {
          if (this.audios[index]) {
            this.switch(index);
          } else {
            this.switch(index - 1);
          }
        }
        if (this.index > index) {
          this.index--;
          this.notifyTrackChange();
        }

        for (let i = index; i < list.length; i++) {
          list[i].getElementsByClassName('aplayer-list-index')[0].textContent = String(i);
        }
        this.player.template.syncListIndexWidth();
        if (this.audios.length === 1) {
          this.player.container.classList.remove('aplayer-withlist');
        }
      } else {
        this.clear();
      }
    }
    this.player.albumAudio?.refreshNext();
    refreshMediaSessionNextArtwork(this.player);
  }

  switch(index: number) {
    this.player.events.trigger('listswitch', {
      index: index,
    });

    if (typeof index !== 'undefined' && this.audios[index]) {
      this.index = index;

      const audio = this.audios[this.index];

      // set html
      this.player.template.pic.style.backgroundImage = audio.cover
        ? `url(${JSON.stringify(audio.cover)})`
        : '';
      this.player.theme(
        this.audios[this.index].theme || this.player.options.theme,
        this.index,
        false,
      );
      this.player.template.title.textContent = audio.name;
      this.player.template.author.textContent = audio.artist ? ` - ${audio.artist}` : '';

      const light = this.player.container.getElementsByClassName('aplayer-list-light')[0];
      if (light) {
        light.classList.remove('aplayer-list-light');
        const previous = light.querySelector('button');
        if (previous) {
          previous.tabIndex = -1;
          previous.removeAttribute('aria-current');
        }
      }
      const row = this.player.template.listOl.children[this.index];
      row.classList.add('aplayer-list-light');
      const button = row.querySelector('button');
      if (button) {
        button.tabIndex = 0;
        button.setAttribute('aria-current', 'true');
      }

      this.scrollToCurrentTrack(true);

      this.player.setAudio(audio);

      this.player.lrc?.switch(this.index);
      this.player.lrc?.update(0);

      this.player.template.dtime.textContent = utils.secondToTime(this.player.duration);
      this.notifyTrackChange();
    }
  }

  notifyTrackChange() {
    const track = this.player.currentTrack;
    this.player.events.trigger(
      'trackchange',
      track ? { index: this.index, track } : { index: null, track: null },
    );
  }

  clear() {
    this.player.events.trigger('listclear');
    this.index = 0;
    this.player.container.classList.remove('aplayer-withlist');
    this.player.pause();
    this.player.cancelCustomSource();
    this.audios.length = 0;
    this.player.randomOrder = [];
    this.player.lrc?.clear();
    if (this.player.hls) {
      this.player.hls.destroy();
      this.player.hls = null;
    }
    if (this.player.audio === this.player.nativeAudio) {
      this.player.clearNativeSource();
    } else {
      this.player.audio.src = '';
    }
    this.player.template.listOl.replaceChildren();
    this.player.template.listCurs = [];
    this.player.template.syncListIndexWidth();
    this.player.bar.set('played', 0, 'width');
    this.player.template.updateSeekPosition(0, 0);
    this.player.template.ptime.textContent = utils.secondToTime(0);
    this.player.template.pic.style.backgroundImage = '';
    this.player.theme(this.player.options.theme, this.index, false);
    this.player.template.title.innerHTML = 'No audio';
    this.player.template.author.innerHTML = '';
    this.player.bar.set('loaded', 0, 'width');
    this.player.template.dtime.textContent = utils.secondToTime(0);
    this.notifyTrackChange();
  }
}

export default List;
