const DEFAULT_OVERSCAN = 6;
const MAX_CACHE = 240;
const instances = new Set();
let cleanupObserver = null;

function ensureCleanupObserver() {
    if (cleanupObserver || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    cleanupObserver = new MutationObserver(() => {
        for (const instance of [...instances]) {
            if (!instance.list.isConnected) instance.destroy();
        }
        if (!instances.size) {
            cleanupObserver.disconnect();
            cleanupObserver = null;
        }
    });
    cleanupObserver.observe(document.documentElement, { childList: true, subtree: true });
}

export class VirtualList {
    constructor(options = {}) {
        this.list = options.list || options.node || document.createElement('div');
        this.scrollContainer = options.scrollContainer || this.list.closest('[class*="scroll"], .content-area') || document.getElementById('content-area') || this.list.parentElement;
        this.items = [];
        this.renderItem = options.renderItem;
        this.getKey = options.getKey || ((item, index) => String(item?.id ?? index));
        this.overscan = options.overscan ?? DEFAULT_OVERSCAN;
        this.maxCache = options.maxCache || MAX_CACHE;
        this.cache = new Map();
        this.cols = 1;
        this.rowHeight = options.rowHeight || 52;
        this.gapX = 0;
        this.gapY = 0;
        this.colWidth = 0;
        this.totalRows = 0;
        this.startRow = -1;
        this.endRow = -1;
        this.locked = false;
        this.expanded = false;
        this.destroyed = false;
        this._raf = null;
        this._probe = null;
        this.getSong = options.getSong || ((item) => item?.song ?? item);
        this.getIndex = options.getIndex || ((item, index) => index);
        this._naturalDisplay = this.list.style.display;
        this._naturalPosition = this.list.style.position;
        this._naturalMinHeight = this.list.style.minHeight;
        this._onScroll = () => this.schedule(false);
        this._onResize = () => { this.measure(); this.schedule(true); };
        this._measureObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(this._onResize) : null;
        if (this.scrollContainer) this.scrollContainer.addEventListener('scroll', this._onScroll, { passive: true });
        if (this._measureObserver) this._measureObserver.observe(this.list);
        instances.add(this);
        ensureCleanupObserver();
    }

    update(items) {
        if (this.destroyed) return;
        if (this.locked) {
            this._pendingItems = Array.isArray(items) ? items : [];
            return;
        }
        this.items = Array.isArray(items) ? items : [];
        this.measure();
        this.schedule(true);
    }

    refresh() {
        if (!this.destroyed) this.schedule(true);
    }

    lock() { this.locked = true; }

    unlock() {
        this.locked = false;
        this.expanded = false;
        this.items = this._pendingItems || this.items;
        this._pendingItems = null;
        this.measure();
        this.schedule(true);
    }

    expandAll() {
        if (this.destroyed || this.expanded) return;
        this.measure();
        this.expanded = true;
        this.locked = true;
        this.list.style.display = this._naturalDisplay || '';
        this.list.style.position = this._naturalPosition || '';
        this.list.style.minHeight = this._naturalMinHeight || '';
        this.render(true);
    }

    collapseAll() {
        this.expanded = false;
        this.locked = false;
        this.items = this._pendingItems || this.items;
        this._pendingItems = null;
        this.measure();
        this.schedule(true);
    }

    scrollToIndex(index) {
        if (!this.items.length) return;
        const i = Math.max(0, Math.min(this.items.length - 1, Number(index) || 0));
        const rowTop = this.offsetTop + Math.floor(i / this.cols) * (this.rowHeight + this.gapY);
        const listTop = this.list.getBoundingClientRect().top;
        const containerTop = this.scrollContainer?.getBoundingClientRect().top || 0;
        const y = rowTop + listTop - containerTop;
        if (this.scrollContainer) this.scrollContainer.scrollTop = Math.max(0, this.scrollContainer.scrollTop + y - this.rowHeight * this.overscan);
        this.schedule(true);
    }

    getSelectionMetrics() {
        const out = [];
        const spanY = this.rowHeight + this.gapY;
        const spanX = this.colWidth + this.gapX;
        for (let i = 0; i < this.items.length; i++) {
            const row = Math.floor(i / this.cols);
            const col = i % this.cols;
            out.push({
                top: this.offsetTop + row * spanY,
                bottom: this.offsetTop + row * spanY + this.rowHeight,
                left: col * spanX,
                right: col * spanX + this.colWidth,
                index: this.getIndex(this.items[i], i),
                song: this.getSong(this.items[i], i),
                row: this.cache.get(this.getKey(this.items[i], i)) || null,
            });
        }
        return out;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        if (this._raf) cancelAnimationFrame(this._raf);
        if (this.scrollContainer) this.scrollContainer.removeEventListener('scroll', this._onScroll);
        if (this._measureObserver) this._measureObserver.disconnect();
        this.cache.clear();
        if (this.list.__virtualList === this) delete this.list.__virtualList;
        instances.delete(this);
    }

    measure() {
        if (this.destroyed) return;
        const style = getComputedStyle(this.list);
        const rect = this.list.getBoundingClientRect();
        const cols = String(style.gridTemplateColumns || '').split(' ').filter(Boolean);
        const measuredCols = cols.length > 0 && cols[0] !== 'none' ? cols.length : 0;
        if (measuredCols) this.cols = measuredCols;
        this.gapX = parseFloat(style.columnGap || style.gap || 0) || 0;
        this.gapY = parseFloat(style.rowGap || style.gap || 0) || 0;
        this.colWidth = measuredCols
            ? (this.cols > 1 ? (rect.width - this.gapX * (this.cols - 1)) / this.cols : rect.width)
            : (this.colWidth || rect.width);
        this.offsetTop = 0;
        for (const child of this.list.children) {
            if (!child.classList.contains('song-row')) {
                const cr = child.getBoundingClientRect();
                const lr = this.list.getBoundingClientRect();
                this.offsetTop = Math.max(this.offsetTop, cr.bottom - lr.top);
            }
        }
        let sample = this.list.querySelector('.song-row');
        if (!sample && this.renderItem && this.items.length) {
            sample = this.renderItem(this.items[0], 0);
            if (sample) {
                sample.classList.add('song-row');
                sample.style.visibility = 'hidden';
                sample.style.position = 'absolute';
                sample.style.left = '0';
                sample.style.top = '0';
                if (this.colWidth > 0) sample.style.width = this.colWidth + 'px';
                this.list.appendChild(sample);
                this._probe = sample;
            }
        }
        if (sample) {
            const r = sample.getBoundingClientRect();
            if (r.height > 0) this.rowHeight = r.height;
            if (!this.colWidth && r.width > 0) this.colWidth = r.width;
        }
        if (this._probe) {
            this._probe.remove();
            this._probe = null;
        }
    }

    schedule(force) {
        if (this.destroyed || (this.locked && !this.expanded)) return;
        if (this._raf) return;
        this._raf = requestAnimationFrame(() => {
            this._raf = null;
            this.render(force);
        });
    }

    range() {
        if (this.expanded || !this.scrollContainer) return { start: 0, end: this.items.length };
        const listRect = this.list.getBoundingClientRect();
        const viewRect = this.scrollContainer.getBoundingClientRect();
        const top = Math.max(0, viewRect.top - listRect.top);
        const bottom = top + this.scrollContainer.clientHeight;
        const span = Math.max(1, this.rowHeight + this.gapY);
        return {
            start: Math.max(0, Math.floor(Math.max(0, top - this.offsetTop) / span) - this.overscan * 2) * this.cols,
            end: Math.min(this.items.length, (Math.ceil(Math.max(0, bottom - this.offsetTop) / span) + this.overscan * 2) * this.cols),
        };
    }

    render(force = false) {
        if (this.destroyed) return;
        if (this.expanded) {
            this.list.style.display = this._naturalDisplay || '';
            this.list.style.position = this._naturalPosition || '';
            this.list.style.minHeight = this._naturalMinHeight || '';
            for (const child of [...this.list.children]) {
                if (child.classList.contains('song-row')) child.remove();
            }
            const frag = document.createDocumentFragment();
            for (let i = 0; i < this.items.length; i++) {
                const item = this.items[i];
                const key = this.getKey(item, i);
                let row = this.cache.get(key);
                if (!row) {
                    row = this.renderItem(item, i);
                    if (!row) continue;
                    this.cache.set(key, row);
                }
                row.style.position = '';
                row.style.left = '';
                row.style.top = '';
                row.style.width = '';
                row.style.margin = '';
                row.dataset.index = String(this.getIndex(item, i));
                row.__song = this.getSong(item, i);
                frag.appendChild(row);
            }
            this.list.appendChild(frag);
            return;
        }
        const { start, end } = this.range();
        const firstRow = Math.floor(start / this.cols);
        const lastRow = Math.ceil(end / this.cols);
        if (!force && firstRow === this.startRow && lastRow === this.endRow) return;
        this.startRow = firstRow;
        this.endRow = lastRow;
        const keep = new Set();
        for (let i = start; i < end; i++) keep.add(this.getKey(this.items[i], i));
        for (const [key, el] of this.cache) if (!keep.has(key) && this.cache.size > this.maxCache) this.cache.delete(key);
        const spanY = this.rowHeight + this.gapY;
        const total = this.totalRows = Math.ceil(this.items.length / this.cols);
        this.list.style.position = 'relative';
        if (!this.expanded) {
            if (this._naturalDisplay) this.list.style.display = this._naturalDisplay;
            this.list.style.minHeight = Math.max(0, this.offsetTop + total * spanY - this.gapY) + 'px';
        }
        for (const child of [...this.list.children]) {
            if (child.classList.contains('song-row')) child.remove();
        }
        const frag = document.createDocumentFragment();
        for (let i = start; i < end; i++) {
            const item = this.items[i];
            if (!item) continue;
            const key = this.getKey(item, i);
            let row = this.cache.get(key);
            if (!row) {
                row = this.renderItem(item, i);
                if (!row) continue;
                this.cache.set(key, row);
            }
            row.classList.add('song-row');
            const song = this.getSong(item, i);
            const selected = Array.isArray(item?.selected) ? item.selected.some((entry) => entry && entry.id === song?.id) : false;
            row.classList.toggle('is-selected', selected);
            row.dataset.index = String(this.getIndex(item, i));
            if (song && song.id != null) row.dataset.id = String(song.id);
            row.__song = song;
            if (!this.expanded) {
                row.style.position = 'absolute';
                row.style.left = ((i % this.cols) * (this.colWidth + this.gapX)) + 'px';
                row.style.top = (this.offsetTop + Math.floor(i / this.cols) * spanY) + 'px';
                row.style.width = this.colWidth + 'px';
                row.style.margin = '0';
            } else {
                row.style.position = '';
                row.style.left = '';
                row.style.top = '';
                row.style.width = '';
                row.style.margin = '';
            }
            frag.appendChild(row);
        }
        const header = [...this.list.children].filter((n) => !n.classList.contains('song-row'));
        if (header.length) this.list.appendChild(frag); else this.list.replaceChildren(frag);
    }
}

export function mountVirtualSongs(list, items, renderItem, options = {}) {
    if (!list) return null;
    if (list.__virtualList) list.__virtualList.destroy();
    const instance = new VirtualList({ ...options, list, items, renderItem });
    list.__virtualList = instance;
    instance.update(items);
    return instance;
}

export function createVirtualList(options) {
    const instance = new VirtualList(options);
    if (options.node && options.items) instance.update(options.items);
    return instance;
}
