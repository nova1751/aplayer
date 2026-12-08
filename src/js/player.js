import { AlbumAudio } from './album-audio.ts';

import utils from './utils';
import Icons from './icons';
import handleOption from './options';
import Template from './template';
import Bar from './bar';
import Storage from './storage';
import Lrc from './lrc';
import Controller from './controller';
import Events from './events';
import List from './list';

const instances = new Set();
const playerClasses = ['aplayer', 'aplayer-withlrc', 'aplayer-withlist', 'aplayer-mobile',
    'aplayer-arrow', 'aplayer-fixed', 'aplayer-narrow', 'aplayer-loading'];

class APlayer {

    /**
     * APlayer constructor function
     *
     * @param {Object} options - See README
     * @constructor
     */
    constructor (options) {
        this.options = handleOption(options);
        this.container = this.options.container;
        this.paused = true;
        this.originalClasses = new Set(this.container.classList);
        this.mediaListeners = new AbortController();
        this.playRevision = 0;
        this.mode = 'normal';

        this.randomOrder = utils.randomOrder(this.options.audio.length);

        this.container.classList.add('aplayer');
        if (this.options.lrcType && !this.options.fixed) {
            this.container.classList.add('aplayer-withlrc');
        }
        if (this.options.audio.length > 1) {
            this.container.classList.add('aplayer-withlist');
        }
        if (utils.isMobile) {
            this.container.classList.add('aplayer-mobile');
        }
        this.arrow = this.container.offsetWidth <= 300;
        if (this.arrow) {
            this.container.classList.add('aplayer-arrow');
        }

        // save lrc
        if (this.options.lrcType === 2 || this.options.lrcType === true) {
            const lrcEle = this.container.getElementsByClassName('aplayer-lrc-content');
            for (let i = 0; i < lrcEle.length; i++) {
                if (this.options.audio[i]) {
                    this.options.audio[i].lrc = lrcEle[i].textContent;
                }
            }
        }

        this.template = new Template({
            container: this.container,
            options: this.options,
        });

        if (this.options.fixed) {
            this.container.classList.add('aplayer-fixed');
            this.template.body.style.width = this.template.body.offsetWidth - 18 + 'px';
        }
        if (this.options.mini) {
            this.setMode('mini');
            this.template.info.style.display = 'block';
        }
        if (this.template.info.offsetWidth < 200) {
            this.template.time.classList.add('aplayer-time-narrow');
        }

        if (this.options.lrcType) {
            this.lrc = new Lrc({
                container: this.template.lrc,
                async: this.options.lrcType === 3,
                player: this,
            });
        }
        this.events = new Events();
        this.storage = new Storage(this);
        this.bar = new Bar(this.template);
        this.controller = new Controller(this);
        this.list = new List(this);

        this.initAudio();
        this.bindEvents();
        if (this.options.order === 'random') {
            this.list.switch(this.randomOrder[0]);
        }
        else {
            this.list.switch(0);
        }

        // autoplay
        instances.add(this);
        if (this.options.autoplay) {
            this.play();
        }

    }

    initAudio () {
        this.nativeAudio = document.createElement('audio');
        this.nativeAudio.preload = this.options.preload;
        this.audio = this.nativeAudio;
        if (this.options.gapless && window.AudioContext) {
            this.albumAudio = new AlbumAudio(() => this.nextAlbumUrl(), this.events.audioEvents, this.options.gapless.sampleRate);
        }
        for (const media of [this.nativeAudio, this.albumAudio].filter(Boolean)) {
            for (const name of this.events.audioEvents) {
                media.addEventListener(name, (event) => {
                    if (this.audio === media && !this.destroyed) this.events.trigger(name, event);
                }, { signal: this.mediaListeners.signal });
            }
        }

        this.volume(this.storage.get('volume'), true);
    }

