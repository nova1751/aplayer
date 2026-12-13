import type Template from './template';

class Bar {
  private readonly elements: Pick<Template, 'volume' | 'played' | 'loaded'>;
  private readonly extraLoaded: HTMLDivElement[] = [];
  constructor(template: Template) {
    this.elements = template;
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
      this.clearExtraLoaded();
      this.elements.loaded.style.left = '';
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
      this.clearExtraLoaded();
      this.elements.loaded.style.left = '';
      this.elements.loaded.style.width = '0%';
      return;
    }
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
        parent.insertBefore(el, anchor.nextSibling);
        this.extraLoaded.push(el);
      }
      const [start, end] = normalized[i + 1];
      el.style.left = `${start * 100}%`;
      el.style.width = `${(end - start) * 100}%`;
      anchor = el;
    }
  }

  private clearExtraLoaded() {
    while (this.extraLoaded.length > 0) {
      this.extraLoaded.pop()?.remove();
    }
  }

  get(type: keyof Bar['elements'], direction: 'width' | 'height') {
    return parseFloat(this.elements[type].style[direction]) / 100;
  }
}

export default Bar;
