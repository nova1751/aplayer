import type Template from './template.js';

class Bar {
    private readonly elements: Pick<Template, 'volume' | 'played' | 'loaded'>;
    constructor (template: Template) {
        this.elements = template;
    }

    /**
     * Update progress
     *
     * @param {String} type - Point out which bar it is
     * @param {Number} percentage
     * @param {String} direction - Point out the direction of this bar, Should be height or width
     */
    set (type: keyof Bar['elements'], percentage: number, direction: 'width' | 'height') {
        percentage = Number.isFinite(percentage) ? Math.max(percentage, 0) : 0;
        percentage = Math.min(percentage, 1);
        this.elements[type].style[direction] = percentage * 100 + '%';
    }

    get (type: keyof Bar['elements'], direction: 'width' | 'height') {
        return parseFloat(this.elements[type].style[direction]) / 100;
    }
}

export default Bar;