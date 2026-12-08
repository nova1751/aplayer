const isMobile = /mobile/i.test(globalThis.navigator?.userAgent || '');

const utils = {

    secondToTime: (second: number) => {
        if (second === Infinity) return 'LIVE';
        if (!Number.isFinite(second)) return '00:00';
        const add0 = (num: number) => String(num).padStart(2, '0');
        const hour = Math.floor(second / 3600);
        const min = Math.floor((second - hour * 3600) / 60);
        const sec = Math.floor(second - hour * 3600 - min * 60);
        return (hour > 0 ? [hour, min, sec] : [min, sec]).map(add0).join(':');
    },

    isMobile: isMobile,

    nameMap: isMobile
        ? { dragStart: 'touchstart', dragMove: 'touchmove', dragEnd: 'touchend' } as const
        : { dragStart: 'mousedown', dragMove: 'mousemove', dragEnd: 'mouseup' } as const,

    /**
     * get random order, using Fisher–Yates shuffle
     */
    randomOrder: (length: number) => {
        function shuffle (arr: number[]) {
            for (let i = arr.length - 1; i >= 0; i--) {
                const randomIndex = Math.floor(Math.random() * (i + 1));
                const itemAtIndex = arr[randomIndex];
                arr[randomIndex] = arr[i];
                arr[i] = itemAtIndex;
            }
            return arr;
        }
        return shuffle(Array.from({ length }, (_, index) => index));
    }
};

export default utils;