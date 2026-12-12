import type APlayer from './player';
import { cancelPendingMediaSessionSeek, refreshMediaSessionNextArtwork } from './media-session';
import utils from './utils';
import Icons from './icons';

interface DragHandlers {
  canStart?: () => boolean;
  start?: (cancel: () => void) => void;
  move: (event: PointerEvent) => void;
  /** Also runs when the browser takes over the gesture; only a release commits the value. */
  end: (event: PointerEvent, released: boolean) => void;
}

class Controller {
  private readonly listeners: AbortController;

  constructor(private readonly player: APlayer) {
    // A drag can outlive the element when a router unmounts the player.
    this.listeners = new AbortController();

    this.bindFocusIndicators();
    this.initPlayButton();
    this.initPlayBar();
    this.initOrderButton();
    this.initLoopButton();
    this.initMenuButton();
    if (!utils.isMobile) {
      this.initVolumeButton();
    }
    this.initMiniSwitcher();
    this.initSkipButton();
    this.initLrcButton();
  }

  destroy() {
    this.listeners.abort();
  }

  private bindFocusIndicators() {
    const root = this.player.container;
    const marker = 'data-aplayer-pointer-focus';
    let restore: Element | null = null;
    const options = { capture: true, signal: this.listeners.signal };
    root.addEventListener(
      'focusin',
      ({ target }) => {
        if (
          target instanceof Element &&
          (target === restore || !target.matches(':focus-visible'))
        ) {
          target.setAttribute(marker, '');
        }
        restore = null;
      },
      options,
    );
    root.addEventListener(
      'pointerdown',
      ({ target, button, isPrimary }) => {
        // Pressing an already focused control produces no new focusin event.
        const el = root.ownerDocument.activeElement;
        if (
          button === 0 &&
          isPrimary &&
          target instanceof Node &&
          el &&
          root.contains(el) &&
          el.contains(target)
        ) {
          el.setAttribute(marker, '');
        }
      },
      options,
    );
    root.addEventListener(
      'focusout',
      ({ target, relatedTarget }) => {
        if (!(target instanceof Element)) return;
        restore =
          !relatedTarget && !root.ownerDocument.hasFocus() && target.hasAttribute(marker)
            ? target
            : null;
        target.removeAttribute(marker);
      },
      options,
    );
    root.addEventListener(
      'keydown',
      ({ target, key, ctrlKey, altKey, metaKey }) => {
        // Media keys and browser shortcuts can change :focus-visible without
        // moving focus. Show the ring again when the user operates the control.
        if (
          target instanceof Element &&
          !ctrlKey &&
          !altKey &&
          !metaKey &&
          /^(Tab|Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down)|Enter| )$/.test(key)
        ) {
          target.removeAttribute(marker);
        }
      },
      options,
    );
    this.listeners.signal.addEventListener('abort', () => root.removeAttribute(marker), {
      once: true,
    });
  }

  private bindDrag(target: HTMLElement, { canStart, start, move, end }: DragHandlers) {
    let active: AbortController | undefined;
    target.addEventListener('pointerdown', (down) => {
      if (active || !down.isPrimary || down.button !== 0) return;
      if (canStart && !canStart()) return;
      const drag = new AbortController();
      active = drag;
      const { signal } = drag;
      this.listeners.signal.addEventListener('abort', () => drag.abort(), { signal });
      const releaseCapture = () => {
        try {
          if (target.hasPointerCapture?.(down.pointerId)) {
            target.releasePointerCapture(down.pointerId);
          }
        } catch {
          /* Capture already released. */
        }
      };
      const finish = (event: PointerEvent) => {
        if (event.pointerId !== down.pointerId) return;
        drag.abort();
        active = undefined;
        releaseCapture();
        end(event, event.type === 'pointerup');
      };
      const cancel = () => {
        if (active !== drag) return;
        drag.abort();
        active = undefined;
        releaseCapture();
        end(down, false);
      };
      try {
        target.setPointerCapture?.(down.pointerId);
      } catch {
        /* Synthetic or unsupported pointer capture. */
      }
      start?.(cancel);
      document.addEventListener(
        'pointermove',
        (event) => {
          if (event.pointerId === down.pointerId) move(event);
        },
        { signal },
      );
      document.addEventListener('pointerup', finish, { signal });
      document.addEventListener('pointercancel', finish, { signal });
      target.addEventListener(
        'lostpointercapture',
        (event) => {
          if (event.pointerId === down.pointerId) cancel();
        },
        { signal },
      );
    });
  }

  initPlayButton() {
    this.player.template.pic.addEventListener('click', () => {
      this.player.toggle();
    });
  }

  initPlayBar() {
    const bar = this.player.template.barWrap;
    const fraction = (event: PointerEvent) => {
      const rect = bar.getBoundingClientRect();
      return rect.width ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0;
    };
    bar.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const duration = this.player.duration;
      if (!Number.isFinite(duration) || duration <= 0) return;
      const time = this.player.audio.currentTime;
      let target: number;
      switch (event.key) {
        case 'Home':
          target = 0;
          break;
        case 'End':
          target = duration;
          break;
        case 'ArrowRight':
        case 'ArrowUp':
          target = time + 5;
          break;
        case 'ArrowLeft':
        case 'ArrowDown':
          target = time - 5;
          break;
        default:
          return;
      }
      event.preventDefault();
      this.player.seek(target);
    });

    const hasFiniteDuration = () => {
      const d = this.player.duration;
      return Number.isFinite(d) && d > 0;
    };
    const preview = (time: number) => {
      const { player } = this;
      const d = player.duration;
      const safeTime = Number.isFinite(time) ? time : 0;
      const ratio = Number.isFinite(d) && d > 0 ? safeTime / d : 0;
      player.bar.set('played', ratio, 'width');
      player.lrc?.update(safeTime);
      player.template.ptime.textContent = utils.secondToTime(safeTime);
      player.template.updateSeekPosition(safeTime, d);
    };
    let unbindSwitch: (() => void)[] = [];
    let activeCancel: (() => void) | undefined;
    const clearDragWatchers = () => {
      for (const off of unbindSwitch) off();
      unbindSwitch = [];
      activeCancel = undefined;
    };
    this.bindDrag(bar, {
      canStart: hasFiniteDuration,
      start: (cancel) => {
        activeCancel = cancel;
        cancelPendingMediaSessionSeek(this.player, true);
        this.player.disableTimeupdate = true;
        unbindSwitch = [
          this.player.on('listswitch', cancel),
          this.player.on('listclear', cancel),
          this.player.on('durationchange', () => {
            if (!hasFiniteDuration()) cancel();
          }),
        ];
      },
      move: (event) => {
        if (!hasFiniteDuration()) {
          activeCancel?.();
          return;
        }
        preview(fraction(event) * this.player.duration);
      },
      end: (event, released) => {
        clearDragWatchers();
        this.player.disableTimeupdate = false;
        if (released && hasFiniteDuration()) {
          this.player.seek(fraction(event) * this.player.duration);
        } else {
          preview(this.player.audio.currentTime);
        }
      },
    });
  }

  initVolumeButton() {
    this.player.template.volumeButton.addEventListener('click', () => {
      if (this.player.audio.muted) {
        this.player.audio.muted = false;
        this.player.switchVolumeIcon();
        this.player.bar.set('volume', this.player.volume(), 'height');
      } else {
        this.player.audio.muted = true;
        this.player.switchVolumeIcon();
        this.player.bar.set('volume', 0, 'height');
      }
    });

    const { volumeBar, volumeBarWrap } = this.player.template;
    const setVolume = (event: PointerEvent) => {
      const rect = volumeBar.getBoundingClientRect();
      if (rect.height) this.player.volume(1 - (event.clientY - rect.top) / rect.height);
    };
    this.bindDrag(volumeBarWrap, {
      start: () => volumeBarWrap.classList.add('aplayer-volume-bar-wrap-active'),
      move: setVolume,
      end: (event, released) => {
        volumeBarWrap.classList.remove('aplayer-volume-bar-wrap-active');
        if (released) setVolume(event);
      },
    });
  }

  initOrderButton() {
    this.player.template.order.addEventListener('click', () => {
      if (this.player.options.order === 'list') {
        this.player.options.order = 'random';
        this.player.template.order.innerHTML = Icons.orderRandom;
      } else if (this.player.options.order === 'random') {
        this.player.options.order = 'list';
        this.player.template.order.innerHTML = Icons.orderList;
      }
      this.player.template.order.setAttribute(
        'aria-pressed',
        String(this.player.options.order === 'random'),
      );
      this.player.albumAudio?.refreshNext();
      refreshMediaSessionNextArtwork(this.player);
    });
  }

  initLoopButton() {
    this.player.template.loop.addEventListener('click', () => {
      if (this.player.list.audios.length > 1) {
        if (this.player.options.loop === 'one') {
          this.player.options.loop = 'none';
          this.player.template.loop.innerHTML = Icons.loopNone;
        } else if (this.player.options.loop === 'none') {
          this.player.options.loop = 'all';
          this.player.template.loop.innerHTML = Icons.loopAll;
        } else if (this.player.options.loop === 'all') {
          this.player.options.loop = 'one';
          this.player.template.loop.innerHTML = Icons.loopOne;
        }
      } else {
        if (this.player.options.loop === 'one' || this.player.options.loop === 'all') {
          this.player.options.loop = 'none';
          this.player.template.loop.innerHTML = Icons.loopNone;
        } else if (this.player.options.loop === 'none') {
          this.player.options.loop = 'all';
          this.player.template.loop.innerHTML = Icons.loopAll;
        }
      }
      this.player.template.loop.setAttribute('aria-label', `Repeat: ${this.player.options.loop}`);
      this.player.albumAudio?.refreshNext();
      refreshMediaSessionNextArtwork(this.player);
    });
  }

  initMenuButton() {
    this.player.template.menu.addEventListener('click', () => {
      this.player.list.toggle();
    });
  }

  initMiniSwitcher() {
    this.player.template.miniSwitcher.addEventListener('click', () => {
      this.player.setMode(this.player.mode === 'mini' ? 'normal' : 'mini');
    });
  }

  initSkipButton() {
    this.player.template.skipBackButton.addEventListener('click', () => {
      this.player.skipBack();
    });
    this.player.template.skipForwardButton.addEventListener('click', () => {
      this.player.skipForward();
    });
    this.player.template.skipPlayButton.addEventListener('click', () => {
      this.player.toggle();
    });
  }

  initLrcButton() {
    this.player.template.lrcButton.addEventListener('click', () => {
      this.player.lrc?.toggle();
    });
  }
}

export default Controller;