    bindEvents () {
        this.on('play', () => {
            if (this.paused) {
                this.setUIPlaying();
            }
        });

        this.on('pause', () => {
            if (!this.paused) {
                this.setUIPaused();
            }
        });

        this.on('waiting', () => this.container.classList.toggle('aplayer-loading', !this.paused));
        for (const event of ['playing', 'emptied', 'error']) {
            this.on(event, () => this.container.classList.remove('aplayer-loading'));
        }

        this.on('timeupdate', () => {
            if (!this.disableTimeupdate) {
                this.bar.set('played', this.audio.currentTime / this.duration, 'width');
                this.template.updateSeekPosition(this.audio.currentTime, this.duration);
                this.lrc && this.lrc.update();
                const currentTime = utils.secondToTime(this.audio.currentTime);
                if (this.template.ptime.innerHTML !== currentTime) {
                    this.template.ptime.innerHTML = currentTime;
                }
            }
        });

        // show audio time: the metadata has loaded or changed
        this.on('durationchange', () => {
            this.template.updateSeekPosition(this.audio.currentTime, this.duration);
            this.template.dtime.textContent = utils.secondToTime(this.duration);
        });

        // show audio loaded bar: to inform interested parties of progress downloading the media
        this.on('progress', () => {
            const percentage = this.audio.buffered.length ? this.audio.buffered.end(this.audio.buffered.length - 1) / this.duration : 0;
            this.bar.set('loaded', percentage, 'width');
        });

        // audio download error: an error occurs
        let skipTime;
        this.on('error', () => {
            clearTimeout(skipTime);
            if (this.list.audios.length > 1) {
                this.notice('An audio error has occurred, player will skip forward in 2 seconds.');
                skipTime = setTimeout(() => {
                    this.skipForward();
                }, 2000);
            }
            else if (this.list.audios.length === 1) {
                this.notice('An audio error has occurred.');
            }
        });
        this.on('destroy', () => clearTimeout(skipTime));
        for (const event of ['listswitch', 'listclear']) this.on(event, () => clearTimeout(skipTime));

        this.on('ended', () => {
            if (!this.list.audios.length) return;
            const successor = this.successorIndex();
            if (successor === null) {
                this.pause();
                this.list.switch(this.nextIndex());
            } else {
                this.list.switch(successor);
                if (this.paused) this.play();
            }
        });
    }

    // Audio preloading and playlist advancement must agree on the next track.
    successorIndex () {
        const { index, audios } = this.list;
        if (!audios.length) return null;
        if (this.options.loop === 'one') return index;
        const last = this.options.order === 'list' ? audios.length - 1 : this.randomOrder[this.randomOrder.length - 1];
        if (this.options.loop === 'none' && index === last) return null;
        return this.nextIndex();
    }

