export function normalizeTracks(input = []) {
    const tracks = Array.isArray(input) ? input : [input];
    return tracks.map(track => ({
        ...track,
        name: track.name || track.title || 'Audio name',
        artist: track.artist || track.author || 'Audio artist',
        cover: track.cover || track.pic,
        type: track.type || 'normal',
    }));
}

export default function handleOptions(input = {}) {
    const options = {
        container: input.element || document.querySelector('.aplayer'),
        mini: input.narrow || input.fixed || false,
        fixed: false,
        autoplay: false,
        gapless: false,
        mutex: true,
        lrcType: input.showlrc || input.lrc || 0,
        preload: 'auto',
        theme: '#b7daff',
        loop: 'all',
        order: 'list',
        volume: 0.7,
        listFolded: Boolean(input.fixed),
        listMaxHeight: input.listmaxheight || '250px',
        storageName: 'aplayer-setting',
        ...input,
        audio: normalizeTracks(input.audio ?? input.music),
    };
    if (!options.container) throw new TypeError('APlayer requires a container element.');
    if (options.audio.length <= 1 && options.loop === 'one') options.loop = 'all';
    return options;
}
