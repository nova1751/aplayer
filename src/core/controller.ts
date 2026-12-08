import type APlayer from './player.js';
type DragEvent = MouseEvent | TouchEvent;
import utils from './utils.js';
import Icons from './icons.js';

class Controller {
    private readonly listeners: AbortController;

    constructor (private readonly player: APlayer) {
        // A drag can outlive the element when a router unmounts the player.
        this.listeners = new AbortController();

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

    destroy () {
        this.listeners.abort();
    }

    initPlayButton () {
        this.player.template.pic.addEventListener('click', () => {
            this.player.toggle();
        });
    }

    initPlayBar () {
        const bar = this.player.template.barWrap;
        const fraction = (event: DragEvent) => {
            const x = 'changedTouches' in event ? event.changedTouches[0].clientX : event.clientX;
            const rect = bar.getBoundingClientRect();
            return rect.width ? Math.min(1, Math.max(0, (x - rect.left) / rect.width)) : 0;
        };
        bar.addEventListener('keydown', (event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const duration = this.player.duration;
            if (!Number.isFinite(duration) || duration <= 0) return;
            const time = this.player.audio.currentTime;
            let target;
            switch (event.key) {
                case 'Home': target = 0; break;
                case 'End': target = duration; break;
                case 'ArrowRight': case 'ArrowUp': target = time + 5; break;
                case 'ArrowLeft': case 'ArrowDown': target = time - 5; break;
                default: return;
            }
            event.preventDefault();
            this.player.seek(target);
        });

        const thumbMove = (event: DragEvent) => {
            const percentage = fraction(event);
            const time = percentage * this.player.duration;
            this.player.bar.set('played', percentage, 'width');
            this.player.lrc && this.player.lrc.update(time);
            this.player.template.ptime.textContent = utils.secondToTime(time);
            this.player.template.updateSeekPosition(time, this.player.duration);
        };

        const thumbUp = (e: DragEvent) => {
            document.removeEventListener(utils.nameMap.dragEnd, thumbUp);
            document.removeEventListener(utils.nameMap.dragMove, thumbMove);
            this.player.seek(fraction(e) * this.player.duration);
            this.player.disableTimeupdate = false;
        };

        this.player.template.barWrap.addEventListener(utils.nameMap.dragStart, () => {
            this.player.disableTimeupdate = true;
            document.addEventListener(utils.nameMap.dragMove, thumbMove, { signal: this.listeners.signal });
            document.addEventListener(utils.nameMap.dragEnd, thumbUp, { signal: this.listeners.signal });
        });
    }

    initVolumeButton () {
        this.player.template.volumeButton.addEventListener('click', () => {
            if (this.player.audio.muted) {
                this.player.audio.muted = false;
                this.player.switchVolumeIcon();
                this.player.bar.set('volume', this.player.volume(), 'height');
            }
            else {
                this.player.audio.muted = true;
                this.player.switchVolumeIcon();
                this.player.bar.set('volume', 0, 'height');
            }
        });

        const thumbMove = (e: DragEvent) => {
            const y = 'changedTouches' in e ? e.changedTouches[0].clientY : e.clientY;
            const rect = this.player.template.volumeBar.getBoundingClientRect();
            if (rect.height) this.player.volume(1 - (y - rect.top) / rect.height);
        };

        const thumbUp = (e: DragEvent) => {
            this.player.template.volumeBarWrap.classList.remove('aplayer-volume-bar-wrap-active');
            document.removeEventListener(utils.nameMap.dragEnd, thumbUp);
            document.removeEventListener(utils.nameMap.dragMove, thumbMove);
            thumbMove(e);
        };

        this.player.template.volumeBarWrap.addEventListener(utils.nameMap.dragStart, () => {
            this.player.template.volumeBarWrap.classList.add('aplayer-volume-bar-wrap-active');
            document.addEventListener(utils.nameMap.dragMove, thumbMove, { signal: this.listeners.signal });
            document.addEventListener(utils.nameMap.dragEnd, thumbUp, { signal: this.listeners.signal });
        });
    }

    initOrderButton () {
        this.player.template.order.addEventListener('click', () => {
            if (this.player.options.order === 'list') {
                this.player.options.order = 'random';
                this.player.template.order.innerHTML = Icons.orderRandom;
            }
            else if (this.player.options.order === 'random') {
                this.player.options.order = 'list';
                this.player.template.order.innerHTML = Icons.orderList;
            }
            this.player.albumAudio?.refreshNext();
        });
    }

    initLoopButton () {
        this.player.template.loop.addEventListener('click', () => {
            if (this.player.list.audios.length > 1) {
                if (this.player.options.loop === 'one') {
                    this.player.options.loop = 'none';
                    this.player.template.loop.innerHTML = Icons.loopNone;
                }
                else if (this.player.options.loop === 'none') {
                    this.player.options.loop = 'all';
                    this.player.template.loop.innerHTML = Icons.loopAll;
                }
                else if (this.player.options.loop === 'all') {
                    this.player.options.loop = 'one';
                    this.player.template.loop.innerHTML = Icons.loopOne;
                }
            }
            else {
                if (this.player.options.loop === 'one' || this.player.options.loop === 'all') {
                    this.player.options.loop = 'none';
                    this.player.template.loop.innerHTML = Icons.loopNone;
                }
                else if (this.player.options.loop === 'none') {
                    this.player.options.loop = 'all';
                    this.player.template.loop.innerHTML = Icons.loopAll;
                }
            }
            this.player.albumAudio?.refreshNext();
        });
    }

    initMenuButton () {
        this.player.template.menu.addEventListener('click', () => {
            this.player.list.toggle();
        });
    }

    initMiniSwitcher () {
        this.player.template.miniSwitcher.addEventListener('click', () => {
            this.player.setMode(this.player.mode === 'mini' ? 'normal' : 'mini');
        });
    }

    initSkipButton () {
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

    initLrcButton () {
        this.player.template.lrcButton.addEventListener('click', () => {
            if (this.player.template.lrcButton.classList.contains('aplayer-icon-lrc-inactivity')) {
                this.player.template.lrcButton.classList.remove('aplayer-icon-lrc-inactivity');
                this.player.lrc && this.player.lrc.show();
            }
            else {
                this.player.template.lrcButton.classList.add('aplayer-icon-lrc-inactivity');
                this.player.lrc && this.player.lrc.hide();
            }
        });
    }
}

export default Controller;