    isAlbumFile (track) {
        return track && typeof track.url === 'string' && track.url.length > 0
            && (!track.type || track.type === 'normal' || track.type === 'auto')
            && !/\.m3u8(?:[?#]|$)/i.test(track.url)
            && !this.options.customAudioType?.[track.type];
    }

    nextAlbumUrl () {
        const successor = this.successorIndex();
        if (successor === null) return;
        const track = this.list.audios[successor];
        if (this.isAlbumFile(track)) return track.url;
    }

    cancelCustomSource () {
        this.customRequest?.abort();
        this.customRequest = null;
        this.customReady = null;
    }

    loadCustom (handler, track) {
        if (this.nativeAudio.hasAttribute('src')) {
            this.nativeAudio.removeAttribute('src');
            this.nativeAudio.load();
        }
        const request = this.customRequest = new AbortController();
        const fail = (error) => {
            if (request.signal.aborted) return;
            this.events.trigger('error', new Event('error'));
            console.warn(error);
        };
        try {
            const result = handler(this.nativeAudio, track, this, request.signal);
            if (result && typeof result.then === 'function') {
                const ready = Promise.resolve(result);
                this.customReady = ready;
                ready.then(() => {
                    if (!request.signal.aborted) this.customReady = null;
                }, fail);
            }
        } catch (error) {
            fail(error);
        }
    }

    setAudio (audio) {
        ++this.playRevision;
        this.cancelCustomSource();
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
        const media = this.albumAudio && this.isAlbumFile(audio) ? this.albumAudio : this.nativeAudio;
        if (media !== this.audio) {
            const previous = this.audio;
            this.audio = media;
            media.volume = previous.volume;
            media.muted = previous.muted;
            previous.pause();
            if (previous === this.nativeAudio) {
                previous.removeAttribute('src');
                previous.load();
            } else {
                previous.src = '';
            }
        }
        if (media === this.albumAudio) {
            media.src = audio.url;
            if (!this.paused) this.play();
            return;
        }

        let type = audio.type;
        if (this.options.customAudioType && this.options.customAudioType[type]) {
            if (typeof this.options.customAudioType[type] === 'function') {
                this.loadCustom(this.options.customAudioType[type], audio);
            }
            else {
                console.error(`Illegal customType: ${type}`);
            }
        }
        else {
            if (!type || type === 'auto' || (type === 'normal' && /\.m3u8(?:[?#]|$)/i.test(audio.url))) {
                if (/m3u8(#|\?|$)/i.exec(audio.url)) {
                    type = 'hls';
                }
                else {
                    type = 'normal';
                }
            }
            if (type === 'hls') {
                if (window.Hls?.isSupported()) {
                    this.hls = new window.Hls();
                    this.hls.loadSource(audio.url);
                    this.hls.attachMedia(this.audio);
                }
                else if (this.audio.canPlayType('application/x-mpegURL') || this.audio.canPlayType('application/vnd.apple.mpegURL')) {
                    this.audio.src = audio.url;
                }
                else {
                    this.notice('Error: HLS is not supported.');
                }
            }
            else if (type === 'normal') {
                this.audio.src = audio.url;
            }
        }
        this.seek(0);

        if (!this.paused) this.play();
    }

    theme (color = this.list.audios[this.list.index]?.theme || this.options.theme, index = this.list.index, isReset = true) {
        if (isReset) {
            this.list.audios[index] && (this.list.audios[index].theme = color);
        }
        this.template.listCurs[index] && (this.template.listCurs[index].style.backgroundColor = color);
        if (index === this.list.index) {
            this.template.pic.style.backgroundColor = color;
            this.template.played.style.background = color;
            this.template.thumb.style.background = color;
            this.template.volume.style.background = color;
        }
    }

    seek (time) {
        if (!Number.isFinite(time)) return;
        time = Math.max(time, 0);
        time = Math.min(time, this.duration);
        this.audio.currentTime = time;
        this.template.updateSeekPosition(time, this.duration);
        this.bar.set('played', time / this.duration, 'width');
        this.template.ptime.innerHTML = utils.secondToTime(time);
    }

    get currentTrack () {
        return this.list.audios[this.list.index] ?? null;
    }

    get duration () {
        return isNaN(this.audio.duration) ? 0 : this.audio.duration;
    }

    setUIPlaying () {
        if (this.paused) {
            this.paused = false;
            this.template.setPlaybackButton(true);
        }

        if (this.options.mutex) {
            for (const player of instances) {
                if (player !== this) player.pause();
            }
        }
    }

    play () {
        if (this.destroyed || !this.list.audios.length) return;
        const revision = ++this.playRevision;
        this.setUIPlaying();
        const failed = (error) => {
            if (this.playRevision !== revision) return;
            this.setUIPaused();
            if (error.name !== 'AbortError') console.warn(error);
        };
        try {
            if (this.customReady) {
                this.customReady.then(() => {
                    if (this.playRevision === revision) return this.audio.play();
                }).catch(failed);
            } else {
                this.audio.play()?.catch(failed);
            }
        } catch (error) {
            failed(error);
        }
    }

    setUIPaused () {
        if (!this.paused) {
            this.paused = true;

            this.template.setPlaybackButton(false);
        }

        this.container.classList.remove('aplayer-loading');
    }

    pause () {
        ++this.playRevision;
        this.setUIPaused();
        this.audio.pause();
    }

    switchVolumeIcon () {
        if (this.volume() >= 0.95) {
            this.template.volumeButton.innerHTML = Icons.volumeUp;
        }
        else if (this.volume() > 0) {
            this.template.volumeButton.innerHTML = Icons.volumeDown;
        }
        else {
            this.template.volumeButton.innerHTML = Icons.volumeOff;
        }
    }

    /**
     * Set volume
     */
    volume (percentage, nostorage) {
        percentage = parseFloat(percentage);
        if (!isNaN(percentage)) {
            percentage = Math.max(percentage, 0);
            percentage = Math.min(percentage, 1);
            this.bar.set('volume', percentage, 'height');
            if (!nostorage) {
                this.storage.set('volume', percentage);
            }

            this.audio.volume = percentage;
            if (this.audio.muted) {
                this.audio.muted = false;
            }

            this.switchVolumeIcon();
        }

        return this.audio.muted ? 0 : this.audio.volume;
    }

    /**
     * bind events
     */
    on (name, callback) {
        return this.events.on(name, callback);
    }

    /**
     * toggle between play and pause
     */
    toggle () {
        if (this.template.button.classList.contains('aplayer-play')) {
            this.play();
        }
        else if (this.template.button.classList.contains('aplayer-pause')) {
            this.pause();
        }
    }

    // abandoned
    switchAudio (index) {
        this.list.switch(index);
    }

    // abandoned
    addAudio (audios) {
        this.list.add(audios);
    }

    // abandoned
    removeAudio (index) {
        this.list.remove(index);
    }

    /**
     * destroy this player
     */
    destroy () {
        if (this.destroyed) return;
        this.destroyed = true;
        instances.delete(this);
        this.mediaListeners.abort();
        this.cancelCustomSource();
        this.lrc?.clear();
        this.pause();
        this.container.innerHTML = '';
        this.hls?.destroy();
        this.albumAudio?.destroy();
        this.nativeAudio.removeAttribute('src');
        this.nativeAudio.load();
        clearTimeout(this.noticeTime);
        this.controller.destroy();
        for (const name of playerClasses) this.container.classList.toggle(name, this.originalClasses.has(name));
        this.events.trigger('destroy');
        this.events.clear();
    }

    setMode (mode = 'normal') {
        this.mode = mode;
        if (mode === 'mini') {
            this.container.classList.add('aplayer-narrow');
        }
        else if (mode === 'normal') {
            this.container.classList.remove('aplayer-narrow');
        }
    }

    notice (text, time = 2000, opacity = 0.8) {
        this.template.notice.textContent = text;
        this.template.notice.style.opacity = opacity;
        if (this.noticeTime) {
            clearTimeout(this.noticeTime);
        }
        this.events.trigger('noticeshow', {
            text: text,
        });
        if (time) {
            this.noticeTime = setTimeout(() => {
                this.template.notice.style.opacity = 0;
                this.events.trigger('noticehide');
            }, time);
        }
    }

    prevIndex () {
        if (this.list.audios.length > 1) {
            if (this.options.order === 'list') {
                return this.list.index - 1 < 0 ? this.list.audios.length - 1 : this.list.index - 1;
            }
            else if (this.options.order === 'random') {
                const index = this.randomOrder.indexOf(this.list.index);
                if (index === 0) {
                    return this.randomOrder[this.randomOrder.length - 1];
                }
                else {
                    return this.randomOrder[index - 1];
                }
            }
        }
        else {
            return 0;
        }
    }

    nextIndex () {
        if (this.list.audios.length > 1) {
            if (this.options.order === 'list') {
                return (this.list.index + 1) % this.list.audios.length;
            }
            else if (this.options.order === 'random') {
                const index = this.randomOrder.indexOf(this.list.index);
                if (index === this.randomOrder.length - 1) {
                    return this.randomOrder[0];
                }
                else {
                    return this.randomOrder[index + 1];
                }
            }
        }
        else {
            return 0;
        }
    }

    skipBack () {
        this.list.switch(this.prevIndex());
    }

    skipForward () {
        this.list.switch(this.nextIndex());
    }

    static get version () {
        /* global APLAYER_VERSION */
        return APLAYER_VERSION;
    }
}

export default APlayer;
