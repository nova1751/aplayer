import type Template from './template';

class Bar {
  private readonly elements: Pick<Template, 'volume' | 'played' | 'loaded'>;
  private readonly extraLoaded: HTMLDivElement[] = [];
  private prevLoadedRanges: Array<readonly [number, number]> = [];
  constructor(template: Pick<Template, 'volume' | 'played' | 'loaded'>) {
    this.elements = template;
  }

  /**
   * Apply a `.aplayer-loaded` layout change without the CSS `width` transition so track
   * switches, sparse segment splits/merges, `left` jumps, and cache evictions never show
   * backwards-shrinking bars or vanishing right-hand segments.
   */
  private snapLoaded(elements: readonly HTMLElement[], apply: () => void) {
    for (const el of elements) el.style.transition = 'none';
    apply();
    // Flush computed styles so the snapped geometry commits before restoring CSS transitions.
    void this.elements.loaded.offsetWidth;
    for (const el of elements) el.style.transition = '';
  }

  /**
   * Update progress
   *
   * @param {String} type - Point out which bar it is
   * @param {Number} percentage
   * @param {String} direction - Point out the direction of this bar, Should be height or width
   */
  set(type: keyof Bar['elements'], percentage: number, direction: 'width' | 'height') {
    percentage = Number.isFinite(percentage) ? Math.max(percentage, 0) : 0;
    percentage = Math.min(percentage, 1);
    if (type === 'loaded' && direction === 'width') {
      const prev = this.prevLoadedRanges;
      const smooth =
        percentage > 0 && prev.length === 1 && prev[0][0] < 1e-4 && percentage >= prev[0][1] - 1e-4;
      const apply = () => {
        this.clearExtraLoaded();
        this.elements.loaded.style.left = '';
        this.elements.loaded.style.width = `${percentage * 100}%`;
      };
      if (smooth) apply();
      else this.snapLoaded([this.elements.loaded], apply);
      this.prevLoadedRanges = percentage > 0 ? [[0, percentage]] : [];
      return;
    }
    this.elements[type].style[direction] = `${percentage * 100}%`;
  }

  /**
   * Render one or more `[start, end]` buffered intervals (fractions in `[0, 1]`).
   * Uses the primary `.aplayer-loaded` node for the first interval so single-range
   * playback and third-party skins keep the exact same DOM structure.
   */
  setLoadedRanges(ranges: ReadonlyArray<readonly [number, number]>) {
    const normalized: Array<readonly [number, number]> = [];
    for (const [rawStart, rawEnd] of ranges) {
      const start = Number.isFinite(rawStart) ? Math.max(0, Math.min(1, rawStart)) : 0;
      const end = Number.isFinite(rawEnd) ? Math.max(start, Math.min(1, rawEnd)) : start;
      if (end > start) normalized.push([start, end]);
    }
    if (normalized.length === 0) {
      this.snapLoaded([this.elements.loaded], () => {
        this.clearExtraLoaded();
        this.elements.loaded.style.left = '';
        this.elements.loaded.style.width = '0%';
      });
      this.prevLoadedRanges = [];
      return;
    }

    const prev = this.prevLoadedRanges;
    const canAnimate =
      normalized.length === prev.length &&
      normalized.every(([s, e], i) => Math.abs(s - prev[i][0]) < 1e-4 && e >= prev[i][1] - 1e-4);

    const apply = () => {
      const [firstStart, firstEnd] = normalized[0];
      this.elements.loaded.style.left = firstStart > 0 ? `${firstStart * 100}%` : '';
      this.elements.loaded.style.width = `${(firstEnd - firstStart) * 100}%`;

      const extraCount = normalized.length - 1;
      while (this.extraLoaded.length > extraCount) {
        this.extraLoaded.pop()?.remove();
      }
      const parent = this.elements.loaded.parentNode;
      if (!parent) return;
      let anchor: ChildNode = this.elements.loaded;
      for (let i = 0; i < extraCount; i++) {
        let el = this.extraLoaded[i];
        if (!el) {
          el = document.createElement('div');
          el.className = 'aplayer-loaded aplayer-loaded-range';
          if (!canAnimate) el.style.transition = 'none';
          parent.insertBefore(el, anchor.nextSibling);
          this.extraLoaded.push(el);
        }
        const [start, end] = normalized[i + 1];
        el.style.left = `${start * 100}%`;
        el.style.width = `${(end - start) * 100}%`;
        anchor = el;
      }
    };

    if (canAnimate) {
      apply();
    } else {
      const existing = [this.elements.loaded, ...this.extraLoaded];
      for (const el of existing) el.style.transition = 'none';
      apply();
      void this.elements.loaded.offsetWidth;
      this.elements.loaded.style.transition = '';
      for (const el of this.extraLoaded) el.style.transition = '';
    }
    this.prevLoadedRanges = normalized;
  }

  private clearExtraLoaded() {
    while (this.extraLoaded.length > 0) {
      this.extraLoaded.pop()?.remove();
    }
  }

  get(type: keyof Bar['elements'], direction: 'width' | 'height') {
    return (parseFloat(this.elements[type].style[direction]) || 0) / 100;
  }
}

export default Bar;
