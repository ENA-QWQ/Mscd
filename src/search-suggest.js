import { el, clear } from './dom.js';
import { icon } from './components.js';
import { store } from './store.js';

const HISTORY_KEY = 'mscd-search-history';
const HISTORY_MAX = 5;
const PANEL_ID = 'search-suggest-panel';

let historyCache = null;

function loadHistory() {
    const out = [];
    const seen = new Set();
    const push = (keyword, time) => {
        const text = String(keyword || '').trim();
        if (!text) return;
        const lower = text.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        out.push({ keyword: text, time: Number(time) || 0 });
    };
    const pushList = (list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            if (typeof item === 'string') push(item, 0);
            else if (item) push(item.keyword, item.time);
        }
    };
    if (historyCache) pushList(historyCache);
    try {
        pushList(store.get().searchHistory);
    } catch {}
    try {
        const raw = localStorage.getItem(HISTORY_KEY);
        if (raw) pushList(JSON.parse(raw));
    } catch {}
    return out.slice(0, HISTORY_MAX);
}

function saveHistory(list) {
    const trimmed = list.slice(0, HISTORY_MAX);
    historyCache = trimmed;
    try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
    } catch {}
    try {
        const state = store.get();
        state.searchHistory = trimmed;
        store.persist();
    } catch {}
}

export function getSearchHistory() {
    return loadHistory();
}

export function recordSearchHistory(keyword) {
    const text = String(keyword || '').trim();
    if (!text) return;
    const lower = text.toLowerCase();
    const list = loadHistory().filter((item) => item.keyword.toLowerCase() !== lower);
    list.unshift({ keyword: text, time: Date.now() });
    saveHistory(list);
}

export function removeSearchHistory(keyword) {
    const lower = String(keyword || '').trim().toLowerCase();
    if (!lower) return;
    saveHistory(loadHistory().filter((item) => item.keyword.toLowerCase() !== lower));
}

export function clearSearchHistory() {
    saveHistory([]);
}

export function initSearchSuggest({ input, anchor, fetchSuggest, onSelect }) {
    const fallback = { close() {}, pickActive() { return false; }, isOpen() { return false; } };
    if (!input || typeof fetchSuggest !== 'function' || typeof onSelect !== 'function') return fallback;

    const panel = el('div', { class: 'search-suggest', id: PANEL_ID, role: 'listbox' });
    document.body.appendChild(panel);

    input.setAttribute('aria-controls', PANEL_ID);
    input.setAttribute('aria-haspopup', 'listbox');
    input.setAttribute('aria-expanded', 'false');

    const cache = new Map();
    let open = false;
    let activeIndex = -1;
    let entries = [];
    let debounceTimer = null;
    let blurTimer = null;
    let abortController = null;
    let seq = 0;
    let loadingKeyword = '';

    function currentQuery() {
        return String(input.value || '').trim();
    }

    function stopPending() {
        if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        seq += 1;
        if (abortController) {
            abortController.abort();
            abortController = null;
        }
        loadingKeyword = '';
    }

    function close() {
        stopPending();
        open = false;
        activeIndex = -1;
        panel.classList.remove('is-open');
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
    }

    function positionPanel() {
        const rect = (anchor || input).getBoundingClientRect();
        const width = Math.max(160, rect.width);
        let left = rect.left;
        if (left + width > window.innerWidth - 8) {
            left = Math.max(8, window.innerWidth - width - 8);
        }
        panel.style.left = `${left}px`;
        panel.style.width = `${width}px`;
        panel.style.top = `${rect.bottom}px`;
        const maxHeight = Math.max(120, window.innerHeight - rect.bottom - 8);
        panel.style.maxHeight = `${Math.min(380, maxHeight)}px`;
    }

    function setActive(index, scroll = true) {
        activeIndex = index;
        entries.forEach((entry, i) => {
            const isActive = i === index;
            entry.node.classList.toggle('is-active', isActive);
            entry.node.setAttribute('aria-selected', String(isActive));
            if (isActive && scroll) entry.node.scrollIntoView({ block: 'nearest' });
        });
        if (index >= 0 && entries[index]) {
            input.setAttribute('aria-activedescendant', entries[index].node.id);
        } else {
            input.removeAttribute('aria-activedescendant');
        }
    }

    function titleNode(text, query) {
        const node = el('span', { class: 'search-suggest__title' });
        const value = String(text || '');
        const q = String(query || '').trim();
        if (!q) {
            node.textContent = value;
            return node;
        }
        const idx = value.toLowerCase().indexOf(q.toLowerCase());
        if (idx < 0) {
            node.textContent = value;
            return node;
        }
        node.appendChild(document.createTextNode(value.slice(0, idx)));
        node.appendChild(el('span', { class: 'is-match', text: value.slice(idx, idx + q.length) }));
        node.appendChild(document.createTextNode(value.slice(idx + q.length)));
        return node;
    }

    function iconNode(name, pic) {
        const wrap = el('span', { class: 'search-suggest__icon' });
        if (pic) {
            const src = pic.includes('?') ? pic : `${pic}?param=80y80`;
            const img = el('img', { src, alt: '', loading: 'lazy' });
            img.addEventListener('error', () => {
                wrap.textContent = '';
                wrap.appendChild(icon(name));
            }, { once: true });
            wrap.appendChild(img);
        } else {
            wrap.appendChild(icon(name));
        }
        return wrap;
    }

    function entryIconName(kind) {
        if (kind === 'history') return 'clock';
        if (kind === 'song') return 'music';
        if (kind === 'artist') return 'user';
        if (kind === 'album') return 'album';
        return 'search';
    }

    function entryKindLabel(kind) {
        if (kind === 'song') return '歌曲';
        if (kind === 'artist') return '歌手';
        if (kind === 'album') return '专辑';
        return '';
    }

    function entrySubText(data) {
        if (data.kind === 'song') {
            return [data.artist, data.album].filter(Boolean).join(' · ');
        }
        if (data.kind === 'artist') return data.sub || '';
        if (data.kind === 'album') return data.artist || '';
        return '';
    }

    function buildEntry(data, query) {
        const node = el('div', { class: 'search-suggest__item', role: 'option', 'aria-selected': 'false' });
        const main = el('button', { class: 'search-suggest__main', type: 'button', tabindex: '-1' });
        const entry = { data, node };
        main.appendChild(iconNode(entryIconName(data.kind), data.pic || ''));
        const texts = el('span', { class: 'search-suggest__texts' });
        texts.appendChild(titleNode(data.text != null ? data.text : data.title, query));
        const sub = entrySubText(data);
        if (sub) texts.appendChild(el('span', { class: 'search-suggest__sub', text: sub }));
        main.appendChild(texts);
        const label = entryKindLabel(data.kind);
        if (label) main.appendChild(el('span', { class: 'search-suggest__kind', text: label }));
        node.appendChild(main);
        if (data.kind === 'history') {
            const del = el('button', { class: 'search-suggest__delete', type: 'button', tabindex: '-1', 'aria-label': '删除这条历史' });
            del.appendChild(icon('close'));
            del.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                removeSearchHistory(data.text);
                render();
            });
            node.appendChild(del);
        }
        main.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            selectEntry(entry);
        });
        node.addEventListener('pointerenter', () => {
            if (!open) return;
            const idx = entries.indexOf(entry);
            if (idx >= 0 && idx !== activeIndex) setActive(idx, false);
        });
        node.addEventListener('pointerleave', () => {
            const idx = entries.indexOf(entry);
            if (idx >= 0 && idx === activeIndex) setActive(-1, false);
        });
        return entry;
    }

    function selectEntry(entry) {
        if (!entry) return;
        const data = entry.data;
        close();
        onSelect(data);
    }

    function appendHead(title, withClear = false) {
        const head = el('div', { class: 'search-suggest__head' });
        head.appendChild(el('span', { text: title }));
        if (withClear) {
            const clearBtn = el('button', { class: 'search-suggest__clear', type: 'button', tabindex: '-1', text: '清空' });
            clearBtn.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                clearSearchHistory();
                render();
            });
            head.appendChild(clearBtn);
        }
        panel.appendChild(head);
    }

    function appendEntry(data, query) {
        const entry = buildEntry(data, query);
        entries.push(entry);
        panel.appendChild(entry.node);
    }

    function render() {
        const query = currentQuery();
        clear(panel);
        entries = [];
        activeIndex = -1;
        input.removeAttribute('aria-activedescendant');

        const history = getSearchHistory();
        const matchedHistory = history;
        if (matchedHistory.length) {
            appendHead('搜索历史', true);
            for (const item of matchedHistory) {
                appendEntry({ kind: 'history', text: item.keyword }, query);
            }
        }

        let isLoading = false;
        if (query) {
            const data = cache.get(query.toLowerCase());
            isLoading = loadingKeyword === query && !data;
            const historyTexts = new Set(history.map((item) => item.keyword.toLowerCase()));
            const suggestEntries = [];
            if (data) {
                for (const text of (data.keywords || []).slice(0, 5)) {
                    const lower = String(text).toLowerCase();
                    if (lower === query.toLowerCase() || historyTexts.has(lower)) continue;
                    if (suggestEntries.some((entry) => entry.kind === 'keyword' && entry.text.toLowerCase() === lower)) continue;
                    suggestEntries.push({ kind: 'keyword', text: String(text) });
                }
                for (const song of (data.songs || []).slice(0, 3)) {
                    if (!song || !song.id) continue;
                    suggestEntries.push({ kind: 'song', id: String(song.id), title: song.title || '', artist: song.artist || '', album: song.album || '', pic: song.pic || '' });
                }
                for (const artist of (data.artists || []).slice(0, 2)) {
                    if (!artist || !artist.id) continue;
                    const parts = [];
                    if (artist.artist) parts.push(artist.artist);
                    const musicSize = artist._extra && artist._extra.musicSize;
                    if (musicSize) parts.push(`${musicSize} 首单曲`);
                    suggestEntries.push({ kind: 'artist', id: String(artist.id), title: artist.title || '', sub: parts.join(' · '), pic: artist.pic || '' });
                }
                for (const album of (data.albums || []).slice(0, 2)) {
                    if (!album || !album.id) continue;
                    suggestEntries.push({ kind: 'album', id: String(album.id), title: album.title || '', artist: album.artist || '', pic: album.pic || '' });
                }
            }
            const keywordEntries = suggestEntries.filter((entry) => entry.kind === 'keyword');
            const richEntries = suggestEntries.filter((entry) => entry.kind !== 'keyword');
            if (keywordEntries.length || isLoading) {
                appendHead('关键词联想');
                if (isLoading) {
                    panel.appendChild(el('div', { class: 'search-suggest__loading', text: '加载中…' }));
                }
                for (const entry of keywordEntries) appendEntry(entry, query);
            }
            if (richEntries.length) {
                appendHead('富联想');
                for (const entry of richEntries) appendEntry(entry, query);
            }
        }

        entries.forEach((entry, i) => {
            entry.node.id = `${PANEL_ID}-option-${i}`;
        });

        if (!entries.length && !isLoading) {
            open = false;
            panel.classList.remove('is-open');
            input.setAttribute('aria-expanded', 'false');
            return;
        }

        positionPanel();
        open = true;
        panel.classList.add('is-open');
        input.setAttribute('aria-expanded', 'true');
    }

    async function runFetch(query) {
        const key = query.toLowerCase();
        if (cache.has(key)) {
            loadingKeyword = '';
            render();
            return;
        }
        if (abortController) abortController.abort();
        abortController = new AbortController();
        const signal = abortController.signal;
        const mySeq = (seq += 1);
        loadingKeyword = query;
        render();
        try {
            const data = await fetchSuggest(query, { signal });
            if (mySeq !== seq || signal.aborted || currentQuery() !== query) return;
            cache.set(key, data || { keywords: [], songs: [], artists: [], albums: [] });
            if (cache.size > 30) {
                const first = cache.keys().next().value;
                cache.delete(first);
            }
            loadingKeyword = '';
            render();
        } catch {
            if (mySeq !== seq || currentQuery() !== query) return;
            loadingKeyword = '';
            render();
        }
    }

    function scheduleFetch(query) {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void runFetch(query);
        }, 250);
    }

    function refreshForQuery() {
        const query = currentQuery();
        render();
        if (query) scheduleFetch(query);
        else stopPending();
    }

    function moveActive(delta) {
        if (!open) render();
        if (!entries.length) return;
        let next = activeIndex + delta;
        if (next >= entries.length) next = -1;
        if (next < -1) next = entries.length - 1;
        setActive(next);
    }

    input.addEventListener('focus', () => {
        if (blurTimer) {
            clearTimeout(blurTimer);
            blurTimer = null;
        }
        refreshForQuery();
    });

    input.addEventListener('input', (e) => {
        if (e.isComposing) return;
        refreshForQuery();
    });

    input.addEventListener('compositionend', () => {
        refreshForQuery();
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            moveActive(1);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            moveActive(-1);
        } else if (e.key === 'Escape' && open) {
            e.preventDefault();
            close();
        }
    });

    input.addEventListener('blur', () => {
        if (blurTimer) clearTimeout(blurTimer);
        blurTimer = setTimeout(() => {
            if (document.activeElement !== input) close();
        }, 120);
    });

    document.addEventListener('pointerdown', (e) => {
        if (!open) return;
        if (panel.contains(e.target)) return;
        if (e.target === input || input.contains(e.target)) return;
        if (anchor && anchor.contains(e.target)) return;
        close();
    });

    window.addEventListener('resize', () => close());

    window.addEventListener('scroll', (e) => {
        if (!open) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        for (const node of path) {
            if (node && node.classList && node.classList.contains('search-suggest')) return;
        }
        const target = e.target;
        if (target && typeof target.closest === 'function' && target.closest('.search-suggest')) return;
        close();
    }, true);

    function pickActive() {
        if (!open || activeIndex < 0 || !entries[activeIndex]) return false;
        selectEntry(entries[activeIndex]);
        return true;
    }

    return {
        close,
        pickActive,
        isOpen() { return open; },
    };
}
