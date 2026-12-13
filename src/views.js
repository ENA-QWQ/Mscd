import { el } from './dom.js';
import { store } from './store.js';
import { THEME_MODES } from './theme.js';
import {
    icon,
    SongRow,
    CollectionCard,
    ArtistCard,
    MvCard,
    AccountButton,
    EmptyState,
    LoadingState,
    ErrorState,
    Pagination,
    Toast,
    confirmDialog,
    openModal,
    Dropdown,
    renderArtistInto,
    makeActionButton,
} from './components.js';
import {
    supportsFileSystemAccess,
    pickDownloadDir,
    clearSavedDir,
} from './downloader.js';
import { getFieldsForView, buildFilterContext, evaluate, treeHasDynamicField } from './filter.js';
import { getWikiFetcher, collectWikiOptions } from './wiki.js';
import { openFilterEditor } from './filter-editor.js';
import { attachListGestures } from './list-gestures.js';
import { MosaicView } from './mosaic-view.js';
import { getAllTracks, buildHistoryIndex, collectHistoryPaths } from './history.js';

function hexToRgb(hex) {
    let h = String(hex || '').replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6) return { r: 0, g: 0, b: 0 };
    const n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function pickTextColor(hex) {
    const { r, g, b } = hexToRgb(hex);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.6 ? '#1f2937' : '#ffffff';
}

function songContentBadges(song) {
    if (!song) return [];
    const badges = [];
    const skipAudio = !!song._skipAudio;
    const lyricOnly = !!song._lyricOnly;
    const wantLyric = !!song._withLyric || lyricOnly;
    const dlMv = !!song._mvDownload;
    const mvStr = song.mv == null ? '' : String(song.mv);
    const hasMv = mvStr !== '' && mvStr !== '0';

    if (!skipAudio && !lyricOnly) badges.push('music');
    if (dlMv && hasMv) badges.push('video');
    if (wantLyric) badges.push('lyric');
    return badges;
}

function matchSearch(song, keyword) {
    if (!keyword) return true;
    const q = keyword.toLowerCase();
    const title = (song.title || '').toLowerCase();
    const artist = (song.artist || '').toLowerCase();
    const album = (song.album || '').toLowerCase();
    return title.includes(q) || artist.includes(q) || album.includes(q);
}

const BATCH_ZIP_WARN_LIMIT = 50;

function isMobileUA() {
    return /Android|iPhone|iPad|iPod|IEMobile|Opera Mini|Mobile/i.test(navigator.userAgent || '');
}

function normalizeSeqStart(value) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 1 ? n : 1;
}

async function confirmLargeZipBatch(count) {
    if (!Number.isFinite(count) || count <= BATCH_ZIP_WARN_LIMIT) return true;
    if (store.get().settings.downloadMode === 'stream') return true;
    const tip = isMobileUA()
        ? '建议使用电脑浏览器，并选择流式下载模式直接下载'
        : '建议选择流式下载模式直接下载';
    return confirmDialog(
        `歌曲数量过多（${count} 个），可能导致打包失败。${tip}。是否仍要继续？`,
        { title: '批量下载提醒' }
    );
}

export async function runWikiForTracks(ctx, tracks, options = {}) {
    const silent = options.silent === true;
    const { store } = ctx;
    const ids = (tracks || []).map((t) => String(t.id)).filter(Boolean);
    if (!ids.length) return;

    const current = store.get();

    if (current.wikiProgress.active) return;

    const map = current.wikiMap;
    if (map instanceof Map && map.size > 0) {
        const missing = ids.filter((id) => {
            const entry = map.get(id);
            if (!entry) return true;
            return !entry.__summaryFetched || !entry.__publishFetched;
        });
        if (!missing.length) return;
    }

    store.update({
        wikiProgress: { active: true, done: 0, total: ids.length, silent },
    });

    try {
        const fetcher = getWikiFetcher();
        const result = await fetcher.ensure(ids, {
            onProgress: ({ done, total }) => {
                store.update({
                    wikiProgress: { active: true, done, total, silent },
                });
            },
        });

        store.update({
            wikiMap: result,
            wikiOptions: collectWikiOptions(result),
            wikiProgress: { active: false, done: result.size, total: ids.length, silent: false },
        });
    } catch (e) {
        store.update({
            wikiProgress: { active: false, done: 0, total: 0, silent: false, error: (e && e.message) || '拉取失败' },
        });
    }
}

function openDescriptionModal(title, text) {
    if (!text) return;
    const body = el('div', {
        class: 'description-modal',
        text,
        style: {
            whiteSpace: 'pre-wrap',
            lineHeight: '1.8',
            fontSize: '.84rem',
            color: 'var(--text-secondary)',
        },
    });
    openModal({
        title,
        body,
        showCancel: false,
        confirmText: '关闭',
    });
}

function makeDescriptionEl(text, modalTitle) {
    const node = el('div', {
        class: 'detail-header__description',
        text,
    });
    node.style.cursor = 'pointer';
    node.setAttribute('title', '点击查看完整介绍');
    node.addEventListener('click', (e) => {
        e.stopPropagation();
        openDescriptionModal(modalTitle, text);
    });
    return node;
}

function openDownloadSettingsModal(ctx, options) {
    const { config } = ctx;
    const {
        title = '下载设置',
        initialQuality,
        initialWithLyric,
        initialLyricOnly = false,
        showLyricOnly = false,
        showMvOptions = false,
        initialWithMv = false,
        initialOnlyMv = false,
        confirmText = '确认',
        onConfirm,
    } = options;

    let selectedQuality = initialQuality ?? config.quality.download;
    let withLyric = !!initialWithLyric;
    let lyricOnly = !!initialLyricOnly;
    let withMv = !!initialWithMv;
    let onlyMv = !!initialOnlyMv;

    const radioName = `quality-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optionsEl = el('div', { class: 'ena-radio-group' });

    for (const level of config.quality.levels) {
        const input = el('input', { type: 'radio', name: radioName });
        if (selectedQuality === level.id) input.checked = true;

        const dot = el('span', { class: 'dot' });
        const label = el('label', { class: 'ena-radio' },
            input,
            dot,
            el('span', { text: level.label })
        );

        input.addEventListener('change', () => {
            if (input.checked) selectedQuality = level.id;
        });

        optionsEl.appendChild(label);
    }

    const checkboxInput = el('input', { type: 'checkbox' });
    if (withLyric) checkboxInput.checked = true;
    checkboxInput.addEventListener('change', () => {
        withLyric = checkboxInput.checked;
    });

    const checkboxLabel = el('label', { class: 'ena-checkbox' },
        checkboxInput,
        el('span', { class: 'box' }),
        el('span', { text: '同时下载歌词' })
    );

    const lyricOnlyInput = el('input', { type: 'checkbox' });
    if (lyricOnly) lyricOnlyInput.checked = true;

    const lyricOnlyLabel = el('label', { class: 'ena-checkbox' },
        lyricOnlyInput,
        el('span', { class: 'box' }),
        el('span', { text: '仅下载歌词' })
    );

    let mvWithInput = null;
    let mvWithLabel = null;
    let mvOnlyInput = null;
    let mvOnlyLabel = null;

    if (showMvOptions) {
        mvWithInput = el('input', { type: 'checkbox' });
        if (withMv) mvWithInput.checked = true;
        mvWithInput.addEventListener('change', () => { withMv = mvWithInput.checked; });
        mvWithLabel = el('label', { class: 'ena-checkbox' },
            mvWithInput,
            el('span', { class: 'box' }),
            el('span', { text: '同时下载 MV' })
        );

        mvOnlyInput = el('input', { type: 'checkbox' });
        if (onlyMv) mvOnlyInput.checked = true;
        mvOnlyInput.addEventListener('change', () => {
            onlyMv = mvOnlyInput.checked;
            syncDisabled();
        });
        mvOnlyLabel = el('label', { class: 'ena-checkbox' },
            mvOnlyInput,
            el('span', { class: 'box' }),
            el('span', { text: '仅下载 MV' })
        );
    }

    function syncDisabled() {
        const audioDisabled = lyricOnly || onlyMv;
        for (const input of optionsEl.querySelectorAll('input')) {
            input.disabled = audioDisabled;
        }
        checkboxInput.disabled = audioDisabled;
        optionsEl.classList.toggle('is-disabled', audioDisabled);
        checkboxLabel.classList.toggle('is-disabled', audioDisabled);
        if (mvWithInput) {
            mvWithInput.disabled = lyricOnly;
            mvWithLabel.classList.toggle('is-disabled', lyricOnly);
            mvOnlyInput.disabled = lyricOnly;
            mvOnlyLabel.classList.toggle('is-disabled', lyricOnly);
        }
    }

    lyricOnlyInput.addEventListener('change', () => {
        lyricOnly = lyricOnlyInput.checked;
        if (lyricOnly) withLyric = false;
        if (lyricOnly) checkboxInput.checked = false;
        syncDisabled();
    });

    const body = el('div', { class: 'download-options' });

    if (showLyricOnly) {
        body.appendChild(el('div', { class: 'download-options__checkbox' }, lyricOnlyLabel));
    }

    body.appendChild(el('div', { class: 'setting-label', text: '选择下载音质' }));
    body.appendChild(optionsEl);
    body.appendChild(el('div', { class: 'download-options__checkbox' }, checkboxLabel));

    if (showMvOptions && mvWithLabel && mvOnlyLabel) {
        body.appendChild(el('div', { class: 'download-options__checkbox' }, mvWithLabel));
        body.appendChild(el('div', { class: 'download-options__checkbox' }, mvOnlyLabel));
    }

    syncDisabled();

    openModal({
        title,
        body,
        confirmText,
        onConfirm: () => {
            onConfirm({ quality: selectedQuality, withLyric, lyricOnly, withMv, onlyMv });
        },
    });
}

function openThreeTabDownloadModal(ctx, options) {
    const { config } = ctx;
    const {
        title,
        confirmText = '确认',
        cancelText = '取消',
        initial = {},
        hideMvTab = false,
        onlyMv = false,
        mvLevels = null,
        albumBundle = null,
        onConfirm,
    } = options;

    let activeTab = onlyMv ? 'mv' : 'audio';
    let albumBundleMerge = albumBundle ? initial.albumBundleMerge !== false : false;
    let downloadAudio = onlyMv ? false : initial.downloadAudio !== false;
    let audioQuality = initial.audioQuality ?? config.quality.download;
    let metaTitle = initial.metaTitle !== false;
    let metaArtist = initial.metaArtist !== false;
    let metaAlbum = initial.metaAlbum !== false;
    let metaYear = initial.metaYear === true;
    let metaBpm = initial.metaBpm === true;
    let metaGenre = initial.metaGenre === true;
    let metaCover = initial.metaCover !== false;
    let metaTrack = albumBundle ? initial.metaTrack !== false : false;
    let downloadLyric = onlyMv ? false : !!initial.downloadLyric;
    let lyricWithTranslation = !!initial.lyricWithTranslation;
    let lyricDelay = Number(initial.lyricDelay) || 0;
    let downloadMv = onlyMv ? true : (hideMvTab ? false : !!initial.downloadMv);
    let mvQuality = initial.mvQuality ?? (config.mv && config.mv.default) ?? 1080;
    let mvFallback = initial.mvFallback || 'max';
    let historyRecord = initial.historyRecord !== false;

    const TABS = [];
    if (!onlyMv) {
        TABS.push({ key: 'audio', label: '歌曲', get: () => downloadAudio, set: (v) => { downloadAudio = v; } });
        TABS.push({ key: 'lyric', label: '歌词', get: () => downloadLyric, set: (v) => { downloadLyric = v; } });
    }
    if (onlyMv || !hideMvTab) {
        TABS.push({ key: 'mv', label: 'MV', get: () => downloadMv, set: (v) => { downloadMv = v; } });
    }

    const tabsEl = el('div', { class: 'search-tabs' });
    const tabsNav = el('div', { class: 'search-tabs__nav' });
    const panelEl = el('div', { class: 'download-tabs-panel', style: { minHeight: '210px' } });
    const body = el('div', { class: 'download-tabs' });
    if (TABS.length > 1) body.appendChild(tabsEl);
    body.appendChild(panelEl);

    const tabButtons = {};

    for (const t of TABS) {
        const btn = el('button', { class: 'search-tab download-tab', type: 'button' });
        btn.dataset.key = t.key;

        const cbWrap = el('span', { class: 'ena-checkbox download-tab-check' });
        const cb = el('input', { type: 'checkbox' });
        cb.checked = t.get();
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', (e) => {
            e.stopPropagation();
            t.set(cb.checked);
            syncDisabled();
        });
        const box = el('span', { class: 'box' });
        box.addEventListener('click', (e) => {
            e.stopPropagation();
            cb.checked = !cb.checked;
            t.set(cb.checked);
            syncDisabled();
        });
        cbWrap.appendChild(cb);
        cbWrap.appendChild(box);

        btn.appendChild(cbWrap);
        btn.appendChild(el('span', { class: 'download-tab-label', text: t.label }));

        btn.addEventListener('click', () => {
            if (activeTab === t.key) return;
            activeTab = t.key;
            render();
        });

        tabButtons[t.key] = { btn, cb };
        tabsNav.appendChild(btn);
    }
    tabsEl.appendChild(tabsNav);

    let audioQualityInputs = [];
    let audioMetaInputs = [];
    let syncMetaTrackDisabled = () => {};
    let lyricTransInput = null;
    let lyricDelayInput = null;
    let mvQualityInputs = [];
    let mvFallbackInputs = [];

    function renderAudioPanel() {
        const panel = el('div', { class: 'download-tab-panel' });

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '音质' }));

        audioQualityInputs = [];
        const qualityGroup = el('div', { class: 'ena-radio-group' });
        for (const level of config.quality.levels) {
            const input = el('input', { type: 'radio', name: 'batch-audio-quality' });
            input.checked = audioQuality === level.id;
            input.addEventListener('change', () => {
                if (input.checked) audioQuality = level.id;
            });
            audioQualityInputs.push(input);
            qualityGroup.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: level.label })
            ));
        }
        panel.appendChild(qualityGroup);

        let bundleInput = null;
        if (albumBundle) {
            panel.appendChild(el('div', { class: 'setting-sublabel', text: '下载方式' }));
            bundleInput = el('input', { type: 'checkbox' });
            bundleInput.checked = albumBundleMerge;
            bundleInput.addEventListener('change', () => {
                albumBundleMerge = bundleInput.checked;
                syncMetaTrackDisabled();
            });
            panel.appendChild(el('label', { class: 'ena-checkbox' },
                bundleInput,
                el('span', { class: 'box' }),
                el('span', { text: '合并为整专辑下载' })
            ));
            panel.appendChild(el('div', {
                class: 'setting-hint',
                text: '开启后整张专辑作为一组置于下载列表顶部，歌曲统一写入该专辑文件夹。',
            }));
        }

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '写入的元数据' }));

        audioMetaInputs = [];
        const metaDefs = [
            { label: '标题', get: () => metaTitle, set: (v) => { metaTitle = v; } },
            { label: '歌手', get: () => metaArtist, set: (v) => { metaArtist = v; } },
            { label: '专辑', get: () => metaAlbum, set: (v) => { metaAlbum = v; } },
            { label: '年份', get: () => metaYear, set: (v) => { metaYear = v; } },
            { label: '音轨号', get: () => metaTrack, set: (v) => { metaTrack = v; }, trackOnly: true },
            { label: 'BPM', get: () => metaBpm, set: (v) => { metaBpm = v; } },
            { label: '流派', get: () => metaGenre, set: (v) => { metaGenre = v; } },
            { label: '封面', get: () => metaCover, set: (v) => { metaCover = v; } },
        ];
        const metaGroup = el('div', { class: 'setting-options' });
        for (const def of metaDefs) {
            const input = el('input', { type: 'checkbox' });
            input.checked = def.get();
            if (def.trackOnly) {
                syncMetaTrackDisabled = () => {
                    input.disabled = !!albumBundle && !albumBundleMerge;
                    if (input.disabled) input.checked = true;
                };
                syncMetaTrackDisabled();
            }
            input.addEventListener('change', () => def.set(input.checked));
            audioMetaInputs.push(input);
            metaGroup.appendChild(el('label', { class: 'ena-checkbox' },
                input,
                el('span', { class: 'box' }),
                el('span', { text: def.label })
            ));
        }
        panel.appendChild(metaGroup);

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '下载历史' }));
        const historyInput = el('input', { type: 'checkbox' });
        historyInput.checked = historyRecord;
        historyInput.addEventListener('change', () => { historyRecord = historyInput.checked; });
        panel.appendChild(el('label', { class: 'ena-checkbox' },
            historyInput,
            el('span', { class: 'box' }),
            el('span', { text: '计入下载历史' })
        ));

        return panel;
    }

    function renderLyricPanel() {
        const panel = el('div', { class: 'download-tab-panel' });

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '歌词内容' }));

        lyricTransInput = el('input', { type: 'checkbox' });
        lyricTransInput.checked = lyricWithTranslation;
        lyricTransInput.addEventListener('change', () => {
            lyricWithTranslation = lyricTransInput.checked;
        });
        panel.appendChild(el('label', { class: 'ena-checkbox' },
            lyricTransInput,
            el('span', { class: 'box' }),
            el('span', { text: '包含翻译（将译文拼接在原句后）' })
        ));

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '时间延迟' }));

        lyricDelayInput = el('input', {
            type: 'number',
            class: 'ena-input download-delay-input',
            min: '-30',
            max: '30',
            step: '0.1',
            value: String(lyricDelay),
        });
        lyricDelayInput.addEventListener('input', () => {
            const v = Number(lyricDelayInput.value);
            lyricDelay = Number.isFinite(v) ? v : 0;
        });

        const delayRow = el('div', { class: 'download-delay-row' },
            lyricDelayInput,
            el('span', { class: 'download-delay-unit', text: '秒' })
        );
        panel.appendChild(delayRow);

        panel.appendChild(el('div', {
            class: 'setting-hint',
            text: '正数延后，负数提前。例：-0.5 会让全部歌词提前半秒显示。'
        }));

        return panel;
    }

    function renderMvPanel() {
        const panel = el('div', { class: 'download-tab-panel' });

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '优先分辨率' }));

        const levels = Array.isArray(mvLevels) && mvLevels.length ? mvLevels : [
            { br: 240, label: '240P' },
            { br: 480, label: '480P' },
            { br: 720, label: '720P' },
            { br: 1080, label: '1080P' },
        ];
        mvQualityInputs = [];
        const qualityGroup = el('div', { class: 'ena-radio-group' });
        for (const level of levels) {
            const input = el('input', { type: 'radio', name: 'batch-mv-quality' });
            input.checked = mvQuality === level.br;
            input.addEventListener('change', () => {
                if (input.checked) mvQuality = level.br;
            });
            mvQualityInputs.push(input);
            qualityGroup.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: level.label })
            ));
        }
        panel.appendChild(qualityGroup);

        panel.appendChild(el('div', { class: 'setting-sublabel', text: '若该分辨率不可用' }));

        const fallbackDefs = [
            { id: 'max', label: '使用支持的最大分辨率' },
            { id: 'min', label: '使用支持的最小分辨率' },
            { id: 'nearest', label: '使用最接近的分辨率' },
        ];
        mvFallbackInputs = [];
        const fallbackGroup = el('div', { class: 'ena-radio-group' });
        for (const def of fallbackDefs) {
            const input = el('input', { type: 'radio', name: 'batch-mv-fallback' });
            input.checked = mvFallback === def.id;
            input.addEventListener('change', () => {
                if (input.checked) mvFallback = def.id;
            });
            mvFallbackInputs.push(input);
            fallbackGroup.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: def.label })
            ));
        }
        panel.appendChild(fallbackGroup);

        return panel;
    }

    function syncDisabled() {
        for (const t of TABS) {
            const entry = tabButtons[t.key];
            if (!entry) continue;
            const on = t.get();
            if (entry.cb && entry.cb.checked !== on) entry.cb.checked = on;
            if (entry.btn) entry.btn.classList.toggle('is-disabled', !on);
        }
        const activeOn = activeTab === 'audio' ? downloadAudio
            : activeTab === 'lyric' ? downloadLyric
            : downloadMv;
        panelEl.classList.toggle('is-disabled', !activeOn);
        for (const input of audioQualityInputs) input.disabled = !downloadAudio;
        for (const input of audioMetaInputs) input.disabled = !downloadAudio;
        if (lyricTransInput) lyricTransInput.disabled = !downloadLyric;
        if (lyricDelayInput) lyricDelayInput.disabled = !downloadLyric;
        for (const input of mvQualityInputs) input.disabled = !downloadMv;
        for (const input of mvFallbackInputs) input.disabled = !downloadMv;
    }

    function render() {
        for (const key of Object.keys(tabButtons)) {
            tabButtons[key].btn.classList.toggle('is-active', key === activeTab);
        }
        panelEl.innerHTML = '';
        if (activeTab === 'audio') panelEl.appendChild(renderAudioPanel());
        else if (activeTab === 'lyric') panelEl.appendChild(renderLyricPanel());
        else panelEl.appendChild(renderMvPanel());
        syncDisabled();
    }

    render();

    openModal({
        title,
        body,
        confirmText,
        cancelText,
        onConfirm: () => {
            if (!downloadAudio && !downloadLyric && !downloadMv) {
                Toast('请至少选择一项下载内容', 'warning', 1600);
                return false;
            }
            onConfirm({
                downloadAudio,
                audioQuality,
                metaTitle,
                metaArtist,
                metaAlbum,
                metaYear,
                metaBpm,
                metaGenre,
                metaCover,
                metaTrack: albumBundle ? metaTrack : undefined,
                albumBundleMerge: albumBundle ? albumBundleMerge : undefined,
                downloadLyric,
                lyricWithTranslation,
                lyricDelay,
                downloadMv,
                mvQuality,
                mvFallback,
                historyRecord,
            });
        },
    });
}

export function openDownloadOptionsModal(song, ctx, mode = 'now') {
    const { store } = ctx;
    const isAddMode = mode === 'addToList';
    const settings = store.get().settings;
    const mvStr = song && song.mv != null ? String(song.mv) : '';
    const hasMv = mvStr !== '' && mvStr !== '0';

    openThreeTabDownloadModal(ctx, {
        title: isAddMode ? '添加到下载列表' : '下载设置',
        confirmText: isAddMode ? '添加' : '开始下载',
        hideMvTab: !hasMv,
        initial: {
            downloadAudio: true,
            audioQuality: settings.downloadQuality,
            metaTitle: settings.batchMetaTitle,
            metaArtist: settings.batchMetaArtist,
            metaAlbum: settings.batchMetaAlbum,
            metaYear: settings.batchMetaYear,
            metaBpm: settings.batchMetaBpm,
            metaGenre: settings.batchMetaGenre,
            metaCover: settings.batchMetaCover,
            downloadLyric: settings.withLyric,
            lyricWithTranslation: settings.batchLyricWithTranslation,
            lyricDelay: settings.batchLyricDelay,
            downloadMv: hasMv && song._mvDownload === true,
            mvQuality: settings.mvQuality,
            mvFallback: settings.mvFallback,
            historyRecord: settings.historyRecord !== false,
        },
        onConfirm: (r) => {
            store.update({
                settings: {
                    ...store.get().settings,
                    downloadQuality: r.audioQuality,
                    withLyric: r.downloadLyric,
                    historyRecord: r.historyRecord !== false,
                },
            });
            store.persist();

            const prepared = {
                ...song,
                _historyRecord: r.historyRecord !== false,
                _quality: r.audioQuality,
                _metaTitle: r.metaTitle,
                _metaArtist: r.metaArtist,
                _metaAlbum: r.metaAlbum,
                _metaYear: r.metaYear,
                _metaBpm: r.metaBpm,
                _metaGenre: r.metaGenre,
                _metaCover: r.metaCover,
                _withLyric: r.downloadLyric,
                _lyricWithTranslation: r.lyricWithTranslation,
                _lyricDelay: r.lyricDelay,
                _lyricOnly: !r.downloadAudio && r.downloadLyric,
                _skipAudio: !r.downloadAudio,
                _mvDownload: r.downloadMv && hasMv,
                _mvQuality: r.mvQuality,
                _mvFallback: r.mvFallback,
            };

            if (isAddMode) {
                addToDownloadList(prepared, store);
            } else {
                startSingleDownload(prepared, r.audioQuality, ctx);
            }
        },
    });
}

export async function openMvDownloadOptionsModal(song, ctx, mode = 'now') {
    const { config, api, store } = ctx;
    const mvid = song && song.mv != null ? String(song.mv) : '';
    if (!mvid || mvid === '0') {
        Toast('当前歌曲没有 MV', 'warning', 1600);
        return;
    }

    let detail;
    try {
        detail = await api.mvDetail(mvid);
    } catch (err) {
        Toast('MV 信息获取失败：' + (err.message || '未知错误'), 'danger', 2400);
        return;
    }

    function fmtMvSize(bytes) {
        if (!bytes || bytes <= 0) return '';
        if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
        if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
        if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
        return bytes + ' B';
    }

    const brsRaw = Array.isArray(detail.brs) ? detail.brs : [];
    const levels = [];
    const seenBr = new Set();
    for (const item of brsRaw) {
        if (!item) continue;
        let q = Number(item.br);
        if (!Number.isFinite(q) || q <= 0) q = Number(item.vd);
        if (!Number.isFinite(q) || q <= 0) continue;
        if (seenBr.has(q)) continue;
        seenBr.add(q);
        const size = Number(item.size) || 0;
        const label = q + 'P' + (size > 0 ? ' · ' + fmtMvSize(size) : '');
        levels.push({ br: q, size, label });
    }
    levels.sort((a, b) => b.br - a.br);

    if (!levels.length) {
        const cfgLevels = (config.mv && config.mv.levels) || [];
        for (const l of cfgLevels) levels.push({ br: l.br, size: 0, label: l.label });
    }

    let selectedBr = store.get().settings.mvQuality
        ?? (config.mv && config.mv.default)
        ?? (levels[0] && levels[0].br)
        ?? 1080;
    if (!levels.some((l) => l.br === selectedBr)) {
        selectedBr = levels[0] ? levels[0].br : selectedBr;
    }

    openThreeTabDownloadModal(ctx, {
        title: '下载 MV',
        confirmText: '开始下载',
        onlyMv: true,
        mvLevels: levels,
        initial: {
            downloadMv: true,
            mvQuality: selectedBr,
            mvFallback: store.get().settings.mvFallback || 'max',
            historyRecord: store.get().settings.historyRecord !== false,
        },
        onConfirm: (r) => {
            store.update({ settings: { ...store.get().settings, mvQuality: r.mvQuality } });
            store.persist();
            const mvSong = {
                id: mvid,
                mv: mvid,
                _kind: 'mv',
                _skipAudio: true,
                _quality: r.mvQuality,
                _withLyric: false,
                _lyricOnly: false,
                title: detail.name || song.title || '',
                artist: detail.artistName || song.artist || '',
                album: '',
                pic: detail.cover || song.pic || '',
                duration: (detail.duration || 0) / 1000,
            };
            if (mode === 'addToList') {
                addToDownloadList(mvSong, store);
            } else {
                startSingleDownload(mvSong, r.mvQuality, ctx);
            }
        },
    });
}

export function openBatchAddModal(songs, ctx, mode, album = null) {
    const { store } = ctx;
    const settings = store.get().settings;

    openThreeTabDownloadModal(ctx, {
        title: mode === 'replace' ? '替换下载列表' : '添加到下载列表',
        confirmText: mode === 'replace' ? '替换' : '添加',
        albumBundle: album,
        initial: {
            downloadAudio: settings.batchDownloadAudio,
            audioQuality: settings.downloadQuality,
            metaTitle: settings.batchMetaTitle,
            metaArtist: settings.batchMetaArtist,
            metaAlbum: settings.batchMetaAlbum,
            metaYear: settings.batchMetaYear,
            metaBpm: settings.batchMetaBpm,
            metaGenre: settings.batchMetaGenre,
            metaCover: settings.batchMetaCover,
            metaTrack: settings.batchMetaTrack,
            albumBundleMerge: settings.albumBundleMerge,
            downloadLyric: settings.batchDownloadLyric,
            lyricWithTranslation: settings.batchLyricWithTranslation,
            lyricDelay: settings.batchLyricDelay,
            downloadMv: settings.batchDownloadMv,
            mvQuality: settings.mvQuality,
            mvFallback: settings.mvFallback,
        },
        onConfirm: (r) => {
            store.update({
                settings: {
                    ...store.get().settings,
                    batchDownloadAudio: r.downloadAudio,
                    downloadQuality: r.audioQuality,
                    batchMetaTitle: r.metaTitle,
                    batchMetaArtist: r.metaArtist,
                    batchMetaAlbum: r.metaAlbum,
                    batchMetaYear: r.metaYear,
                    batchMetaTrack: r.metaTrack === true,
                    batchMetaBpm: r.metaBpm,
                    batchMetaGenre: r.metaGenre,
                    batchMetaCover: r.metaCover,
                    albumBundleMerge: r.albumBundleMerge !== false,
                    batchDownloadLyric: r.downloadLyric,
                    batchLyricWithTranslation: r.lyricWithTranslation,
                    batchLyricDelay: r.lyricDelay,
                    batchDownloadMv: r.downloadMv,
                    mvQuality: r.mvQuality,
                    mvFallback: r.mvFallback,
                },
            });
            store.persist();

            const prepared = songs.map((s, i) => ({
                ...s,
                _historyRecord: r.historyRecord !== false,
                _quality: r.audioQuality,
                _metaTitle: r.metaTitle,
                _metaArtist: r.metaArtist,
                _metaAlbum: r.metaAlbum,
                _metaYear: r.metaYear,
                _metaBpm: r.metaBpm,
                _metaGenre: r.metaGenre,
                _metaCover: r.metaCover,
                _metaTrack: r.metaTrack === true,
                _trackNo: Number(s.trackNo) > 0 ? Number(s.trackNo) : i + 1,
                _trackTotal: songs.length,
                _withLyric: r.downloadLyric,
                _lyricWithTranslation: r.lyricWithTranslation,
                _lyricDelay: r.lyricDelay,
                _lyricOnly: !r.downloadAudio && r.downloadLyric,
                _skipAudio: !r.downloadAudio,
                _mvDownload: r.downloadMv,
                _mvQuality: r.mvQuality,
                _mvFallback: r.mvFallback,
            }));

            if (album && r.albumBundleMerge) {
                const bundleId = 'album-bundle:' + album.id;
                const downloads = store.get().downloads.filter((d) => d.id !== bundleId);
                downloads.unshift({
                    _kind: 'album',
                    _albumBundle: true,
                    id: bundleId,
                    title: album.title || '未知专辑',
                    artist: album.artist || '',
                    album: album.title || '',
                    pic: album.pic || '',
                    _historyRecord: r.historyRecord !== false,
                    tracks: prepared,
                });
                store.update({ downloads });
                store.persist();
                store.clearSelection();
                Toast('已添加整专辑下载：' + (album.title || '未知专辑'), 'success', 1600);
                return;
            }

            if (mode === 'replace') {
                store.update({ downloads: prepared });
                store.persist();
                Toast('已替换下载列表（' + prepared.length + ' 首）', 'success', 1600);
            } else {
                const downloads = [...store.get().downloads];
                const seen = new Set(downloads.map((d) => d.id).filter(Boolean));
                let added = 0;
                for (const song of prepared) {
                    if (!song.id || seen.has(song.id)) continue;
                    downloads.push(song);
                    seen.add(song.id);
                    added++;
                }
                if (!added) {
                    Toast('所选歌曲已全部在下载列表中', 'warning', 1600);
                    return;
                }
                store.update({ downloads });
                store.persist();
                Toast('已添加 ' + added + ' 首到下载列表', 'success', 1600);
            }
            store.clearSelection();
        },
    });
}

function addToDownloadList(song, store) {
    if (song._type) {
        Toast('专辑/歌单不能直接加入下载列表', 'warning', 1600);
        return;
    }
    const downloads = store.get().downloads;
    if (song.id && downloads.some((d) => d.id === song.id)) {
        Toast('已在下载列表中', 'warning', 1600);
        return;
    }
    store.update({ downloads: [...downloads, song] });
    store.persist();
    Toast(`已加入下载列表：${song.title}`, 'success', 1600);
}

async function startSingleDownload(song, quality, ctx) {
    const { downloader, store } = ctx;
    const mode = store.get().settings.downloadMode;
    let expanded;
    try {
        expanded = downloader.expandDownloadEntries([song]);
    } catch {
        expanded = [song];
    }
    try {
        if (expanded.length >= 2) {
            if (!(await confirmLargeZipBatch(expanded.length))) return;
            if (mode === 'stream') {
                await downloader.downloadBatchToDisk([song], quality);
            } else {
                await downloader.downloadAsZip([song], quality);
            }
        } else {
            const single = expanded[0] || song;
            if (mode === 'stream') {
                await downloader.downloadToDisk(single, quality);
            } else {
                await downloader.downloadOne(single, quality);
            }
        }
        Toast(`已开始下载：${song.title}`, 'success', 1800);
    } catch (err) {
        if (err?.name === 'AbortError' || String(err?.message || '').includes('取消')) return;
        Toast(`下载失败：${err.message}`, 'danger', 2600);
    }
}

export async function handleDownloadLyric(song, ctx) {
    const { downloader } = ctx;
    try {
        await downloader.downloadLyric(song);
        Toast(`已下载歌词：${song.title}`, 'success', 1800);
    } catch (err) {
        Toast(`歌词下载失败：${err.message}`, 'danger', 2600);
    }
}

function maybeAddDetailHeader(list) {
    if (store.get().settings.songView !== 'detail') return;
    list.appendChild(el('div', { class: 'song-detail-header' },
        el('div', { class: 'song-detail-header__cell' }),
        el('div', { class: 'song-detail-header__cell' }),
        el('div', { class: 'song-detail-header__cell', text: '歌曲 / 歌手' }),
        el('div', { class: 'song-detail-header__cell', text: '专辑' }),
        el('div', { class: 'song-detail-header__cell', text: '发行日期' }),
        el('div', { class: 'song-detail-header__cell song-detail-header__cell--right', text: 'BPM' }),
        el('div', { class: 'song-detail-header__cell', text: '曲风' }),
        el('div', { class: 'song-detail-header__cell song-detail-header__cell--right', text: '时长' }),
        el('div', { class: 'song-detail-header__cell' }),
        el('div', { class: 'song-detail-header__cell' })
    ));
}

function songRowHandlers(song, ctx, extra = {}) {
    const { store, player } = ctx;
    const state = store.get();
    const selected = state.selection.some((s) => s.id === song.id);
    const mvStr = song && song.mv != null ? String(song.mv) : '';
    const hasMv = mvStr !== '' && mvStr !== '0';

    return {
        ctx,
        selectable: true,
        selected,
        onToggleSelect: (s) => store.toggleSelection(s),
        onPlay: (s) => player.playNow(s),
        onPlayNext: (s) => {
            player.playNext(s);
            Toast(`已设为下一首播放：${s.title}`, 'success', 1600);
        },
        onDownloadNow: (s) => openDownloadOptionsModal(s, ctx, 'now'),
        onDownloadLyric: (s) => handleDownloadLyric(s, ctx),
        onAddDownloadList: (s) => openDownloadOptionsModal(s, ctx, 'addToList'),
        onDownloadMv: hasMv ? (s) => openMvDownloadOptionsModal(s, ctx, 'now') : null,
        ...extra,
    };
}

function collectionMeta(item) {
    return {
        id: item.id,
        title: item.title,
        artist: item.artist,
        artists: item.artists || [],
        pic: item.pic,
        trackCount: item._type === 'playlist'
            ? (item._extra?.trackCount || 0)
            : (item._extra?.size || 0),
        description: item._extra?.description || '',
    };
}

export function SearchView(ctx) {
    const { store, player, api } = ctx;
    const root = el('div', { class: 'search-view' });
    let lastSearch = null;
    let lastFilter = null;
    let lastWikiMap = null;
    let lastSongView = null;
    let homeInstance = null;

    function openArtistDetail(meta) {
        return ctx.searchActions.openArtist(meta.id, meta);
    }

    function openDetail(kind, meta) {
        return ctx.searchActions.openDetail(kind, meta);
    }

    function renderArtistOverview(detail) {
        const songs = (detail.tracks || []).slice(0, 12);
        const albums = (detail.albums || []).slice(0, 12);

        const mvs = (detail.mvs || []).slice(0, 30);

        const mvsSection = el('div', { class: 'artist-section' });
        const mvsHeader = el('div', { class: 'artist-section__header' });
        mvsHeader.appendChild(el('div', { class: 'view-title', text: '热门 MV' }));
        const mvsAllBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '查看全部');
        mvsAllBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'mvs', mvsPage: 1 } },
            });
        });
        mvsHeader.appendChild(mvsAllBtn);
        mvsSection.appendChild(mvsHeader);

        if (!mvs.length) {
            mvsSection.appendChild(EmptyState('暂无 MV', 'video'));
            root.appendChild(mvsSection);
        } else {
            const mvsList = el('div', { class: 'song-list song-list--mv' });
            for (const mv of mvs) {
                mvsList.appendChild(MvCard(mv, {
                    ctx,
                    onOpen: () => {
                        const hash = '#/mv/' + encodeURIComponent(mv.id);
                        if (window.location.hash !== hash) {
                            window.location.hash = hash;
                        }
                    },
                }));
            }
            mvsSection.appendChild(mvsList);
            root.appendChild(mvsSection);
            trimToFirstRow(mvsList);
        }

        const songsSection = el('div', { class: 'artist-section' });
        const songsHeader = el('div', { class: 'artist-section__header' });
        songsHeader.appendChild(el('div', { class: 'view-title', text: '热门单曲' }));
        const songsAllBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '查看全部热门单曲');
        songsAllBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'songs', hotSongsPage: 1 } },
            });
        });
        songsHeader.appendChild(songsAllBtn);
        songsSection.appendChild(songsHeader);

        if (!songs.length) {
            songsSection.appendChild(EmptyState('暂无单曲', 'music'));
            store.setVisibleTracks([]);
        } else {
            const list = el('div', { class: 'song-list' });
            for (const song of songs) {
                list.appendChild(SongRow(song, songRowHandlers(song, ctx)));
            }
            songsSection.appendChild(list);
            store.setVisibleTracks(songs);
            store.setAllTracks(songs);
            store.setFilteredTracks(songs);
        }
        root.appendChild(songsSection);

        const albumsSection = el('div', { class: 'artist-section' });
        const albumsHeader = el('div', { class: 'artist-section__header' });
        albumsHeader.appendChild(el('div', { class: 'view-title', text: '专辑' }));
        const albumsAllBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '查看全部');
        albumsAllBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'albums', albumsPage: 1 } },
            });
        });
        albumsHeader.appendChild(albumsAllBtn);
        albumsSection.appendChild(albumsHeader);

        if (!albums.length) {
            albumsSection.appendChild(EmptyState('暂无专辑', 'music'));
        } else {
            const list = el('div', { class: 'song-list song-list--album' });
            for (const album of albums) {
                list.appendChild(CollectionCard(album, {
                    onOpen: () => openDetail('album', collectionMeta(album)),
                    ctx,
                }));
            }
            albumsSection.appendChild(list);
        }
        root.appendChild(albumsSection);
    }

    function renderArtistSongs(detail) {
        const all = detail.tracks || [];
        if (!all.length) {
            root.appendChild(EmptyState('暂无单曲', 'music'));
            store.setVisibleTracks([]);
            return;
        }

        const perPage = store.get().settings.perPage;
        const totalPages = Math.max(1, Math.ceil(all.length / perPage));
        const page = Math.min(Math.max(1, detail.hotSongsPage || 1), totalPages);
        const start = (page - 1) * perPage;
        const slice = all.slice(start, start + perPage);

        store.setVisibleTracks(slice);
        store.setAllTracks(all);
        store.setFilteredTracks(all);

        const header = el('div', { class: 'artist-section__header' });
        const backBtn = el('button', {
            class: 'ena-btn ena-btn--icon',
            title: '返回',
        }, icon('chevron-left'));
        backBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'overview' } },
            });
        });
        header.appendChild(backBtn);
        header.appendChild(el('div', { class: 'view-title', text: '全部热门单曲' }));
        root.appendChild(header);

        const list = el('div', { class: 'song-list' });
        maybeAddDetailHeader(list);
        for (const song of slice) {
            list.appendChild(SongRow(song, songRowHandlers(song, ctx)));
        }
        root.appendChild(list);

        if (totalPages > 1) {
            root.appendChild(Pagination({
                page,
                totalPages,
                onPage: (p) => {
                    const cur = store.get().search;
                    if (!cur.detail) return;
                    store.update({
                        search: { ...cur, detail: { ...cur.detail, hotSongsPage: p } },
                    });
                },
            }));
        }
    }

    function renderArtistAlbums(detail) {
        const all = detail.albums || [];
        if (!all.length) {
            root.appendChild(EmptyState('暂无专辑', 'music'));
            store.setVisibleTracks([]);
            return;
        }

        const perPage = store.get().settings.perPage;
        const totalPages = Math.max(1, Math.ceil(all.length / perPage));
        const page = Math.min(Math.max(1, detail.albumsPage || 1), totalPages);
        const start = (page - 1) * perPage;
        const slice = all.slice(start, start + perPage);

        store.setVisibleTracks([]);
        store.setAllTracks([]);
        store.setFilteredTracks([]);

        const header = el('div', { class: 'artist-section__header' });
        const backBtn = el('button', {
            class: 'ena-btn ena-btn--icon',
            title: '返回',
        }, icon('chevron-left'));
        backBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'overview' } },
            });
        });
        header.appendChild(backBtn);
        header.appendChild(el('div', { class: 'view-title', text: '全部专辑' }));
        root.appendChild(header);

        const list = el('div', { class: 'song-list song-list--album' });
        for (const album of slice) {
            list.appendChild(CollectionCard(album, {
                onOpen: () => openDetail('album', collectionMeta(album)),
                ctx,
            }));
        }
        root.appendChild(list);

        if (totalPages > 1) {
            root.appendChild(Pagination({
                page,
                totalPages,
                onPage: (p) => {
                    const cur = store.get().search;
                    if (!cur.detail) return;
                    store.update({
                        search: { ...cur, detail: { ...cur.detail, albumsPage: p } },
                    });
                },
            }));
        }
    }

    function renderArtistMvs(detail) {
        const all = detail.mvs || [];
        if (!all.length) {
            root.appendChild(EmptyState('暂无 MV', 'video'));
            store.setVisibleTracks([]);
            return;
        }

        const perPage = store.get().settings.perPage;
        const totalPages = Math.max(1, Math.ceil(all.length / perPage));
        const page = Math.min(Math.max(1, detail.mvsPage || 1), totalPages);
        const start = (page - 1) * perPage;
        const slice = all.slice(start, start + perPage);

        store.setVisibleTracks([]);
        store.setAllTracks([]);
        store.setFilteredTracks([]);

        const header = el('div', { class: 'artist-section__header' });
        const backBtn = el('button', {
            class: 'ena-btn ena-btn--icon',
            title: '返回',
        }, icon('chevron-left'));
        backBtn.addEventListener('click', () => {
            const cur = store.get().search;
            if (!cur.detail) return;
            store.update({
                search: { ...cur, detail: { ...cur.detail, view: 'overview' } },
            });
        });
        header.appendChild(backBtn);
        header.appendChild(el('div', { class: 'view-title', text: '全部 MV' }));
        root.appendChild(header);

        const list = el('div', { class: 'song-list song-list--mv' });
        for (const mv of slice) {
            list.appendChild(MvCard(mv, {
                ctx,
                onOpen: () => {
                    const hash = '#/mv/' + encodeURIComponent(mv.id);
                    if (window.location.hash !== hash) {
                        window.location.hash = hash;
                    }
                },
            }));
        }
        root.appendChild(list);

        if (totalPages > 1) {
            root.appendChild(Pagination({
                page,
                totalPages,
                onPage: (p) => {
                    const cur = store.get().search;
                    if (!cur.detail) return;
                    store.update({
                        search: { ...cur, detail: { ...cur.detail, mvsPage: p } },
                    });
                },
            }));
        }
    }

    function renderArtistDetail(detail) {
        root.innerHTML = '';

        const header = el('div', { class: 'detail-header' });
        const bg = el('div', { class: 'detail-header__bg' });
        if (detail.pic) bg.style.backgroundImage = `url("${detail.pic}")`;
        header.appendChild(bg);

        const cover = el('div', { class: 'detail-header__cover artist-detail__cover' });
        if (detail.pic) {
            const img = el('img', { src: detail.pic, alt: '' });
            img.addEventListener('error', () => {
                cover.innerHTML = '';
                cover.appendChild(icon('music'));
            });
            cover.appendChild(img);
        } else {
            cover.appendChild(icon('music'));
        }

        const infoChildren = [
            el('div', { class: 'detail-header__title', text: detail.name || detail.title || '未知' }),
        ];
        if (detail.alias) {
            infoChildren.push(el('div', {
                class: 'artist-detail__alias',
                text: detail.alias,
            }));
        }
        infoChildren.push(el('div', {
            class: 'artist-detail__stats',
            text: `专辑 ${detail.albumSize || 0}　　单曲 ${detail.musicSize || 0}`,
        }));
        if (detail.briefDesc) {
            infoChildren.push(makeDescriptionEl(detail.briefDesc, '歌手介绍'));
        }

        const info = el('div', { class: 'detail-header__info' }, ...infoChildren);
        header.appendChild(el('div', { class: 'detail-header__inner' }, cover, info));
        root.appendChild(header);

        if (detail.loading) {
            root.appendChild(LoadingState('正在加载歌手信息…'));
            store.setVisibleTracks([]);
            return;
        }

        if (detail.error) {
            root.appendChild(ErrorState(detail.error, () => openArtistDetail({
                id: detail.id,
                title: detail.name,
                pic: detail.pic,
                artist: detail.alias,
            })));
            store.setVisibleTracks([]);
            return;
        }

        const view = detail.view || 'overview';
        if (view === 'songs') {
            renderArtistSongs(detail);
        } else if (view === 'albums') {
            renderArtistAlbums(detail);
        } else if (view === 'mvs') {
            renderArtistMvs(detail);
        } else {
            renderArtistOverview(detail);
        }
    }

    function renderDetail(detail) {
        root.innerHTML = '';

        const header = el('div', { class: 'detail-header' });

        const bg = el('div', { class: 'detail-header__bg' });
        if (detail.pic) bg.style.backgroundImage = `url("${detail.pic}")`;
        header.appendChild(bg);

        const cover = el('div', { class: 'detail-header__cover' });
        if (detail.pic) {
            const img = el('img', { src: detail.pic, alt: '' });
            img.addEventListener('error', () => {
                cover.innerHTML = '';
                cover.appendChild(icon('music'));
            });
            cover.appendChild(img);
        } else {
            cover.appendChild(icon('music'));
        }

        const count = detail.trackCount || detail.tracks.length;

        const metaChildren = [];
        if (detail.kind === 'playlist') {
            if (detail.artist) {
                metaChildren.push(el('span', { class: 'detail-header__artist', text: detail.artist }));
            }
        } else if (detail.artist || (detail.artists && detail.artists.length)) {
            const artistSpan = el('span', { class: 'detail-header__artist' });
            let artistSource = { artist: detail.artist, artists: detail.artists || [] };
            if ((!artistSource.artists || !artistSource.artists.length) && detail.tracks && detail.tracks.length) {
                const first = detail.tracks[0];
                artistSource = {
                    id: first.id,
                    artist: detail.artist || first.artist,
                    artists: first.artists || [],
                };
            }
            renderArtistInto(artistSpan, artistSource, ctx, '');
            metaChildren.push(artistSpan);
        }
        metaChildren.push(el('span', { class: 'detail-header__count', text: `共 ${count} 首` }));

        const playAllBtn = el('button', {
            class: 'ena-btn ena-btn--sm ena-btn--primary',
            title: '播放全部',
        }, icon('play', true), el('span', { text: '播放全部' }));

        playAllBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!detail.tracks.length) {
                Toast('暂无可播放的歌曲', 'warning', 1600);
                return;
            }
            player.setQueue(detail.tracks, 0, true);
            Toast(`开始播放 ${detail.tracks.length} 首`, 'success', 1600);
        });

        const downloadAllBtn = el('button', {
            class: 'ena-btn ena-btn--sm',
            title: '下载全部',
        }, icon('download'), el('span', { text: '下载全部' }));

        downloadAllBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!detail.tracks.length) {
                Toast('暂无可下载的歌曲', 'warning', 1600);
                return;
            }
            openBatchAddModal(detail.tracks, ctx, 'append', detail.kind === 'album'
                ? { id: detail.id, title: detail.title, artist: detail.artist, pic: detail.pic }
                : null);
        });

        const infoChildren = [];

        infoChildren.push(el('div', { class: 'detail-header__title', text: detail.title || '未知' }));

        if (detail.description) {
            infoChildren.push(makeDescriptionEl(detail.description, '歌单介绍'));
        }

        infoChildren.push(el('div', { class: 'detail-header__meta' }, ...metaChildren));

        const actionChildren = [playAllBtn, downloadAllBtn];
        if (detail.kind === 'playlist') {
            const playlistFilterKey = `playlist:${detail.id}`;
            const filterBtn = el('button', {
                class: 'ena-btn ena-btn--sm',
                title: '筛选',
            }, icon('filter'), el('span', { text: '筛选' }));
            filterBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openFilterEditor({
                    title: '筛选歌单',
                    fields: getFieldsForView('playlist'),
                    initial: store.get().filter?.[playlistFilterKey] || null,
                    tracks: detail.tracks,
                    onApply: (tree) => {
                        const cur = store.get().search;
                        store.update({
                            filter: { ...store.get().filter, [playlistFilterKey]: tree },
                            search: cur.detail ? { ...cur, detail: { ...cur.detail, page: 1 } } : cur,
                        });
                        store.persist();
                        if (tree && treeHasDynamicField(tree) && detail.tracks) {
                            void runWikiForTracks(ctx, detail.tracks);
                        }
                    },
                });
            });
            actionChildren.push(filterBtn);
        }
        infoChildren.push(el('div', { class: 'detail-header__actions' }, ...actionChildren));

        const info = el('div', { class: 'detail-header__info' }, ...infoChildren);

        header.appendChild(el('div', { class: 'detail-header__inner' }, cover, info));
        root.appendChild(header);

        if (detail.loading) {
            root.appendChild(LoadingState('正在加载曲目…'));
            store.setVisibleTracks([]);
            return;
        }

        if (detail.error) {
            root.appendChild(ErrorState(detail.error, () => openDetail(detail.kind, detail)));
            store.setVisibleTracks([]);
            return;
        }

        if (!detail.tracks.length) {
            root.appendChild(EmptyState('没有曲目', 'music'));
            store.setVisibleTracks([]);
            return;
        }

        let sourceTracks = detail.tracks;
        if (detail.kind === 'playlist') {
            const filterTree = store.get().filter?.[`playlist:${detail.id}`] || null;
            if (filterTree && detail.tracks.length) {
                const filterCtx = buildFilterContext(detail.tracks, {
                    downloads: store.get().downloads,
                    queue: store.get().queue.tracks,
                    wikiMap: store.get().wikiMap,
                });
                sourceTracks = detail.tracks
                    .map((t, idx) => ({ t, idx }))
                    .filter(({ t, idx }) => evaluate(filterTree, t, { ...filterCtx, index: idx }))
                    .map(({ t }) => t);
            }
        }

        const perPage = store.get().settings.perPage;
        const totalPages = Math.max(1, Math.ceil(sourceTracks.length / perPage));
        const page = Math.min(Math.max(1, detail.page || 1), totalPages);
        const start = (page - 1) * perPage;
        const isMosaic = store.get().settings.songView === 'mosaic' && sourceTracks.length >= 30;
        const slice = isMosaic ? sourceTracks : sourceTracks.slice(start, start + perPage);

        store.setVisibleTracks(slice);
        store.setAllTracks(detail.tracks);
        store.setFilteredTracks(sourceTracks);

        const isAlbum = detail.kind === 'album';
        if (isMosaic) {
            const mosaicView = MosaicView(sourceTracks, {
                ctx,
                getHandlers: (song) => songRowHandlers(song, ctx),
            });
            root.appendChild(mosaicView.node);
        } else {
            const list = el('div', { class: 'song-list' + (isAlbum ? ' song-list--album-tracks' : '') });
            if (!isAlbum) maybeAddDetailHeader(list);
            slice.forEach((song, i) => {
                const rowHandlers = songRowHandlers(song, ctx);
                if (isAlbum) {
                    rowHandlers.viewOverride = 'tile';
                    rowHandlers.showIndex = true;
                    rowHandlers.index = start + i + 1;
                    rowHandlers.showDuration = true;
                }
                list.appendChild(SongRow(song, rowHandlers));
            });
            root.appendChild(list);
        }

        if (!isMosaic && totalPages > 1) {
            root.appendChild(Pagination({
                page,
                totalPages,
                onPage: (p) => {
                    const cur = store.get().search;
                    if (!cur.detail) return;
                    store.update({
                        search: { ...cur, detail: { ...cur.detail, page: p } },
                    });
                },
            }));
        }
    }

    const SEARCH_TABS = [
        { key: '0', label: '综合' },
        { key: '1', label: '单曲' },
        { key: '100', label: '歌手' },
        { key: '10', label: '专辑' },
        { key: '1000', label: '歌单' },
        { key: '1004', label: 'MV' },
    ];

    const AGG_SECTIONS = [
        { key: '1', label: '单曲' },
        { key: '100', label: '歌手' },
        { key: '10', label: '专辑' },
        { key: '1000', label: '歌单' },
        { key: '1004', label: 'MV' },
    ];

    const AGG_SINGLE_LIMIT = 20;

    function trimToFirstRow(list) {
        const items = Array.from(list.children);
        if (items.length <= 1) return;
        const firstTop = items[0].offsetTop;
        let keep = 0;
        for (const it of items) {
            if (it.offsetTop === firstTop) keep++;
            else break;
        }
        if (keep >= items.length || keep === 0) return;
        for (let i = items.length - 1; i >= keep; i--) {
            items[i].remove();
        }
    }

    let tabsEl = null;
    let bodyEl = null;

    function ensureShell() {
        if (tabsEl) return;
        tabsEl = el('div', { class: 'search-tabs' });
        const tabsNav = el('div', { class: 'search-tabs__nav' });
        for (const t of SEARCH_TABS) {
            const btn = el('button', {
                class: 'search-tab',
                text: t.label,
                dataset: { key: t.key },
            });
            btn.addEventListener('click', () => {
                ctx.searchActions.switchTab(t.key);
            });
            tabsNav.appendChild(btn);
        }
        tabsEl.appendChild(tabsNav);
        tabsEl.appendChild(el('div', { class: 'search-tabs__total' }));

        const filterBtn = el('button', {
            class: 'ena-btn ena-btn--sm search-tabs__filter',
            title: '筛选单曲',
        }, icon('filter'), el('span', { text: '筛选' }));
        filterBtn.addEventListener('click', () => {
            openFilterEditor({
                title: '筛选搜索结果',
                fields: getFieldsForView('search'),
                initial: store.get().filter?.search || null,
                tracks: store.get().search.results?.['1']?.items || [],
                onApply: (tree) => {
                    store.update({ filter: { ...store.get().filter, search: tree } });
                    store.persist();
                    if (tree && treeHasDynamicField(tree)) {
                        const items = store.get().search.results?.['1']?.items || [];
                        void runWikiForTracks(ctx, items);
                    }
                },
            });
        });
        tabsEl.appendChild(filterBtn);

        bodyEl = el('div', { class: 'search-body' });
        root.appendChild(tabsEl);
        root.appendChild(bodyEl);
    }

    function syncTabs(type) {
        if (!tabsEl) return;
        tabsEl.querySelectorAll('.search-tab').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.key === type);
        });
        const filterBtn = tabsEl.querySelector('.search-tabs__filter');
        if (filterBtn) filterBtn.style.display = type === '1' ? '' : 'none';
    }

    function renderItems(items, typeKey) {
        let listClass = 'song-list';
        if (typeKey === '1000') listClass += ' song-list--playlist';
        else if (typeKey === '10') listClass += ' song-list--album';
        else if (typeKey === '100') listClass += ' song-list--artist';
        else if (typeKey === '1004') listClass += ' song-list--mv';

        let sourceItems = items;
        if (typeKey === '1' && items.length) {
            const filterTree = store.get().filter?.search || null;
            if (filterTree) {
                const filterCtx = buildFilterContext(items, {
                    downloads: store.get().downloads,
                    queue: store.get().queue.tracks,
                    wikiMap: store.get().wikiMap,
                });
                sourceItems = items.filter((it) => evaluate(filterTree, it, filterCtx));
            }
        }

        const list = el('div', { class: listClass });
        if (typeKey === '1') maybeAddDetailHeader(list);
        const visibleTracks = [];

        for (const item of sourceItems) {
            if (typeKey === '100') {
                list.appendChild(ArtistCard(item, {
                    onOpen: () => openArtistDetail(item),
                }));
            } else if (typeKey === '10' || typeKey === '1000') {
                list.appendChild(CollectionCard(item, {
                    onOpen: () => openDetail(item._type, collectionMeta(item)),
                    ctx,
                    preview: typeKey === '1000',
                }));
            } else if (typeKey === '1004') {
                list.appendChild(MvCard(item, {
                    ctx,
                    onOpen: () => {
                        const hash = '#/mv/' + encodeURIComponent(item.id);
                        if (window.location.hash !== hash) {
                            window.location.hash = hash;
                        }
                    },
                }));
            } else {
                list.appendChild(SongRow(item, songRowHandlers(item, ctx)));
                visibleTracks.push(item);
            }
        }

        return { list, visibleTracks };
    }

    function renderAggregate(search, host) {
        const allVisible = [];

        for (const { key, label } of AGG_SECTIONS) {
            const r = search.results[key];
            if (!r) continue;

            const section = el('div', { class: 'search-section' });
            const header = el('div', { class: 'search-section__header' });
            header.appendChild(el('div', { class: 'view-title', text: label }));

            if (r.loaded && r.items.length > 0) {
                const moreBtn = el('button', { class: 'ena-btn ena-btn--sm', text: '查看全部' });
                moreBtn.addEventListener('click', () => {
                    ctx.searchActions.switchTab(key);
                });
                header.appendChild(moreBtn);
            }

            section.appendChild(header);

            if (r.loading) {
                section.appendChild(LoadingState(`正在搜索${label}…`));
            } else if (r.error) {
                section.appendChild(ErrorState(r.error, () => {
                    ctx.searchActions.loadType(search.keyword, key, 1);
                }));
            } else if (!r.items.length) {
                section.appendChild(EmptyState(`没有找到相关${label}`, 'search'));
            } else {
                const slice = key === '1' ? r.items.slice(0, AGG_SINGLE_LIMIT) : r.items;
                const { list, visibleTracks } = renderItems(slice, key);
                section.appendChild(list);
                for (const t of visibleTracks) allVisible.push(t);
            }

            host.appendChild(section);

            if (key === '100' || key === '10' || key === '1004') {
                const list = section.querySelector('.song-list');
                if (list) trimToFirstRow(list);
            }
        }

        store.setVisibleTracks(allVisible);
    }

    function renderSingleType(search, host) {
        const typeKey = search.type;
        const r = search.results[typeKey];

        if (!r || r.loading) {
            host.appendChild(LoadingState('正在搜索…'));
            store.setVisibleTracks([]);
            return;
        }

        if (r.error) {
            host.appendChild(ErrorState(r.error, () => {
                ctx.searchActions.loadType(search.keyword, typeKey, 1);
            }));
            store.setVisibleTracks([]);
            return;
        }

        if (!r.items.length) {
            host.appendChild(EmptyState('没有找到匹配结果', 'search'));
            store.setVisibleTracks([]);
            return;
        }

        const total = r.total || r.items.length;
        const totalEl = tabsEl.querySelector('.search-tabs__total');
        if (totalEl) {
            totalEl.textContent = `共获取到 ${total} 个结果`;
        }

        const { list, visibleTracks } = renderItems(r.items, typeKey);
        host.appendChild(list);
        store.setVisibleTracks(visibleTracks);
        store.setAllTracks(visibleTracks);
        store.setFilteredTracks(visibleTracks);

        const perPage = store.get().settings.perPage;
        const totalPages = total > 0 ? Math.ceil(total / perPage) : 0;
        if (totalPages > 1) {
            host.appendChild(Pagination({
                page: r.page || 1,
                totalPages,
                onPage: (p) => ctx.searchActions.loadType(search.keyword, typeKey, p),
            }));
        }
    }

    function render() {
        const state = store.get();
        const search = state.search;
        const filter = state.filter?.search || null;
        const wikiMap = state.wikiMap;
        const songView = state.settings.songView;
        if (search === lastSearch && filter === lastFilter && wikiMap === lastWikiMap && songView === lastSongView) return;
        lastSearch = search;
        lastFilter = filter;
        lastWikiMap = wikiMap;
        lastSongView = songView;

        root.querySelectorAll('.mosaic-view').forEach((n) => n.__destroy?.());

        if (search.detail) {
            if (homeInstance) {
                homeInstance.destroy?.();
                homeInstance = null;
            }
            tabsEl = null;
            bodyEl = null;
            root.innerHTML = '';
            if (search.detail.kind === 'artist') {
                renderArtistDetail(search.detail);
            } else {
                renderDetail(search.detail);
            }
            return;
        }

        if (!search.keyword) {
            if (!homeInstance) {
                homeInstance = HomeContent(ctx);
            }
            tabsEl = null;
            bodyEl = null;
            root.innerHTML = '';
            root.appendChild(homeInstance.node);
            store.setVisibleTracks([]);
            return;
        }

        if (homeInstance) {
            homeInstance.destroy?.();
            homeInstance = null;
        }

        if (!tabsEl) {
            root.innerHTML = '';
            ensureShell();
        }

        tabsEl.classList.remove('hidden');
        const totalEl = tabsEl.querySelector('.search-tabs__total');
        if (totalEl) totalEl.textContent = '';
        syncTabs(search.type);
        bodyEl.innerHTML = '';

        if (search.type === '0') {
            renderAggregate(search, bodyEl);
        } else {
            renderSingleType(search, bodyEl);
        }
    }

    const unsubscribe = store.subscribe(render);

    return {
        node: root,
        destroy: () => {
            if (homeInstance) {
                homeInstance.destroy?.();
                homeInstance = null;
            }
            root.querySelectorAll('.mosaic-view').forEach((n) => n.__destroy?.());
            unsubscribe();
        },
    };
}

export function LikedView(ctx, options = {}) {
    const { headerHost } = options;
    const { store, player, api } = ctx;
    const root = el('div', { class: 'liked-view' });
    let lastAccount = null;
    let tracks = [];
    let loading = false;
    let loadError = null;
    let page = 1;
    let loaded = false;

    async function loadTracks(uid) {
        loading = true;
        loadError = null;
        render();

        try {
            const { playlists } = await api.userPlaylists(uid);
            const liked = playlists.find((p) => p._specialType === 5);
            if (!liked) {
                loadError = '未找到“我喜欢的音乐”歌单';
                loading = false;
                render();
                return;
            }

            const all = await api.fetchAllPlaylistTracks(liked.id, liked._extra.trackCount || 0);
            tracks = all;
            loaded = true;
            loading = false;
            page = 1;
            render();
        } catch (err) {
            loadError = err.message || '加载失败';
            loading = false;
            render();
        }
    }

    function render() {
        const state = store.get();
        const account = state.account;

        root.querySelectorAll('.mosaic-view').forEach((n) => n.__destroy?.());
        root.innerHTML = '';
        if (headerHost) headerHost.innerHTML = '';

        const filterTree = state.filter?.liked || null;
        let sourceTracks = tracks;
        if (filterTree && tracks.length) {
            const filterCtx = buildFilterContext(tracks, {
                downloads: state.downloads,
                queue: state.queue.tracks,
                wikiMap: state.wikiMap,
            });
            sourceTracks = tracks.filter((t, idx) => evaluate(filterTree, t, { ...filterCtx, index: idx }));
        }

        const playAllBtn = el('button', {
            class: 'ena-btn ena-btn--sm ena-btn--primary',
            title: '播放全部',
        }, icon('play', true), el('span', { text: '播放全部' }));
        playAllBtn.disabled = !account.connected || !sourceTracks.length;
        playAllBtn.addEventListener('click', () => {
            if (!sourceTracks.length) return;
            player.setQueue(sourceTracks, 0, true);
            Toast(`开始播放 ${sourceTracks.length} 首`, 'success', 1600);
        });

        const downloadAllBtn = el('button', {
            class: 'ena-btn ena-btn--sm',
            title: '下载全部',
        }, icon('download'), el('span', { text: '下载全部' }));
        downloadAllBtn.disabled = !account.connected || !sourceTracks.length;
        downloadAllBtn.addEventListener('click', () => {
            if (!sourceTracks.length) return;
            openBatchAddModal(sourceTracks, ctx, 'append');
        });

        const refreshBtn = el('button', {
            class: 'ena-btn ena-btn--sm',
            title: '刷新',
        }, icon('refresh'), el('span', { text: '刷新' }));
        refreshBtn.disabled = !account.connected;
        refreshBtn.addEventListener('click', () => {
            loaded = false;
            loadTracks(account.uid);
        });

        const filterBtn = el('button', {
            class: 'ena-btn ena-btn--sm',
            title: '筛选',
        }, icon('filter'), el('span', { text: '筛选' }));
        filterBtn.disabled = !account.connected || !tracks.length;
        filterBtn.addEventListener('click', () => {
            openFilterEditor({
                title: '筛选收藏的音乐',
                fields: getFieldsForView('liked'),
                initial: store.get().filter?.liked || null,
                tracks,
                onApply: (tree) => {
                    store.update({
                        filter: { ...store.get().filter, liked: tree },
                    });
                    store.persist();
                    if (tree && treeHasDynamicField(tree)) {
                        void runWikiForTracks(ctx, tracks);
                    }
                },
            });
        });

        const countText = filterTree
            ? `共 ${sourceTracks.length} / ${tracks.length} 首`
            : `共 ${tracks.length} 首`;
        const countEl = el('span', {
            class: 'view-header__count search-tabs__liked-count',
            text: countText,
        });

        if (headerHost) {
            headerHost.appendChild(countEl);
            headerHost.appendChild(playAllBtn);
            headerHost.appendChild(downloadAllBtn);
            headerHost.appendChild(filterBtn);
            headerHost.appendChild(refreshBtn);
        } else {
            const header = el('div', { class: 'view-header' });
            const left = el('div', { class: 'view-header__left' });
            left.appendChild(el('div', { class: 'view-title', text: '收藏的音乐' }));
            left.appendChild(playAllBtn);
            left.appendChild(downloadAllBtn);
            left.appendChild(filterBtn);
            left.appendChild(refreshBtn);
            header.appendChild(left);
            header.appendChild(countEl);
            root.appendChild(header);
        }

        if (!account.connected) {
            root.appendChild(EmptyState('请先连接网易云账户', 'user'));
            store.setVisibleTracks([]);
            return;
        }

        if (loading && !loaded) {
            root.appendChild(LoadingState('正在加载收藏的音乐…'));
            store.setVisibleTracks([]);
            return;
        }

        if (loadError) {
            root.appendChild(ErrorState(loadError, () => loadTracks(account.uid)));
            store.setVisibleTracks([]);
            return;
        }

        if (!tracks.length) {
            root.appendChild(EmptyState('收藏的音乐为空', 'heart'));
            store.setVisibleTracks([]);
            return;
        }

        if (!sourceTracks.length) {
            root.appendChild(EmptyState('没有符合筛选条件的歌曲', 'search'));
            store.setVisibleTracks([]);
            return;
        }

        const perPage = state.settings.perPage;
        const totalPages = Math.max(1, Math.ceil(sourceTracks.length / perPage));
        const currentPage = Math.min(Math.max(1, page), totalPages);
        const start = (currentPage - 1) * perPage;
        const isMosaic = store.get().settings.songView === 'mosaic' && sourceTracks.length >= 30;
        const slice = isMosaic ? sourceTracks : sourceTracks.slice(start, start + perPage);

        store.setVisibleTracks(slice);
        store.setAllTracks(tracks);
        store.setFilteredTracks(sourceTracks);

        if (isMosaic) {
            const mosaicView = MosaicView(sourceTracks, {
                ctx,
                getHandlers: (song) => songRowHandlers(song, ctx),
            });
            root.appendChild(mosaicView.node);
        } else {
            const list = el('div', { class: 'song-list' });
            maybeAddDetailHeader(list);
            for (const song of slice) {
                list.appendChild(SongRow(song, songRowHandlers(song, ctx)));
            }
            root.appendChild(list);
        }

        if (!isMosaic && totalPages > 1) {
            root.appendChild(Pagination({
                page: currentPage,
                totalPages,
                onPage: (p) => {
                    page = p;
                    render();
                },
            }));
        }
    }

    let lastFilter = null;
    let lastWikiMap = null;
    let lastSongView = null;

    const unsubscribe = store.subscribe((state) => {
        const account = state.account;
        const filter = state.filter?.liked || null;
        const wikiMap = state.wikiMap;
        const songView = state.settings.songView;

        const accountChanged = !lastAccount
            || lastAccount.uid !== account.uid
            || lastAccount.connected !== account.connected;
        const filterChanged = lastFilter !== filter;
        const wikiChanged = wikiMap !== lastWikiMap;
        const songViewChanged = lastSongView !== songView;

        if (!accountChanged && !filterChanged && !wikiChanged && !songViewChanged) return;

        lastAccount = { uid: account.uid, connected: account.connected };
        lastFilter = filter;
        lastWikiMap = wikiMap;
        lastSongView = songView;

        if (account.connected && !loaded && !loading) {
            loadTracks(account.uid);
        } else if (!account.connected) {
            loaded = false;
            tracks = [];
            loadError = null;
            render();
        } else if (filterChanged) {
            page = 1;
            render();
        } else if (wikiChanged || songViewChanged) {
            render();
        }
    });

    return {
        node: root,
        destroy: () => {
            root.querySelectorAll('.mosaic-view').forEach((n) => n.__destroy?.());
            unsubscribe();
        },
    };
}

export function QueueView(ctx) {
    const { store, player } = ctx;
    const root = el('div', { class: 'queue-view' });

    const toolbar = el('div', { class: 'view-toolbar' });
    function locateQueueCurrent() {
        const cur = store.get().queue;
        const song = cur.currentIndex >= 0 ? cur.tracks[cur.currentIndex] : null;
        if (!song) return;
        const id = String(song.id);

        const find = () => {
            const rows = songListEl.querySelectorAll('.song-row');
            for (const row of rows) {
                if (row.dataset.id === id) {
                    row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
                    return true;
                }
            }
            return false;
        };

        if (find()) return;

        const perPage = store.get().settings.perPage;
        const filtered = store.get().filteredTracks || [];
        let pos = -1;
        for (let i = 0; i < filtered.length; i++) {
            if (String(filtered[i].id) === id) { pos = i; break; }
        }
        if (pos < 0) return;
        const targetPage = Math.floor(pos / perPage) + 1;
        store.update({ queuePage: targetPage });
        let attempts = 0;
        const retry = () => {
            if (find()) return;
            if (attempts++ < 20) setTimeout(retry, 50);
        };
        setTimeout(retry, 60);
    }

    const searchWrap = el('div', { class: 'view-search' });
    const searchInputWrap = el('div', { class: 'ena-input-wrap' });
    const searchIcon = icon('search');
    searchIcon.setAttribute('class', 'ena-input-icon');
    const searchInput = el('input', {
        type: 'text',
        class: 'ena-input ena-input--icon',
        placeholder: '搜索歌曲或艺人…',
        value: store.get().queueSearch || '',
    });
    searchInput.addEventListener('input', (e) => {
        store.update({ queueSearch: e.target.value, queuePage: 1 });
    });
    searchInputWrap.appendChild(searchIcon);
    searchInputWrap.appendChild(searchInput);
    searchWrap.appendChild(searchInputWrap);
    toolbar.appendChild(searchWrap);

    const locateBtn = el('button', { class: 'ena-btn ena-btn--sm' }, icon('locate'), el('span', { text: '定位' }));
    locateBtn.addEventListener('click', () => locateQueueCurrent());
    toolbar.appendChild(locateBtn);

    const filterBtn = el('button', { class: 'ena-btn ena-btn--sm' }, icon('filter'), el('span', { text: '筛选' }));
    filterBtn.addEventListener('click', () => {
        openFilterEditor({
            title: '筛选播放队列',
            fields: getFieldsForView('queue'),
            initial: store.get().filter?.queue || null,
            tracks: store.get().queue.tracks,
            onApply: (tree) => {
                store.update({
                    filter: { ...store.get().filter, queue: tree },
                    queuePage: 1,
                });
                store.persist();
                if (tree && treeHasDynamicField(tree)) {
                    void runWikiForTracks(ctx, store.get().queue.tracks);
                }
            },
        });
    });
    toolbar.appendChild(filterBtn);

    const removeBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '移除');
    removeBtn.addEventListener('click', () => {
        const state = store.get();
        const ids = new Set(state.selection.map((s) => s.id).filter(Boolean));
        if (!ids.size) return;
        const q = state.queue;
        const tracks = q.tracks.filter((t) => !ids.has(t.id));
        const removedCurrent = q.currentIndex >= 0 && ids.has(q.tracks[q.currentIndex]?.id);
        let currentIndex = q.currentIndex;

        if (removedCurrent) {
            currentIndex = -1;
            player.audio.pause();
            player.audio.removeAttribute('src');
        } else if (currentIndex >= 0) {
            const before = q.tracks.slice(0, currentIndex).filter((t) => ids.has(t.id)).length;
            currentIndex -= before;
        }

        store.update({
            queue: {
                ...q,
                tracks,
                currentIndex: tracks.length ? Math.min(Math.max(currentIndex, 0), tracks.length - 1) : -1,
                isPlaying: removedCurrent ? false : q.isPlaying,
                currentTime: removedCurrent ? 0 : q.currentTime,
                duration: removedCurrent ? 0 : q.duration,
            },
            selection: state.selection.filter((s) => !ids.has(s.id)),
        });
        store.persist();
    });
    toolbar.appendChild(removeBtn);

    const clearBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '清空');
    clearBtn.addEventListener('click', async () => {
        const ok = await confirmDialog('确定清空播放队列吗？');
        if (!ok) return;
        store.update({
            queue: { ...store.get().queue, tracks: [], currentIndex: -1, isPlaying: false, currentTime: 0, duration: 0 },
            queuePage: 1,
        });
        player.audio.pause();
        player.audio.removeAttribute('src');
        store.persist();
    });
    toolbar.appendChild(clearBtn);

    root.appendChild(toolbar);

    const listHost = el('div');
    root.appendChild(listHost);

    const songListEl = el('div', { class: 'song-list' });
    const paginationHost = el('div');
    listHost.appendChild(songListEl);
    listHost.appendChild(paginationHost);

    let lastTracks = null;
    let lastIndex = -1;
    let lastPlaying = null;
    let lastSearch = null;
    let lastPage = null;
    let lastPerPage = null;
    let lastFilter = null;
    let lastWikiMap = null;
    let gestures = null;

    function render() {
        const state = store.get();
        const q = state.queue;
        const search = state.queueSearch || '';
        const page = state.queuePage || 1;
        const perPage = state.settings.perPage;

        if (searchInput.value !== search) searchInput.value = search;

        const hasTracks = q.tracks.length > 0;
        searchInput.disabled = !hasTracks;
        clearBtn.disabled = !hasTracks;
        const selectedInQueue = state.selection.some((s) => q.tracks.some((t) => t.id === s.id));
        removeBtn.disabled = !hasTracks || !selectedInQueue;

        const filter = state.filter?.queue || null;

        if (
            q.tracks === lastTracks &&
            q.currentIndex === lastIndex &&
            q.isPlaying === lastPlaying &&
            search === lastSearch &&
            page === lastPage &&
            perPage === lastPerPage &&
            filter === lastFilter &&
            state.wikiMap === lastWikiMap
        ) return;

        lastTracks = q.tracks;
        lastIndex = q.currentIndex;
        lastPlaying = q.isPlaying;
        lastSearch = search;
        lastPage = page;
        lastPerPage = perPage;
        lastFilter = filter;
        lastWikiMap = state.wikiMap;

        songListEl.innerHTML = '';
        paginationHost.innerHTML = '';

        if (!q.tracks.length) {
            const emptyEl = EmptyState('队列为空', 'list');
            emptyEl.style.gridColumn = '1 / -1';
            songListEl.appendChild(emptyEl);
            store.setVisibleTracks([]);
            return;
        }

        const filterCtx = filter ? buildFilterContext(q.tracks, {
            downloads: state.downloads,
            queue: q.tracks,
            currentIndex: q.currentIndex,
            isPlaying: q.isPlaying,
            wikiMap: state.wikiMap,
        }) : null;

        const items = [];
        q.tracks.forEach((song, idx) => {
            if (!matchSearch(song, search)) return;
            if (filter && filterCtx && !evaluate(filter, song, { ...filterCtx, index: idx })) return;
            items.push({ song, index: idx });
        });

        if (!items.length) {
            const emptyEl = EmptyState('没有匹配的歌曲', 'search');
            emptyEl.style.gridColumn = '1 / -1';
            songListEl.appendChild(emptyEl);
            store.setVisibleTracks([]);
            return;
        }

        const totalPages = Math.max(1, Math.ceil(items.length / perPage));
        const currentPage = Math.min(Math.max(1, page), totalPages);
        const start = (currentPage - 1) * perPage;
        const slice = items.slice(start, start + perPage);

        store.setVisibleTracks(slice.map((it) => it.song));
        store.setAllTracks(q.tracks);
        store.setFilteredTracks(items.map((it) => it.song));

        for (const { song, index } of slice) {
            const row = SongRow(song, songRowHandlers(song, ctx, {
                hidePlayNextMenu: true,
                onPlay: () => player.playAt(index),
                onRemove: () => removeAt(index),
            }));

            if (index === q.currentIndex) {
                row.classList.add('is-current');
                if (q.isPlaying) row.classList.add('is-playing');
            }

            row.dataset.index = String(index);
            if (!row.querySelector('.song-index')) {
                const idxEl = el('span', { class: 'song-index', text: String(index + 1) });
                const checkbox = row.querySelector('.song-select');
                const ref = checkbox || row.firstElementChild;
                if (ref) ref.insertAdjacentElement('afterend', idxEl);
                else row.appendChild(idxEl);
            }
            songListEl.appendChild(row);
        }

        if (!gestures) {
            gestures = attachListGestures(songListEl, {
                kind: 'queue',
                canReorder: () => !search && !filter,
            });
        }

        if (totalPages > 1) {
            paginationHost.appendChild(Pagination({
                page: currentPage,
                totalPages,
                onPage: (p) => store.update({ queuePage: p }),
            }));
        }
    }

    function removeAt(index) {
        const q = store.get().queue;
        const tracks = [...q.tracks];
        const wasCurrent = index === q.currentIndex;
        tracks.splice(index, 1);

        if (tracks.length === 0) {
            player.audio.pause();
            player.audio.removeAttribute('src');
            store.update({
                queue: { ...q, tracks: [], currentIndex: -1, isPlaying: false, currentTime: 0, duration: 0 },
                queuePage: 1,
            });
            store.persist();
            return;
        }

        if (wasCurrent) {
            const nextIndex = Math.min(index, tracks.length - 1);
            store.update({ queue: { ...q, tracks } });
            player.playAt(nextIndex);
            return;
        }

        const currentIndex = index < q.currentIndex ? q.currentIndex - 1 : q.currentIndex;
        store.update({ queue: { ...q, tracks, currentIndex } });
        store.persist();
    }

    const unsubscribe = store.subscribe(render);

    return {
        node: root,
        destroy: () => {
            if (gestures) {
                gestures.destroy();
                gestures = null;
            }
            unsubscribe();
        },
    };
}

export function MyFavoritesView(ctx) {
    const { store, api } = ctx;
    const root = el('div', { class: 'myfavorites-view' });

    const TABS = [
        { key: 'liked', label: '收藏的音乐' },
        { key: 'artists', label: '关注的歌手' },
        { key: 'created', label: '创建的歌单' },
        { key: 'collected', label: '收藏的歌单' },
    ];

    let lastAccount = null;
    let activeTab = store.get().favoritesTab || 'liked';
    let artists = [];
    let createdPlaylists = [];
    let collectedPlaylists = [];
    let loading = false;
    let loadError = null;
    let loaded = false;
    let likedInstance = null;
    const pages = { artists: 1, created: 1, collected: 1 };

    const tabsEl = el('div', { class: 'search-tabs' });
    const tabsNav = el('div', { class: 'search-tabs__nav' });
    const totalEl = el('div', { class: 'search-tabs__total' });
    const likedHeaderEl = el('div', { class: 'search-tabs__liked-header hidden' });

    for (const t of TABS) {
        const btn = el('button', {
            class: 'search-tab',
            text: t.label,
            dataset: { key: t.key },
        });
        btn.addEventListener('click', () => {
            if (activeTab === t.key) return;
            activeTab = t.key;
            store.setFavoritesTab(t.key);
            render();
        });
        tabsNav.appendChild(btn);
    }

    tabsEl.appendChild(tabsNav);
    tabsEl.appendChild(likedHeaderEl);
    tabsEl.appendChild(totalEl);

    const bodyEl = el('div', { class: 'myfavorites-body' });

    root.appendChild(tabsEl);
    root.appendChild(bodyEl);

    async function fetchAllFollows(uid) {
        const all = [];
        const limit = 100;
        let offset = 0;
        for (let i = 0; i < 10; i++) {
            const result = await api.userFollows(uid, { limit, offset });
            all.push(...result.follows);
            if (!result.more) break;
            offset += limit;
        }
        return all;
    }

    async function loadData(uid) {
        loading = true;
        loadError = null;
        render();

        try {
            const [followsList, playlistResult] = await Promise.all([
                fetchAllFollows(uid),
                api.userPlaylists(uid),
            ]);

            artists = followsList.filter((u) => u.userType === 2);
            artists = await Promise.all(artists.map(async (u) => {
                if (u.musicSize || u.albumSize) return u;
                let artistId = u.artistId;
                if (!artistId) {
                    try {
                        const netease = api.adapters && api.adapters.netease;
                        if (netease) {
                            const data = await netease.request('/user/detail', { uid: u.uid });
                            artistId = data?.profile?.artistId || data?.profile?.artist?.id;
                        }
                    } catch {}
                }
                if (!artistId) return u;
                try {
                    const netease = api.adapters && api.adapters.netease;
                    if (netease) {
                        const detail = await netease.request('/artist/detail', { id: artistId });
                        const a = detail?.data?.artist;
                        if (a) {
                            return {
                                ...u,
                                artistId: String(artistId),
                                musicSize: a.musicSize ?? 0,
                                albumSize: a.albumSize ?? 0,
                                nickname: a.name || u.nickname,
                                avatarUrl: a.cover || a.avatar || u.avatarUrl,
                            };
                        }
                    }
                } catch {}
                return { ...u, artistId: String(artistId) };
            }));

            const allPlaylists = playlistResult.playlists || [];
            createdPlaylists = allPlaylists.filter((p) =>
                String(p._creatorId) === String(uid)
            );
            collectedPlaylists = allPlaylists.filter((p) =>
                String(p._creatorId) !== String(uid)
            );

            loaded = true;
            loading = false;
            pages.artists = 1;
            pages.created = 1;
            pages.collected = 1;
            render();
        } catch (err) {
            loadError = err.message || '加载失败';
            loading = false;
            render();
        }
    }

    function syncTabs() {
        tabsNav.querySelectorAll('.search-tab').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.key === activeTab);
        });
        const isLiked = activeTab === 'liked';
        likedHeaderEl.classList.toggle('hidden', !isLiked);
        totalEl.classList.toggle('hidden', isLiked);
    }

    function setTotal(text) {
        if (totalEl.textContent !== text) totalEl.textContent = text;
    }

    async function resolveArtistId(item) {
        if (item.artistId) return String(item.artistId);
        const netease = api.adapters && api.adapters.netease;
        if (!netease) return '';
        try {
            const data = await netease.request('/user/detail', { uid: item.uid });
            const artistId = data?.profile?.artistId || data?.profile?.artist?.id;
            if (artistId) return String(artistId);
        } catch {}
        return '';
    }

    function renderArtistCard(item) {
        const meta = {
            id: item.artistId || item.uid,
            title: item.nickname || '',
            pic: item.avatarUrl || '',
            _type: 'artist',
            _extra: {
                musicSize: item.musicSize || 0,
                albumSize: item.albumSize || 0,
            },
        };
        return ArtistCard(meta, {
            onOpen: async () => {
                const artistId = await resolveArtistId(item);
                if (!artistId) {
                    Toast('无法获取该歌手的详情', 'warning', 1600);
                    return;
                }
                ctx.searchActions.openArtist(artistId, {
                    id: artistId,
                    title: item.nickname || '',
                    pic: item.avatarUrl || '',
                });
            },
        });
    }

    function renderPlaylistCard(item) {
        return CollectionCard(item, {
            ctx,
            preview: true,
            onOpen: () => {
                ctx.searchActions.openDetail('playlist', {
                    id: item.id,
                    title: item.title,
                    artist: item.artist,
                    pic: item.pic,
                    trackCount: item._extra?.trackCount || 0,
                    description: item._extra?.description || '',
                });
            },
        });
    }

    function renderTab() {
        if (activeTab !== 'liked' && likedInstance) {
            likedInstance.destroy?.();
            likedInstance = null;
        }

        if (activeTab === 'liked') {
            bodyEl.innerHTML = '';
            if (!likedInstance) likedInstance = LikedView(ctx, { headerHost: likedHeaderEl });
            bodyEl.appendChild(likedInstance.node);
            return;
        }

        bodyEl.innerHTML = '';

        const perPage = store.get().settings.perPage;
        let items;
        let emptyText;
        let emptyIcon;
        let isArtistTab = false;

        if (activeTab === 'artists') {
            items = artists;
            emptyText = '暂无关注的歌手';
            emptyIcon = 'user';
            isArtistTab = true;
            setTotal(`共 ${items.length} 位歌手`);
        } else if (activeTab === 'created') {
            items = createdPlaylists;
            emptyText = '暂无创建的歌单';
            emptyIcon = 'list';
            setTotal(`共 ${items.length} 个歌单`);
        } else {
            items = collectedPlaylists;
            emptyText = '暂无收藏的歌单';
            emptyIcon = 'list';
            setTotal(`共 ${items.length} 个歌单`);
        }

        if (!items.length) {
            bodyEl.appendChild(EmptyState(emptyText, emptyIcon));
            return;
        }

        const listClass = isArtistTab
            ? 'song-list song-list--artist'
            : 'song-list song-list--playlist';

        const list = el('div', { class: listClass });

        const totalPages = Math.max(1, Math.ceil(items.length / perPage));
        const page = Math.min(Math.max(1, pages[activeTab] || 1), totalPages);
        const start = (page - 1) * perPage;
        const slice = items.slice(start, start + perPage);

        for (const item of slice) {
            list.appendChild(isArtistTab ? renderArtistCard(item) : renderPlaylistCard(item));
        }

        bodyEl.appendChild(list);

        if (totalPages > 1) {
            bodyEl.appendChild(Pagination({
                page,
                totalPages,
                onPage: (p) => {
                    pages[activeTab] = p;
                    renderTab();
                },
            }));
        }
    }

    function render() {
        const state = store.get();
        const account = state.account;

        syncTabs();

        if (!account.connected) {
            setTotal('');
            bodyEl.innerHTML = '';
            bodyEl.appendChild(EmptyState('请先连接网易云账户', 'user'));
            return;
        }

        if (activeTab === 'liked') {
            renderTab();
            return;
        }

        if (loading && !loaded) {
            setTotal('');
            bodyEl.innerHTML = '';
            bodyEl.appendChild(LoadingState('正在加载收藏…'));
            return;
        }

        if (loadError) {
            setTotal('');
            bodyEl.innerHTML = '';
            bodyEl.appendChild(ErrorState(loadError, () => loadData(account.uid)));
            return;
        }

        renderTab();
    }

    const unsubscribe = store.subscribe((state) => {
        const account = state.account;
        const externalTab = state.favoritesTab;
        const tabChanged = externalTab && externalTab !== activeTab;
        const accountChanged = !lastAccount
            || lastAccount.uid !== account.uid
            || lastAccount.connected !== account.connected;

        if (!accountChanged && !tabChanged) return;

        lastAccount = { uid: account.uid, connected: account.connected };

        if (tabChanged) {
            activeTab = externalTab;
        }

        if (account.connected && !loaded && !loading) {
            loadData(account.uid);
        } else if (!account.connected) {
            loaded = false;
            artists = [];
            createdPlaylists = [];
            collectedPlaylists = [];
            loadError = null;
            render();
        } else if (tabChanged) {
            render();
        }
    });

    return {
        node: root,
        destroy: () => {
            if (likedInstance) {
                likedInstance.destroy?.();
                likedInstance = null;
            }
            unsubscribe();
        },
    };
}

async function runHistoryForTracks(ctx, tracks) {
    const store = ctx.store;
    try {
        const all = await getAllTracks();
        const idx = buildHistoryIndex(all);
        const paths = collectHistoryPaths(idx);
        store.update({ historyIndex: idx, historyPaths: paths, historyReady: true });
    } catch {
        store.update({ historyReady: true });
    }
}

export function openConditionSelect(ctx, options = {}) {
    try {
        _openConditionSelectInner(ctx, options);
    } catch (err) {
        console.error('[openConditionSelect]', err);
        Toast('条件选择出错：' + (err && err.message ? err.message : '未知错误'), 'danger', 2600);
    }
}

function _openConditionSelectInner(ctx, options = {}) {
    const { store } = ctx;
    const state = store.get();
    const pool = Array.isArray(options.pool) && options.pool.length
        ? options.pool
        : (Array.isArray(state.allTracks) && state.allTracks.length
            ? state.allTracks
            : (Array.isArray(state.visibleTracks) ? state.visibleTracks : []));
    if (!pool.length) {
        Toast('当前视图没有可选的条目', 'warning', 1600);
        return;
    }

    const view = state.view;
    let fieldsKey = 'search';
    if (view === 'queue') fieldsKey = 'queue';
    else if (view === 'downloads') fieldsKey = 'downloads';
    else if (view === 'myfavorites') fieldsKey = 'liked';

    const fields = getFieldsForView(fieldsKey);
    if (!fields.length) {
        Toast('当前视图不支持条件选择', 'warning', 1600);
        return;
    }

    const filterCtx = buildFilterContext(pool, {
        downloads: state.downloads,
        queue: state.queue.tracks,
        wikiMap: state.wikiMap,
    });

    function applyAction(tree, action) {
        if (!tree) {
            if (action === 'replace') {
                store.clearSelection();
                Toast('已清空选择', 'info', 1400);
                return true;
            }
            Toast('请先添加条件', 'warning', 1600);
            return false;
        }
        const selected = pool.filter((s) => evaluate(tree, s, filterCtx));
        if (action === 'add') {
            if (!selected.length) {
                Toast('没有符合条件的条目', 'warning', 1600);
                return false;
            }
            const beforeSize = store.get().selection.length;
            const before = new Set(store.get().selection.map((x) => x.id));
            store.addSelection(selected);
            const after = store.get().selection.length;
            const added = after - beforeSize;
            if (added <= 0) {
                Toast('所选条件没有新增条目', 'warning', 1600);
                return true;
            }
            Toast('已添加 ' + added + ' 首到选择（共 ' + after + ' 首）', 'success', 1600);
            return true;
        }
        if (action === 'replace') {
            store.update({ selection: selected.slice() });
            if (!selected.length) {
                Toast('没有符合条件的条目，已清空选择', 'info', 1600);
            } else {
                Toast('已选择 ' + selected.length + ' 首', 'success', 1600);
            }
            return true;
        }
        return true;
    }

    openFilterEditor({
        title: '条件选择',
        fields,
        initial: null,
        tracks: pool,
        customActions: [
            {
                text: '添加选择',
                primary: false,
                onApply: (tree) => applyAction(tree, 'add'),
            },
            {
                text: '替换已选',
                primary: true,
                onApply: (tree) => applyAction(tree, 'replace'),
            },
        ],
        onApply: () => {},
    });
}

function openQuickDownloadSettingsModal(ctx) {
    const { store, config } = ctx;
    const get = () => store.get().settings;

    function patchSettings(patch) {
        store.update({ settings: { ...get(), ...patch } });
        store.persist();
    }

    const body = el('div', { class: 'download-settings-modal' });

    {
        const supported = supportsFileSystemAccess();
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '下载方式' }));
        const blobInput = el('input', { type: 'radio', name: 'quick-dl-mode' });
        const streamInput = el('input', { type: 'radio', name: 'quick-dl-mode' });
        if (!supported) streamInput.disabled = true;
        const currentMode = get().downloadMode === 'stream' && supported ? 'stream' : 'blob';
        blobInput.checked = currentMode === 'blob';
        streamInput.checked = currentMode === 'stream';
        blobInput.addEventListener('change', () => {
            if (blobInput.checked) patchSettings({ downloadMode: 'blob' });
        });
        streamInput.addEventListener('change', () => {
            if (streamInput.checked) patchSettings({ downloadMode: 'stream' });
        });
        group.appendChild(el('div', { class: 'ena-radio-group' },
            el('label', { class: 'ena-radio' },
                blobInput, el('span', { class: 'dot' }), el('span', { text: '内存缓存' })),
            el('label', { class: 'ena-radio' },
                streamInput, el('span', { class: 'dot' }), el('span', { text: '直接流式下载到本地' }))
        ));
        if (!supported) {
            group.appendChild(el('div', {
                class: 'setting-hint',
                text: '当前浏览器不支持 File System Access API，只能使用内存缓存。',
            }));
        }
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '本地目录' }));
        const nameEl = el('div', { class: 'setting-dir-name', text: get().downloadDirName || '未选择目录' });
        const pickBtn = el('button', { class: 'ena-btn ena-btn--sm', type: 'button', text: '选择目录' });
        pickBtn.addEventListener('click', async () => {
            if (!supportsFileSystemAccess()) {
                Toast('当前浏览器不支持', 'warning', 1600);
                return;
            }
            try {
                const handle = await pickDownloadDir();
                const name = handle.name || '';
                patchSettings({ downloadDirName: name });
                nameEl.textContent = name;
                Toast('已选择目录：' + name, 'success', 1800);
            } catch (err) {
                if (err.name === 'AbortError') return;
                Toast('选择目录失败：' + err.message, 'danger', 2600);
            }
        });
        const clearBtn = el('button', { class: 'ena-btn ena-btn--sm', type: 'button', text: '清除目录' });
        clearBtn.addEventListener('click', async () => {
            await clearSavedDir();
            patchSettings({ downloadDirName: '' });
            nameEl.textContent = '未选择目录';
            Toast('已清除本地目录', 'success', 1400);
        });
        group.appendChild(el('div', { class: 'setting-dir-row' }, nameEl, pickBtn, clearBtn));
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '视频保存位置' }));
        const defs = [
            { id: 'same', label: '与音频同路径' },
            { id: 'separate', label: '单独保存在 MV 子目录' },
        ];
        const opts = el('div', { class: 'ena-radio-group' });
        for (const def of defs) {
            const input = el('input', { type: 'radio', name: 'quick-dl-mv-dir' });
            input.checked = (get().mvDirMode || 'same') === def.id;
            input.addEventListener('change', () => {
                if (input.checked) patchSettings({ mvDirMode: def.id });
            });
            opts.appendChild(el('label', { class: 'ena-radio' },
                input, el('span', { class: 'dot' }), el('span', { text: def.label })));
        }
        group.appendChild(opts);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        const label = el('div', { class: 'setting-label', text: '下载线程数：' + get().downloadThreads });
        const range = el('input', {
            type: 'range',
            class: 'ena-range',
            min: '1',
            max: '64',
            step: '1',
            value: String(get().downloadThreads),
        });
        range.addEventListener('input', () => {
            label.textContent = '下载线程数：' + range.value;
        });
        range.addEventListener('change', () => {
            patchSettings({ downloadThreads: Number(range.value) });
        });
        group.appendChild(label);
        group.appendChild(range);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        const label = el('div', { class: 'setting-label', text: '同时下载数量：' + get().concurrency });
        const range = el('input', {
            type: 'range',
            class: 'ena-range',
            min: '1',
            max: '10',
            step: '1',
            value: String(get().concurrency),
        });
        range.addEventListener('input', () => {
            label.textContent = '同时下载数量：' + range.value;
        });
        range.addEventListener('change', () => {
            patchSettings({ concurrency: Number(range.value) });
        });
        group.appendChild(label);
        group.appendChild(range);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '命名格式' }));
        const input = el('input', {
            type: 'text',
            class: 'ena-input setting-format-input',
            placeholder: '{title} - {artist}',
            value: get().namingFormat || '',
        });
        input.addEventListener('input', () => {
            patchSettings({ namingFormat: input.value });
        });
        group.appendChild(input);
        group.appendChild(el('div', {
            class: 'setting-hint',
            text: '可用占位符：{title} 歌曲名、{artist} 歌手名、{album} 专辑名',
        }));
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '批量下载文件名序号' }));
        const cb = el('input', { type: 'checkbox' });
        cb.checked = !!get().batchFilenameSeq;
        const cbLabel = el('label', { class: 'ena-checkbox' },
            cb, el('span', { class: 'box' }),
            el('span', { text: '为批量下载的歌曲和歌词文件名添加序号' })
        );
        group.appendChild(el('div', { class: 'setting-checkboxes' }, cbLabel));
        group.appendChild(el('div', { class: 'setting-sublabel', text: '序号格式' }));
        const FORMATS = [
            { id: '(n)', label: '(1)' },
            { id: 'n.', label: '1.' },
            { id: 'n)', label: '1)' },
            { id: '[n]', label: '[1]' },
            { id: 'n-', label: '1-' },
        ];
        const fmtOpts = el('div', { class: 'ena-radio-group' });
        for (const fmt of FORMATS) {
            const input = el('input', { type: 'radio', name: 'quick-dl-seq-format' });
            input.checked = (get().batchFilenameSeqFormat || '(n)') === fmt.id;
            input.addEventListener('change', () => {
                if (input.checked) patchSettings({ batchFilenameSeqFormat: fmt.id });
            });
            fmtOpts.appendChild(el('label', { class: 'ena-radio' },
                input, el('span', { class: 'dot' }), el('span', { text: fmt.label })));
        }
        cb.addEventListener('change', () => {
            patchSettings({ batchFilenameSeq: cb.checked });
            fmtOpts.classList.toggle('is-disabled', !cb.checked);
        });
        fmtOpts.classList.toggle('is-disabled', !cb.checked);
        group.appendChild(fmtOpts);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '批量下载分类方式' }));
        const defs = [
            { id: 'none', label: '不分类' },
            { id: 'artist', label: '按歌手分类' },
            { id: 'album', label: '按专辑分类' },
        ];
        const opts = el('div', { class: 'ena-radio-group' });
        for (const def of defs) {
            const input = el('input', { type: 'radio', name: 'quick-dl-category' });
            input.checked = (get().batchCategory || 'none') === def.id;
            input.addEventListener('change', () => {
                if (input.checked) patchSettings({ batchCategory: def.id });
            });
            opts.appendChild(el('label', { class: 'ena-radio' },
                input, el('span', { class: 'dot' }), el('span', { text: def.label })));
        }
        group.appendChild(opts);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '歌词批量保存方式' }));
        const defs = [
            { id: 'same', label: '和对应歌曲同路径' },
            { id: 'separate', label: '单独保存' },
        ];
        const opts = el('div', { class: 'ena-radio-group' });
        for (const def of defs) {
            const input = el('input', { type: 'radio', name: 'quick-dl-lyric' });
            input.checked = (get().lyricSaveMode || 'same') === def.id;
            input.addEventListener('change', () => {
                if (input.checked) patchSettings({ lyricSaveMode: def.id });
            });
            opts.appendChild(el('label', { class: 'ena-radio' },
                input, el('span', { class: 'dot' }), el('span', { text: def.label })));
        }
        group.appendChild(opts);
        body.appendChild(group);
    }

    {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '代理' }));
        const cb = el('input', { type: 'checkbox' });
        cb.checked = !!get().downloadProxy;
        cb.addEventListener('change', () => {
            patchSettings({ downloadProxy: cb.checked });
        });
        group.appendChild(el('div', { class: 'setting-checkboxes' },
            el('label', { class: 'ena-checkbox' },
                cb, el('span', { class: 'box' }),
                el('span', { text: '下载使用代理' })
            )
        ));
        body.appendChild(group);
    }

    openModal({
        title: '下载设置',
        body,
        showCancel: false,
        confirmText: '完成',
    });
}

export function DownloadsView(ctx) {
    const { store, player, downloader } = ctx;
    const root = el('div', { class: 'downloads-view' });

    void runHistoryForTracks(ctx, []);

    const toolbar = el('div', { class: 'view-toolbar' });

    const searchWrap = el('div', { class: 'view-search' });
    const searchInputWrap = el('div', { class: 'ena-input-wrap' });
    const searchIcon = icon('search');
    searchIcon.setAttribute('class', 'ena-input-icon');
    const searchInput = el('input', {
        type: 'text',
        class: 'ena-input ena-input--icon',
        placeholder: '搜索歌曲或艺人…',
        value: store.get().downloadsSearch || '',
    });
    searchInput.addEventListener('input', (e) => {
        store.update({ downloadsSearch: e.target.value, downloadsPage: 1 });
    });
    searchInputWrap.appendChild(searchIcon);
    searchInputWrap.appendChild(searchInput);
    searchWrap.appendChild(searchInputWrap);
    const quickSettingsBtn = el('button', {
        class: 'ena-btn ena-btn--icon',
        type: 'button',
        title: '下载设置',
    }, icon('settings'));
    quickSettingsBtn.addEventListener('click', () => {
        openQuickDownloadSettingsModal(ctx);
    });

    toolbar.appendChild(quickSettingsBtn);
    toolbar.appendChild(searchWrap);

    const filterBtn = el('button', { class: 'ena-btn ena-btn--sm' }, icon('filter'), el('span', { text: '筛选' }));
    filterBtn.addEventListener('click', async () => {
        await runHistoryForTracks(ctx, store.get().downloads);
        openFilterEditor({
            title: '筛选下载列表',
            fields: getFieldsForView('downloads'),
            initial: store.get().filter?.downloads || null,
            tracks: store.get().downloads,
            onApply: (tree) => {
                store.update({
                    filter: { ...store.get().filter, downloads: tree },
                    downloadsPage: 1,
                });
                store.persist();
                if (tree && treeHasDynamicField(tree)) {
                    void runWikiForTracks(ctx, store.get().downloads);
                }
            },
        });
    });
    toolbar.appendChild(filterBtn);

    const allBtn = el('button', { class: 'ena-btn ena-btn--primary ena-btn--sm' }, '全部下载');
    allBtn.addEventListener('click', startDownloadAll);
    toolbar.appendChild(allBtn);

    const editBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '编辑');
    editBtn.addEventListener('click', () => {
        if (store.get().selection.length > 0) openBatchEditModal();
    });
    toolbar.appendChild(editBtn);

    const removeBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '移除');
    removeBtn.addEventListener('click', () => {
        const state = store.get();
        const ids = new Set(state.selection.map((s) => s.id).filter(Boolean));
        if (!ids.size) return;
        const downloads = state.downloads.filter((d) => !ids.has(d.id));
        store.update({
            downloads,
            downloadsPage: 1,
            selection: state.selection.filter((s) => !ids.has(s.id)),
        });
        store.persist();
    });
    toolbar.appendChild(removeBtn);

    const clearBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '清空');
    clearBtn.addEventListener('click', async () => {
        const ok = await confirmDialog('确定清空下载列表吗？');
        if (!ok) return;
        store.update({ downloads: [], downloadsPage: 1 });
        store.persist();
    });
    toolbar.appendChild(clearBtn);

    root.appendChild(toolbar);

    const listHost = el('div');
    root.appendChild(listHost);

    const songListEl = el('div', { class: 'song-list' });
    const paginationHost = el('div');
    listHost.appendChild(songListEl);
    listHost.appendChild(paginationHost);

    let lastDownloads = null;
    let lastSearch = null;
    let lastPage = null;
    let lastPerPage = null;
    let lastFilter = null;
    let lastWikiMap = null;
    let gestures = null;
    let lastExpandedBundles = '';
    const expandedBundles = new Set();

    async function startDownloadAll() {
        const downloads = store.get().downloads;
        if (!downloads.length) {
            Toast('下载列表为空', 'warning', 1600);
            return;
        }

        let expandedCount = 0;
        try {
            expandedCount = downloader.expandDownloadEntries(downloads).length;
        } catch {
            expandedCount = downloads.length;
        }
        if (!expandedCount) {
            Toast('没有可下载的内容，请检查歌曲的下载设置', 'warning', 2400);
            return;
        }

        if (!(await confirmLargeZipBatch(expandedCount))) return;

        const quality = store.get().settings.downloadQuality;
        const mode = store.get().settings.downloadMode;

        Toast(`已开始下载 ${expandedCount} 个任务，可在任务面板查看进度`, 'info', 2400);

        try {
            if (mode === 'stream') {
                const result = await downloader.downloadBatchToDisk(downloads, quality);
                if (result.failed > 0) {
                    Toast(`完成 ${result.successful} 首，失败 ${result.failed} 首`, 'warning', 2600);
                } else {
                    Toast(`已下载 ${result.successful} 首到本地目录`, 'success', 2200);
                }
            } else {
                const result = await downloader.downloadAsZip(downloads, quality);
                if (result.failed > 0) {
                    Toast(`完成 ${result.successful} 首，失败 ${result.failed} 首`, 'warning', 2600);
                } else {
                    Toast(`全部下载完成（${result.successful} 首）`, 'success', 2200);
                }
            }
        } catch (err) {
            const cancelled = err?.name === 'AbortError' || String(err?.message || '').includes('取消');
            if (!cancelled) Toast(`下载失败：${err.message}`, 'danger', 2600);
        }
    }

    async function startDownloadOne(song) {
        const quality = song._quality ?? store.get().settings.downloadQuality;
        const mode = store.get().settings.downloadMode;

        let expanded;
        try {
            expanded = downloader.expandDownloadEntries([song]);
        } catch {
            expanded = [song];
        }

        try {
            if (expanded.length >= 2) {
                if (!(await confirmLargeZipBatch(expanded.length))) return;
                Toast(`已开始下载 ${expanded.length} 个任务，可在任务面板查看进度`, 'info', 2400);
                if (mode === 'stream') {
                    await downloader.downloadBatchToDisk([song], quality);
                } else {
                    await downloader.downloadAsZip([song], quality);
                }
            } else {
                const single = expanded[0] || song;
                if (mode === 'stream') {
                    await downloader.downloadToDisk(single, quality);
                } else {
                    await downloader.downloadOne(single, quality);
                }
            }
            Toast(`已下载：${song.title}`, 'success', 1800);
        } catch (err) {
            const cancelled = err?.name === 'AbortError' || String(err?.message || '').includes('取消');
            if (!cancelled) Toast(`下载失败：${err.message}`, 'danger', 2600);
        }
    }

    function applyResultToSong(d, r) {
        return {
            ...d,
            _quality: r.audioQuality,
            _metaTitle: r.metaTitle,
            _metaArtist: r.metaArtist,
            _metaAlbum: r.metaAlbum,
            _metaYear: r.metaYear,
            _metaBpm: r.metaBpm,
            _metaGenre: r.metaGenre,
            _metaCover: r.metaCover,
            _metaTrack: r.metaTrack === true,
            _withLyric: r.downloadLyric,
            _lyricWithTranslation: r.lyricWithTranslation,
            _lyricDelay: r.lyricDelay,
            _lyricOnly: !r.downloadAudio && r.downloadLyric,
            _skipAudio: !r.downloadAudio,
            _mvDownload: r.downloadMv,
            _mvQuality: r.mvQuality,
            _mvFallback: r.mvFallback,
        };
    }

    function initialFromSong(song, settings) {
        return {
            downloadAudio: song._skipAudio !== true,
            audioQuality: song._quality ?? settings.downloadQuality,
            metaTitle: song._metaTitle,
            metaArtist: song._metaArtist,
            metaAlbum: song._metaAlbum,
            metaYear: song._metaYear,
            metaBpm: song._metaBpm,
            metaGenre: song._metaGenre,
            metaCover: song._metaCover,
            metaTrack: song._metaTrack === true,
            downloadLyric: song._withLyric || song._lyricOnly,
            lyricWithTranslation: song._lyricWithTranslation,
            lyricDelay: song._lyricDelay,
            downloadMv: song._mvDownload === true,
            mvQuality: song._mvQuality ?? settings.mvQuality,
            mvFallback: song._mvFallback ?? settings.mvFallback,
        };
    }

    function openEditModal(song) {
        const settings = store.get().settings;
        const isBundle = song._albumBundle && Array.isArray(song.tracks);
        openThreeTabDownloadModal(ctx, {
            title: '编辑下载设置',
            confirmText: '保存',
            initial: initialFromSong(song, settings),
            onConfirm: (r) => {
                store.update({
                    downloads: isBundle ? applyBundleEditToDownload(song, r) : applyEditToDownload(song, r),
                });
                store.persist();
                Toast(isBundle ? '已更新整组设置（' + song.tracks.length + ' 首已同步）' : '已更新下载设置', 'success', 1400);
            },
        });
    }

    function openBatchEditModal() {
        const state = store.get();
        const selected = state.selection;
        if (!selected.length) return;
        const first = selected[0];

        openThreeTabDownloadModal(ctx, {
            title: '编辑 ' + selected.length + ' 首歌曲的下载设置',
            confirmText: '应用到选中',
            initial: initialFromSong(first, state.settings),
            onConfirm: (r) => {
                const ids = new Set(selected.map((s) => s.id));
                const downloads = store.get().downloads.map((d) =>
                    ids.has(d.id) ? applyResultToSong(d, r) : d
                );
                store.update({ downloads });
                store.persist();
                Toast('已更新 ' + ids.size + ' 首歌曲的下载设置', 'success', 1600);
            },
        });
    }

    function applyEditToDownload(song, r) {
        return store.get().downloads.map((d) => {
            if (d._albumBundle && Array.isArray(d.tracks)) {
                if (d.id === song.id) {
                    return {
                        ...d,
                        _historyRecord: r.historyRecord !== false,
                        tracks: d.tracks.map((t) => applyResultToSong(t, r)),
                    };
                }
                if (d.tracks.some((t) => t.id === song.id)) {
                    return {
                        ...d,
                        tracks: d.tracks.map((t) => (t.id === song.id ? applyResultToSong(t, r) : t)),
                    };
                }
                return d;
            }
            return d.id === song.id ? applyResultToSong(d, r) : d;
        });
    }

    function applyBundleEditToDownload(bundle, r) {
        return store.get().downloads.map((d) => {
            if (d.id !== bundle.id || !d._albumBundle || !Array.isArray(d.tracks)) return d;
            return {
                ...d,
                _historyRecord: r.historyRecord !== false,
                tracks: d.tracks.map((t) => applyResultToSong(t, r)),
            };
        });
    }

    function removeSong(song) {
        const downloads = [...store.get().downloads];
        const bi = downloads.findIndex(
            (d) => d._albumBundle && Array.isArray(d.tracks) && d.tracks.some((t) => t.id === song.id)
        );
        if (bi >= 0) {
            const tracks = downloads[bi].tracks.filter((t) => t.id !== song.id);
            if (tracks.length) {
                downloads[bi] = { ...downloads[bi], tracks };
            } else {
                expandedBundles.delete(downloads[bi].id);
                downloads.splice(bi, 1);
            }
        } else {
            const i = downloads.findIndex((d) => d.id === song.id);
            if (i >= 0) downloads.splice(i, 1);
        }
        store.update({ downloads });
        store.persist();
    }

    function makeSongHandlers(song) {
        return {
            ctx,
            selectable: false,
            onPlay: () => player.playNow(song),
            onPlayNext: () => {
                player.playNext(song);
                Toast(`已设为下一首播放：${song.title}`, 'success', 1600);
            },
            onEdit: () => openEditModal(song),
            onDownloadNow: () => startDownloadOne(song),
            onDownloadLyric: (s) => handleDownloadLyric(s, ctx),
            contentBadges: songContentBadges(song),
            onRemove: () => removeSong(song),
        };
    }

    function renderBundleRow(bundle, visibleTracks) {
        const expanded = expandedBundles.has(bundle.id);
        const row = el('div', {
            class: 'song-row album-bundle-row',
            dataset: { id: bundle.id },
        });
        row.__song = bundle;

        const toggle = el('span', { class: 'album-bundle-toggle' }, icon('chevron-right'));

        const actionsEl = el('div', { class: 'song-actions' });
        actionsEl.appendChild(makeActionButton('download', '下载整专辑', false, () => startDownloadOne(bundle)));
        actionsEl.appendChild(makeActionButton('edit', '编辑整组设置', false, () => openEditModal(bundle)));
        actionsEl.appendChild(makeActionButton('trash', '移除整组', true, () => removeSong(bundle)));

        row.appendChild(toggle);
        row.appendChild(
            el('div', { class: 'song-info' },
                el('div', { class: 'song-title-row' },
                    el('span', { class: 'song-title', text: bundle.title || '未知专辑' })
                ),
                el('div', { class: 'song-artist-row' },
                    el('span', {
                        class: 'song-artist album-bundle-row__meta',
                        text: `整专辑 · ${bundle.tracks.length} 首`,
                    })
                )
            )
        );
        row.appendChild(actionsEl);

        const wrap = el('div', { class: 'album-bundle' + (expanded ? ' is-expanded' : '') });
        wrap.appendChild(row);

        const children = el('div', {
            class: 'album-bundle__children' + (expanded ? ' is-open is-settled' : ''),
        });
        const inner = el('div', { class: 'album-bundle__children-inner' });
        const list = el('div', { class: 'album-bundle__list' });
        for (const track of visibleTracks) {
            const childRow = SongRow(track, {
                ...makeSongHandlers(track),
                viewOverride: 'list',
            });
            childRow.classList.add('album-bundle__child');
            list.appendChild(childRow);
        }
        inner.appendChild(list);
        children.appendChild(inner);
        wrap.appendChild(children);

        row.addEventListener('click', (e) => {
            if (e.target.closest('.song-actions')) return;
            toggleBundle(bundle, wrap, children);
        });
        return wrap;
    }

    function toggleBundle(bundle, wrap, children) {
        if (expandedBundles.has(bundle.id)) {
            expandedBundles.delete(bundle.id);
            children.classList.remove('is-settled');
            requestAnimationFrame(() => {
                if (!expandedBundles.has(bundle.id)) {
                    children.classList.remove('is-open');
                    wrap.classList.remove('is-expanded');
                }
            });
            return;
        }

        expandedBundles.add(bundle.id);
        wrap.classList.add('is-expanded');
        children.classList.add('is-open');

        let settled = false;
        const settle = () => {
            if (settled) return;
            settled = true;
            if (children.classList.contains('is-open')) {
                children.classList.add('is-settled');
            }
        };
        const onEnd = (e) => {
            if (e.target !== children || e.propertyName !== 'grid-template-rows') return;
            children.removeEventListener('transitionend', onEnd);
            settle();
        };
        children.addEventListener('transitionend', onEnd);
        setTimeout(settle, 320);
    }

    function render() {
        const state = store.get();
        const search = state.downloadsSearch || '';
        const page = state.downloadsPage || 1;
        const perPage = state.settings.perPage;

        if (searchInput.value !== search) searchInput.value = search;

        const hasDownloads = state.downloads.length > 0;
        searchInput.disabled = !hasDownloads;
        allBtn.disabled = !hasDownloads;
        clearBtn.disabled = !hasDownloads;
        const hasSelection = state.selection.length > 0;
        const selectedInDownloads = state.selection.some((s) => state.downloads.some((d) => d.id === s.id));
        editBtn.disabled = !hasSelection || !hasDownloads;
        removeBtn.disabled = !selectedInDownloads || !hasDownloads;

        const filter = state.filter?.downloads || null;

        const expandedKey = [...expandedBundles].sort().join(',');
        if (
            state.downloads === lastDownloads &&
            search === lastSearch &&
            page === lastPage &&
            perPage === lastPerPage &&
            filter === lastFilter &&
            state.wikiMap === lastWikiMap &&
            expandedKey === lastExpandedBundles
        ) return;

        lastDownloads = state.downloads;
        lastSearch = search;
        lastPage = page;
        lastPerPage = perPage;
        lastFilter = filter;
        lastWikiMap = state.wikiMap;
        lastExpandedBundles = expandedKey;

        songListEl.innerHTML = '';
        paginationHost.innerHTML = '';

        if (!state.downloads.length) {
            const emptyEl = EmptyState('下载列表为空', 'download');
            emptyEl.style.gridColumn = '1 / -1';
            songListEl.appendChild(emptyEl);
            store.setVisibleTracks([]);
            return;
        }

        let filtered = search
            ? state.downloads.filter((s) =>
                s._albumBundle
                    ? matchSearch(s, search) || (s.tracks || []).some((t) => matchSearch(t, search))
                    : matchSearch(s, search))
            : state.downloads;

        if (filter) {
            const filterCtx = buildFilterContext(state.downloads, {
                downloads: state.downloads,
                queue: state.queue.tracks,
                wikiMap: state.wikiMap,
            });
            filtered = filtered.filter((s, idx) =>
                s._albumBundle ? true : evaluate(filter, s, { ...filterCtx, index: idx }));
        }

        const bundles = filtered.filter((s) => s._albumBundle);
        const plainSongs = filtered.filter((s) => !s._albumBundle);

        if (!filtered.length) {
            const emptyEl = EmptyState('没有匹配的歌曲', 'search');
            emptyEl.style.gridColumn = '1 / -1';
            songListEl.appendChild(emptyEl);
            store.setVisibleTracks([]);
            return;
        }

        const seqNumbers = new Map();
        let seq = 0;
        for (const d of state.downloads) {
            if (d._albumBundle) continue;
            seq += 1;
            seqNumbers.set(d.id, seq);
        }

        const totalPages = Math.max(1, Math.ceil(plainSongs.length / perPage));
        const currentPage = Math.min(Math.max(1, page), totalPages);
        const start = (currentPage - 1) * perPage;
        const slice = plainSongs.slice(start, start + perPage);

        const visibleTracks = [...bundles.flatMap((b) => (search ? (b.tracks || []).filter((t) => matchSearch(t, search)) : (b.tracks || []))), ...slice];
        store.setVisibleTracks(visibleTracks);
        store.setAllTracks(state.downloads);
        store.setFilteredTracks(filtered);

        for (const bundle of bundles) {
            const visibleInner = search
                ? (bundle.tracks || []).filter((t) => matchSearch(t, search))
                : (bundle.tracks || []);
            songListEl.appendChild(renderBundleRow(bundle, visibleInner));
        }

        for (const song of slice) {
            const row = SongRow(song, {
                ctx,
                selectable: true,
                selected: state.selection.some((s) => s.id === song.id),
                onToggleSelect: (s) => store.toggleSelection(s),
                onPlay: () => player.playNow(song),
                onPlayNext: () => {
                    player.playNext(song);
                    Toast(`已设为下一首播放：${song.title}`, 'success', 1600);
                },
                onEdit: () => openEditModal(song),
                onDownloadNow: () => startDownloadOne(song),
                onDownloadLyric: (s) => handleDownloadLyric(s, ctx),
                contentBadges: songContentBadges(song),
                onRemove: () => removeSong(song),
            });
            const realIndex = seqNumbers.get(song.id);
            if (realIndex != null) row.dataset.index = String(realIndex - 1);
            if (realIndex != null && !row.querySelector('.song-index')) {
                const idxEl = el('span', { class: 'song-index', text: String(realIndex) });
                const checkbox = row.querySelector('.song-select');
                const ref = checkbox || row.firstElementChild;
                if (ref) ref.insertAdjacentElement('afterend', idxEl);
                else row.appendChild(idxEl);
            }
            songListEl.appendChild(row);
        }

        if (!gestures) {
            gestures = attachListGestures(songListEl, {
                kind: 'downloads',
                canReorder: () => {
                    const cur = store.get();
                    return !(cur.downloadsSearch || '')
                        && !cur.filter?.downloads
                        && !cur.downloads.some((d) => d._albumBundle);
                },
            });
        }

        if (totalPages > 1) {
            paginationHost.appendChild(Pagination({
                page: currentPage,
                totalPages,
                onPage: (p) => store.update({ downloadsPage: p }),
            }));
        }
    }

    const unsubscribe = store.subscribe(render);

    return {
        node: root,
        destroy: () => {
            if (gestures) {
                gestures.destroy();
                gestures = null;
            }
            unsubscribe();
        },
    };
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function formatSpeed(bps) {
    if (!bps || !isFinite(bps) || bps <= 0) return '';
    if (bps >= 1048576) return `${(bps / 1048576).toFixed(2)} MB/s`;
    if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
    return `${Math.round(bps)} B/s`;
}

function formatEta(sec) {
    if (sec === null || sec === undefined || !isFinite(sec) || sec <= 0) return '';
    if (sec >= 3600) {
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        return `${h}h${m}m`;
    }
    if (sec >= 60) {
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}m${s}s`;
    }
    return `${Math.ceil(sec)}s`;
}

const TRACK_STATUS_LABEL = {
    queued: '排队中',
    resolving: '解析中',
    downloading: '下载中',
    tagging: '写入标签',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
    skipped: '已跳过',
    removed: '已移除',
};

const TRACK_FILTERS = [
    { key: 'downloading', label: '下载中' },
    { key: 'tagging', label: '写入标签' },
    { key: 'queued', label: '排队中' },
    { key: 'done', label: '已完成' },
    { key: 'error', label: '失败' },
    { key: 'all', label: '全部' },
];

function matchFilter(track, filter) {
    if (filter === 'all') return track.status !== 'removed';
    if (filter === 'downloading') {
        return track.status === 'downloading' || track.status === 'resolving';
    }
    if (filter === 'tagging') return track.status === 'tagging';
    if (filter === 'queued') return track.status === 'queued';
    if (filter === 'done') return track.status === 'done';
    if (filter === 'error') return track.status === 'error' || track.status === 'cancelled' || track.status === 'skipped';
    return true;
}

function isSingleTask(task) {
    return task.type === 'single' && Array.isArray(task.tracks) && task.tracks.length === 1;
}

function trackIconName(track) {
    if (!track) return 'music';
    if (track._kind === 'mv') return 'video';
    if (track._lyricOnly || track._kind === 'lyric') return 'lyric';
    return 'music';
}

function taskCardIconName(task) {
    if (!task) return null;
    if (task.type !== 'single') return null;
    if (task.kind === 'single-mv') return 'video';
    if (task.kind === 'single-lyric') return 'lyric';
    const t = Array.isArray(task.tracks) ? task.tracks[0] : null;
    if (t) {
        if (t._kind === 'mv') return 'video';
        if (t._lyricOnly || t._kind === 'lyric') return 'lyric';
    }
    return 'music';
}

function getTaskProgress(task) {
    if (isSingleTask(task)) {
        const track = task.tracks[0];
        if (track.status === 'done') return 100;
        return Math.min(100, Math.round((track.progress || 0) * 100));
    }
    if (task.packagingProgress !== null && task.packagingProgress !== undefined) {
        return Math.min(100, Math.round(task.packagingProgress * 100));
    }
    if (task.total > 0) {
        return Math.min(100, Math.round((task.done / task.total) * 100));
    }
    return 0;
}

function getTaskStats(task) {
    const tracks = Array.isArray(task.tracks) ? task.tracks : [];

    if (isSingleTask(task)) {
        const track = tracks[0];
        const stats = [];

        const label = TRACK_STATUS_LABEL[track.status] || track.status;
        stats.push({ text: label });

        const sizeStr = track.totalBytes
            ? `${formatBytes(track.bytes)} / ${formatBytes(track.totalBytes)}`
            : formatBytes(track.bytes);
        stats.push({ text: sizeStr });

        if (track.speed > 0) {
            const sp = formatSpeed(track.speed);
            if (sp) stats.push({ text: sp });
        }

        if (track.status === 'downloading' && track.eta) {
            const eta = formatEta(track.eta);
            if (eta) stats.push({ text: `剩 ${eta}` });
        }

        if (track.status === 'error' && track.error) {
            stats.push({ text: track.error, className: 'status-task__fail' });
        }

        return stats;
    }

    const doneCount = tracks.filter((t) => t.status === 'done' || t.status === 'tagging').length;
    const taggingCount = tracks.filter((t) => t.status === 'tagging').length;
    const activeCount = tracks.filter((t) =>
        t.status === 'downloading' || t.status === 'resolving'
    ).length;
    const queuedCount = tracks.filter((t) => t.status === 'queued').length;
    const failedCount = tracks.filter((t) => t.status === 'error').length;

    let totalSpeed = 0;
    let remainingBytes = 0;
    for (const t of tracks) {
        if (t.speed > 0) totalSpeed += t.speed;
        if (t.status === 'downloading' || t.status === 'queued') {
            if (t.totalBytes) remainingBytes += Math.max(0, t.totalBytes - (t.bytes || 0));
        }
    }
    const eta = (totalSpeed > 0 && remainingBytes > 0) ? remainingBytes / totalSpeed : null;

    const stats = [];
    stats.push({ text: `${doneCount} / ${task.total || tracks.length}` });
    stats.push({ text: formatBytes(task.bytes || 0) });
    if (activeCount > 0) stats.push({ text: `下载中 ${activeCount}` });
    if (taggingCount > 0) stats.push({ text: `写入标签 ${taggingCount}` });
    if (queuedCount > 0) stats.push({ text: `排队 ${queuedCount}` });
    const sp = formatSpeed(totalSpeed);
    if (sp) stats.push({ text: sp });
    const etaStr = formatEta(eta);
    if (etaStr) stats.push({ text: `预计完成 ${etaStr}` });
    if (failedCount > 0) stats.push({ text: `失败 ${failedCount}`, className: 'status-task__fail' });

    return stats;
}

function updateStatsElement(statsEl, statsArr) {
    for (let i = 0; i < statsArr.length; i++) {
        let span = statsEl.children[i];
        if (!span) {
            span = el('span');
            statsEl.appendChild(span);
        }
        const item = statsArr[i];
        if (span.textContent !== item.text) span.textContent = item.text;
        const cls = item.className || '';
        if (span.className !== cls) span.className = cls;
    }
    while (statsEl.children.length > statsArr.length) {
        statsEl.removeChild(statsEl.lastChild);
    }
}

function updateTrackMeta(metaEl, track) {
    const parts = [];

    const sizeStr = track.totalBytes
        ? `${formatBytes(track.bytes)} / ${formatBytes(track.totalBytes)}`
        : formatBytes(track.bytes);
    parts.push({ text: sizeStr, cls: 'task-track__size' });

    if (track.status === 'downloading' && track.speed > 0) {
        const sp = formatSpeed(track.speed);
        if (sp) parts.push({ text: sp, cls: 'task-track__speed' });
        const eta = formatEta(track.eta);
        if (eta) parts.push({ text: `预计完成 ${eta}`, cls: 'task-track__eta' });
    } else if (track.status === 'error' && track.error) {
        parts.push({ text: track.error, cls: 'task-track__error' });
    }

    for (let i = 0; i < parts.length; i++) {
        let span = metaEl.children[i];
        if (!span) {
            span = el('span');
            metaEl.appendChild(span);
        }
        const item = parts[i];
        if (span.textContent !== item.text) span.textContent = item.text;
        if (span.className !== item.cls) span.className = item.cls;
    }
    while (metaEl.children.length > parts.length) {
        metaEl.removeChild(metaEl.lastChild);
    }
}

export function StatusView(ctx) {
    const { store, downloader } = ctx;
    const root = el('div', { class: 'status-view' });

    const expandOverrides = new Map();
    const filters = new Map();

    const taskCache = new Map();

    const toolbarEl = el('div', { class: 'view-toolbar' });
    const clearFinishedBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '清除已结束');
    clearFinishedBtn.addEventListener('click', () => store.clearFinishedTasks());
    toolbarEl.appendChild(clearFinishedBtn);
    root.appendChild(toolbarEl);

    let activeTitleEl = null;
    let activeListEl = null;
    let finishedTitleEl = null;
    let finishedListEl = null;
    let emptyEl = null;

    let pendingFrame = null;

    function getFilter(taskId) {
        return filters.get(taskId) || 'downloading';
    }

    function isTaskExpanded(task) {
        if (expandOverrides.has(task.id)) return expandOverrides.get(task.id);
        return task.type === 'batch';
    }

    function buildTaskNode(task) {
        const node = el('div', { class: 'status-task', dataset: { taskId: task.id } });

        const head = el('div', { class: 'status-task__head' });
        const labelEl = el('div', { class: 'status-task__label' });
        const taskIconEl = el('span', { class: 'status-task__icon hidden' });
        const labelTitleEl = el('span', { class: 'status-task__label-title' });
        const labelArtistEl = el('span', { class: 'status-task__label-artist' });
        labelEl.appendChild(taskIconEl);
        labelEl.appendChild(labelTitleEl);
        labelEl.appendChild(labelArtistEl);
        const actionsEl = el('div', { class: 'status-task__actions' });
        head.appendChild(labelEl);
        head.appendChild(actionsEl);
        node.appendChild(head);

        const progressWrap = el('div', { class: 'ena-progress' });
        const progressBar = el('div', { class: 'ena-progress__bar' });
        progressWrap.appendChild(progressBar);
        node.appendChild(progressWrap);

        const statsEl = el('div', { class: 'status-task__stats' });
        node.appendChild(statsEl);

        const expandedEl = el('div', { class: 'task-expanded' });
        const expandedInner = el('div', { class: 'task-expanded__inner' });
        expandedEl.appendChild(expandedInner);
        node.appendChild(expandedEl);

        return {
            node,
            taskIconEl,
            taskIconName: null,
            labelEl,
            labelTitleEl,
            labelArtistEl,
            actionsEl,
            progressWrap,
            progressBar,
            statsEl,
            expandedEl,
            expandedInner,
            progressKey: null,
            actionsKey: null,
            actionButtons: {},
            filterBarEl: null,
            filterButtons: null,
            filterKey: null,
            trackListEl: null,
            trackRows: new Map(),
            emptyMsgEl: null,
        };
    }

    function updateProgressStyle(cache, task) {
        let key = 'default';
        if (task.status === 'done') key = 'success';
        else if (task.status === 'error' || task.status === 'cancelled') key = 'danger';

        if (cache.progressKey === key) return;
        cache.progressKey = key;

        const cls = key === 'default'
            ? 'ena-progress'
            : `ena-progress ena-progress--${key}`;
        if (cache.progressWrap.className !== cls) {
            cache.progressWrap.className = cls;
        }
    }

    function makeTaskIconBtn(name, title, onClick, danger) {
        const btn = el('button', {
            class: `ena-btn ena-btn--icon task-track__btn${danger ? ' task-track__btn--danger' : ''}`,
            title,
            type: 'button',
        }, icon(name));
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    function rebuildActions(cache, task) {
        const isActive = task.status === 'active';
        const isWaiting = task.status === 'waiting';
        const isZip = task.mode === 'batch-zip';
        const canPackage = isActive && isZip && task.phase !== 'packaging' && task.phase !== 'done';
        const canToggleExpand = task.type === 'batch';
        const tracksArr = task.tracks || [];
        const anyPaused = tracksArr.some((t) => t.paused);
        const hasUnfinished = tracksArr.some((t) =>
            t.status === 'downloading' || t.status === 'queued' || t.status === 'resolving' || t.status === 'tagging'
        );

        const key = `${isActive}|${isWaiting}|${canPackage}|${anyPaused}|${hasUnfinished}|${canToggleExpand}`;

        if (cache.actionsKey !== key) {
            cache.actionsKey = key;
            cache.actionsEl.innerHTML = '';
            cache.actionButtons = {};

            if (isWaiting) {
                const startBtn = makeTaskIconBtn('play', '立即开始', () => {
                    downloader._startWaitingTask(task.id).catch(() => {});
                });
                cache.actionsEl.appendChild(startBtn);

                const removeWaitBtn = makeTaskIconBtn('close', '移除任务', () => {
                    downloader.removeTask(task.id);
                });
                cache.actionsEl.appendChild(removeWaitBtn);
            }

            if (isActive && hasUnfinished) {
                const pauseBtn = makeTaskIconBtn(
                    anyPaused ? 'play' : 'pause',
                    anyPaused ? '继续' : '暂停',
                    () => {
                        if (anyPaused) downloader.resumeTask(task.id);
                        else downloader.pauseTask(task.id);
                    }
                );
                cache.actionsEl.appendChild(pauseBtn);
                cache.actionButtons.pause = pauseBtn;
            }

            if (isActive) {
                const cancelBtn = makeTaskIconBtn('close', '取消', () => {
                    confirmDialog('确定取消该任务吗？').then((ok) => {
                        if (!ok) return;
                        downloader.abort(task.id);
                        Toast('已取消任务', 'warning', 1600);
                    });
                });
                cache.actionsEl.appendChild(cancelBtn);
            }

            if (canPackage) {
                const pkgBtn = makeTaskIconBtn('package', '立即打包', () => {
                    confirmDialog('立即打包？排队中和后续的歌曲将被跳过。').then((ok) => {
                        if (!ok) return;
                        downloader.packageNow(task.id);
                        Toast('已请求立即打包', 'info', 1600);
                    });
                });
                cache.actionsEl.appendChild(pkgBtn);
            }

            if (!isActive) {
                const retryBtn = makeTaskIconBtn('refresh', '重试', () => {
                    downloader.retryTask(task.id)
                        .then((ok) => {
                            if (!ok) Toast('没有可重试的曲目', 'warning', 1600);
                        })
                        .catch((err) => {
                            Toast(err?.message || '重试失败', 'danger', 2000);
                        });
                });
                cache.actionsEl.appendChild(retryBtn);

                const removeTaskBtn = makeTaskIconBtn('close', '移除任务', () => {
                    downloader.removeTask(task.id);
                });
                cache.actionsEl.appendChild(removeTaskBtn);
            }

            if (canToggleExpand) {
                const toggleBtn = makeTaskIconBtn('chevron-down', '展开/折叠', () => {
                    expandOverrides.set(task.id, !isTaskExpanded(task));
                    scheduleRender();
                });
                cache.actionsEl.appendChild(toggleBtn);
                cache.actionButtons.toggle = toggleBtn;
            }
        }

        if (cache.actionButtons.toggle) {
            const svg = cache.actionButtons.toggle.querySelector('svg');
            if (svg) {
                svg.style.transform = isTaskExpanded(task) ? 'rotate(180deg)' : '';
                svg.style.transition = 'transform .25s var(--ease)';
            }
        }

        if (cache.actionButtons.pause) {
            const anyPausedNow = tracksArr.some((t) => t.paused);
            const wantIcon = anyPausedNow ? 'play' : 'pause';
            const wantTitle = anyPausedNow ? '继续' : '暂停';
            if (cache.actionButtons.pause.dataset.icon !== wantIcon) {
                cache.actionButtons.pause.dataset.icon = wantIcon;
                cache.actionButtons.pause.innerHTML = '';
                cache.actionButtons.pause.appendChild(icon(wantIcon));
                cache.actionButtons.pause.title = wantTitle;
            }
        }
    }

    function buildTrackRow(task, track, cache) {
        const row = el('div', { class: `task-track task-track--${track.status}` });

        const info = el('div', { class: 'task-track__info' });
        const titleRow = el('div', { class: 'task-track__title-row' });
        const trackIconEl = el('span', { class: 'task-track__icon' });
        trackIconEl.appendChild(icon(trackIconName(track)));
        const titleEl = el('span', { class: 'task-track__title' });
        const artistEl = el('span', { class: 'task-track__artist' });
        titleRow.appendChild(trackIconEl);
        titleRow.appendChild(titleEl);
        info.appendChild(titleRow);
        info.appendChild(artistEl);

        const statusEl = el('span', { class: 'task-track__status' });

        const progressWrap = el('div', { class: 'task-track__progress' });
        const progressBar = el('div', { class: 'task-track__progress-bar' });
        progressWrap.appendChild(progressBar);

        const metaEl = el('div', { class: 'task-track__meta' });

        const buttonsEl = el('div', { class: 'task-track__buttons' });

        const progressMetaEl = el('div', { class: 'task-track__progress-meta' },
            progressWrap,
            metaEl
        );

        row.appendChild(info);
        row.appendChild(statusEl);
        row.appendChild(progressMetaEl);
        row.appendChild(buttonsEl);

        const rowCache = {
            row,
            titleEl,
            artistEl,
            statusEl,
            progressBar,
            metaEl,
            buttonsEl,
            actionButtons: {},
            buttonsKey: null,
            lastStatus: null,
            artistKey: null,
        };
        cache.trackRows.set(track.id, rowCache);
        return rowCache;
    }

    function makeTrackIconBtn(name, title, onClick, danger) {
        const btn = el('button', {
            class: `ena-btn ena-btn--icon task-track__btn${danger ? ' task-track__btn--danger' : ''}`,
            title,
            type: 'button',
        }, icon(name));
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    function rebuildTrackButtons(rowCache, task, track) {
        const isActive = task.status === 'active';
        const isFailed = track.status === 'error' || track.status === 'cancelled';
        const isUnfinished = track.status === 'downloading' || track.status === 'queued' || track.status === 'resolving';
        const isQueued = track.status === 'queued';
        const paused = !!track.paused;

        let key = 'none';
        if (isActive && (isUnfinished || track.status === 'tagging')) {
            key = `active|${isUnfinished}|${isQueued}|${paused}|${track.status}`;
        } else if (isFailed) {
            key = `failed|${track.status}`;
        } else if (track.status === 'done') {
            key = 'done';
        }

        if (rowCache.buttonsKey === key) {
            if (rowCache.actionButtons.pause) {
                const wantIcon = paused ? 'play' : 'pause';
                if (rowCache.actionButtons.pause.dataset.icon !== wantIcon) {
                    rowCache.actionButtons.pause.dataset.icon = wantIcon;
                    rowCache.actionButtons.pause.innerHTML = '';
                    rowCache.actionButtons.pause.appendChild(icon(wantIcon));
                    rowCache.actionButtons.pause.title = paused ? '继续' : '暂停';
                }
            }
            return;
        }
        rowCache.buttonsKey = key;
        rowCache.buttonsEl.innerHTML = '';
        rowCache.actionButtons = {};

        if (isActive && (isUnfinished || track.status === 'tagging')) {
            if (isUnfinished) {
                const pauseBtn = makeTrackIconBtn(
                    paused ? 'play' : 'pause',
                    paused ? '继续' : '暂停',
                    () => {
                        if (track.paused) downloader.resumeTrack(task.id, track.id);
                        else downloader.pauseTrack(task.id, track.id);
                    }
                );
                pauseBtn.dataset.icon = paused ? 'play' : 'pause';
                rowCache.buttonsEl.appendChild(pauseBtn);
                rowCache.actionButtons.pause = pauseBtn;

                const promoteBtn = makeTrackIconBtn('external-link', '移至独立任务', () => {
                    downloader.promoteTrack(task.id, track.id);
                });
                rowCache.buttonsEl.appendChild(promoteBtn);

                const cancelBtn = makeTrackIconBtn('close', '取消', () => {
                    downloader.cancelTrack(task.id, track.id);
                    store.removeTaskTrack(task.id, track.id);
                });
                rowCache.buttonsEl.appendChild(cancelBtn);

                const prioBtn = makeTrackIconBtn('arrow-up', '优先下载', () => {
                    downloader.prioritizeTrack(task.id, track.id);
                    Toast('已设为优先', 'info', 1200);
                });
                if (!isQueued) prioBtn.disabled = true;
                rowCache.buttonsEl.appendChild(prioBtn);
            } else {
                const cancelBtn = makeTrackIconBtn('close', '取消', () => {
                    downloader.cancelTrack(task.id, track.id);
                    store.removeTaskTrack(task.id, track.id);
                });
                rowCache.buttonsEl.appendChild(cancelBtn);
            }
        } else if (isFailed || track.status === 'done') {
            if (isFailed) {
                const retryBtn = makeTrackIconBtn('refresh', '重试', () => {
                    downloader.retryTrack(task.id, track.id)
                        .catch((err) => {
                            Toast(err?.message || '重试失败', 'danger', 2000);
                        });
                });
                rowCache.buttonsEl.appendChild(retryBtn);
            }

            const removeBtn = makeTrackIconBtn('close', '移除', () => {
                downloader.removeTrackFromTask(task.id, track.id);
            });
            rowCache.buttonsEl.appendChild(removeBtn);
        }
    }

    function updateTrackRow(rowCache, task, track) {
        const title = track.title || '未知歌曲';
        if (rowCache.titleEl.textContent !== title) rowCache.titleEl.textContent = title;

        const artistKey = String(track.artist || '') + '|' + ((track.artists || []).map(a => a.id + ':' + a.name).join(','));
        if (rowCache.artistKey !== artistKey) {
            rowCache.artistKey = artistKey;
            renderArtistInto(rowCache.artistEl, track, ctx, '');
        }

        if (rowCache.lastStatus !== track.status) {
            rowCache.lastStatus = track.status;
            rowCache.row.className = `task-track task-track--${track.status}`;
            rowCache.statusEl.className = `task-track__status task-track__status--${track.status}`;
            rowCache.statusEl.textContent = TRACK_STATUS_LABEL[track.status] || track.status;
        }

        const pct = Math.min(100, Math.round((track.progress || 0) * 100));
        rowCache.progressBar.style.width = `${pct}%`;

        updateTrackMeta(rowCache.metaEl, track);
        rebuildTrackButtons(rowCache, task, track);
    }

    function updateExpandedContent(container, task, cache) {
        const currentFilter = getFilter(task.id);

        if (!cache.filterBarEl) {
            cache.filterBarEl = el('div', { class: 'task-filter' });
            cache.filterButtons = {};
            for (const opt of TRACK_FILTERS) {
                const btn = el('button', { class: 'task-filter__btn', text: opt.label });
                btn.addEventListener('click', () => {
                    filters.set(task.id, opt.key);
                    scheduleRender();
                });
                cache.filterButtons[opt.key] = btn;
                cache.filterBarEl.appendChild(btn);
            }
            container.insertBefore(cache.filterBarEl, container.firstChild);
        }

        if (cache.filterKey !== currentFilter) {
            cache.filterKey = currentFilter;
            for (const opt of TRACK_FILTERS) {
                const btn = cache.filterButtons[opt.key];
                btn.classList.toggle('is-active', currentFilter === opt.key);
            }
        }

        if (!cache.trackListEl) {
            cache.trackListEl = el('div', { class: 'task-track-list' });
            container.appendChild(cache.trackListEl);
        }

        const trackListEl = cache.trackListEl;
        const tracks = Array.isArray(task.tracks) ? task.tracks : [];
        const visible = tracks.filter((t) => matchFilter(t, currentFilter));
        const visibleIds = new Set(visible.map((t) => t.id));

        for (const [id, rowCache] of Array.from(cache.trackRows)) {
            if (!visibleIds.has(id)) {
                rowCache.row.remove();
                cache.trackRows.delete(id);
            }
        }

        if (!visible.length) {
            if (!cache.emptyMsgEl) {
                cache.emptyMsgEl = el('div', { class: 'task-track-empty', text: '没有符合条件的歌曲' });
            }
            if (!trackListEl.contains(cache.emptyMsgEl)) {
                trackListEl.appendChild(cache.emptyMsgEl);
            }
        } else if (cache.emptyMsgEl && trackListEl.contains(cache.emptyMsgEl)) {
            cache.emptyMsgEl.remove();
        }

        for (let i = 0; i < visible.length; i++) {
            const track = visible[i];
            let rowCache = cache.trackRows.get(track.id);
            if (!rowCache) {
                buildTrackRow(task, track, cache);
                rowCache = cache.trackRows.get(track.id);
            }
            updateTrackRow(rowCache, task, track);

            const current = trackListEl.children[i];
            if (current !== rowCache.row) {
                if (current) trackListEl.insertBefore(rowCache.row, current);
                else trackListEl.appendChild(rowCache.row);
            }
        }
    }

    function renderTaskCard(task) {
        let cache = taskCache.get(task.id);
        if (!cache) {
            cache = buildTaskNode(task);
            taskCache.set(task.id, cache);
        }

        cache.node.classList.toggle('status-task--waiting', task.status === 'waiting');

        const cardIconName = taskCardIconName(task);
        if (cache.taskIconName !== cardIconName) {
            cache.taskIconName = cardIconName;
            cache.taskIconEl.innerHTML = '';
            if (cardIconName) {
                cache.taskIconEl.appendChild(icon(cardIconName));
                cache.taskIconEl.classList.remove('hidden');
            } else {
                cache.taskIconEl.classList.add('hidden');
            }
        }

        if (isSingleTask(task)) {
            const track = task.tracks[0];
            const title = track.title || '未知歌曲';
            const artist = track.artist || '';
            if (cache.labelTitleEl.textContent !== title) cache.labelTitleEl.textContent = title;
            if (cache.labelArtistEl.textContent !== artist) cache.labelArtistEl.textContent = artist;
        } else {
            const label = task.label || '下载任务';
            if (cache.labelTitleEl.textContent !== label) cache.labelTitleEl.textContent = label;
            if (cache.labelArtistEl.textContent !== '') cache.labelArtistEl.textContent = '';
        }

        rebuildActions(cache, task);

        updateProgressStyle(cache, task);

        const progress = getTaskProgress(task);
        cache.progressBar.style.width = `${progress}%`;

        updateStatsElement(cache.statsEl, getTaskStats(task));

        const isExpanded = isTaskExpanded(task);
        if (isExpanded) {
            updateExpandedContent(cache.expandedInner, task, cache);
            cache.expandedEl.classList.add('is-expanded');
        } else {
            cache.expandedEl.classList.remove('is-expanded');
        }

        return cache.node;
    }

    function renderTaskList(listEl, tasks) {
        const visibleIds = new Set(tasks.map((t) => t.id));

        for (const child of Array.from(listEl.children)) {
            const taskId = child.dataset.taskId;
            if (taskId && !visibleIds.has(taskId)) {
                child.remove();
            }
        }

        for (let i = 0; i < tasks.length; i++) {
            const task = tasks[i];
            const node = renderTaskCard(task);
            const current = listEl.children[i];
            if (current !== node) {
                if (current) listEl.insertBefore(node, current);
                else listEl.appendChild(node);
            }
        }

        while (listEl.children.length > tasks.length) {
            listEl.removeChild(listEl.lastChild);
        }
    }

    function clearStructure() {
        if (activeTitleEl) { activeTitleEl.remove(); activeTitleEl = null; }
        if (activeListEl) { activeListEl.remove(); activeListEl = null; }
        if (finishedTitleEl) { finishedTitleEl.remove(); finishedTitleEl = null; }
        if (finishedListEl) { finishedListEl.remove(); finishedListEl = null; }
        if (emptyEl) { emptyEl.remove(); emptyEl = null; }
    }

    function render() {
        const tasks = store.get().downloadTasks || [];
        const taskIds = new Set(tasks.map((t) => t.id));

        for (const [id, cache] of Array.from(taskCache)) {
            if (!taskIds.has(id)) {
                cache.node.remove();
                taskCache.delete(id);
            }
        }

        if (!tasks.length) {
            for (const cache of taskCache.values()) cache.node.remove();
            taskCache.clear();
            clearStructure();
            if (!emptyEl) {
                emptyEl = EmptyState('暂无下载任务', 'download');
                root.appendChild(emptyEl);
            }
            return;
        }

        if (emptyEl) { emptyEl.remove(); emptyEl = null; }

        const activeTasks = tasks.filter((t) => t.status === 'active' || t.status === 'waiting');
        const finishedTasks = tasks.filter((t) => t.status !== 'active' && t.status !== 'waiting');

        clearFinishedBtn.disabled = !finishedTasks.length;

        if (activeTasks.length) {
            if (!activeTitleEl) {
                activeTitleEl = el('div', { class: 'status-section-title' }, '进行中');
            }
            if (!activeListEl) {
                activeListEl = el('div', { class: 'status-list' });
            }
            if (toolbarEl.nextSibling !== activeTitleEl) {
                root.insertBefore(activeTitleEl, toolbarEl.nextSibling);
            }
            if (activeTitleEl.nextSibling !== activeListEl) {
                root.insertBefore(activeListEl, activeTitleEl.nextSibling);
            }
        } else {
            if (activeTitleEl) { activeTitleEl.remove(); activeTitleEl = null; }
            if (activeListEl) { activeListEl.remove(); activeListEl = null; }
        }

        if (finishedTasks.length) {
            if (!finishedTitleEl) {
                finishedTitleEl = el('div', { class: 'status-section-title' }, '历史记录');
            }
            if (!finishedListEl) {
                finishedListEl = el('div', { class: 'status-list' });
            }
            const afterNode = activeListEl || activeTitleEl || toolbarEl;
            if (afterNode.nextSibling !== finishedTitleEl) {
                root.insertBefore(finishedTitleEl, afterNode.nextSibling);
            }
            if (finishedTitleEl.nextSibling !== finishedListEl) {
                root.insertBefore(finishedListEl, finishedTitleEl.nextSibling);
            }
        } else {
            if (finishedTitleEl) { finishedTitleEl.remove(); finishedTitleEl = null; }
            if (finishedListEl) { finishedListEl.remove(); finishedListEl = null; }
        }

        if (activeListEl) {
            renderTaskList(activeListEl, activeTasks);
        }

        if (finishedListEl) {
            const sorted = [...finishedTasks].sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
            renderTaskList(finishedListEl, sorted);
        }
    }

    function scheduleRender() {
        if (pendingFrame) return;
        pendingFrame = requestAnimationFrame(() => {
            pendingFrame = null;
            render();
        });
    }

    const unsubscribe = store.subscribe(scheduleRender);

    return {
        node: root,
        destroy: () => {
            if (pendingFrame) cancelAnimationFrame(pendingFrame);
            unsubscribe();
        },
    };
}

export function SettingsView(ctx) {
    const { store, config } = ctx;
    const root = el('div', { class: 'settings-view' });

    const qualityInputs = new Map();
    const downloadInputs = new Map();
    const downloadModeInputs = new Map();
    const batchCategoryInputs = new Map();
    const lyricSaveModeInputs = new Map();
    const mvDirModeInputs = new Map();

    let perPageLabel = null;
    let perPageRange = null;
    let playProxyInput = null;
    let downloadProxyInput = null;
    let apiProxyInput = null;
    let downloadDirNameEl = null;
    let downloadThreadsLabel = null;
    let downloadThreadsRange = null;
    let concurrencyLabel = null;
    let concurrencyRange = null;
    let themeCustomEl = null;
    let themeBtnEl = null;
    let namingFormatInput = null;
    let seqCbInput = null;
    let seqFormatGroup = null;
    let seqStartInput = null;
    const seqFormatInputs = new Map();
    const themeModeInputs = new Map();

    function buildRadioGroup({ label, name, inputMap, onChange }) {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: label }));

        const options = el('div', { class: 'ena-radio-group' });

        for (const level of config.quality.levels) {
            const input = el('input', { type: 'radio', name });
            input.addEventListener('change', () => {
                if (input.checked) onChange(level.id);
            });
            inputMap.set(level.id, input);

            const dot = el('span', { class: 'dot' });
            const lbl = el('label', { class: 'ena-radio' },
                input,
                dot,
                el('span', { text: level.label })
            );
            options.appendChild(lbl);
        }

        group.appendChild(options);
        return group;
    }

    function buildCheckbox({ label, onChange }) {
        const input = el('input', { type: 'checkbox' });
        input.addEventListener('change', () => onChange(input.checked));

        const box = el('span', { class: 'box' });
        const lbl = el('label', { class: 'ena-checkbox' },
            input,
            box,
            el('span', { text: label })
        );

        return { input, node: lbl };
    }

    let themeGroupCleanup = null;

    function buildThemeGroup() {
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '主题' }));

        const grid = el('div', { class: 'theme-grid' });
        group.appendChild(grid);

        const hintEl = el('div', { class: 'setting-hint' });
        group.appendChild(hintEl);

        const tm = ctx.themeManager;

        function rebuild() {
            grid.innerHTML = '';
            if (!tm || !tm.manifest) {
                hintEl.textContent = '主题清单加载中…';
                return;
            }
            hintEl.textContent = '';
            const current = tm.currentThemeId;
            for (const meta of tm.manifest.themes) {
                const card = el('button', {
                    class: 'theme-card' + (meta.id === current ? ' is-active' : ''),
                    type: 'button',
                    title: meta.name,
                    dataset: { themeId: meta.id },
                });
                card.appendChild(el('div', { class: 'theme-card__meta' },
                    el('div', { class: 'theme-card__name', text: meta.name }),
                    el('div', { class: 'theme-card__author', text: meta.author || '' })
                ));
                card.addEventListener('click', async () => {
                    const ok = await tm.switchTheme(meta.id);
                    if (ok) rebuild();
                });
                grid.appendChild(card);
            }
        }

        rebuild();

        if (tm) {
            const unsub = tm.subscribe(() => rebuild());
            if (themeGroupCleanup) { try { themeGroupCleanup(); } catch (e) {} }
            themeGroupCleanup = unsub;
        }

        return group;
    }

    function buildAppearanceGroup() {
        const settings = store.get().settings;
        const group = el('div', { class: 'setting-group' });
        group.appendChild(el('div', { class: 'setting-label', text: '外观' }));

        group.appendChild(el('div', { class: 'setting-sublabel', text: '主题模式' }));

        const modeOptions = el('div', { class: 'ena-radio-group' });
        for (const m of THEME_MODES) {
            const input = el('input', { type: 'radio', name: 'theme-mode' });
            input.checked = (settings.themeMode || 'auto') === m.id;
            input.addEventListener('change', () => {
                if (input.checked) store.setThemeMode(m.id);
            });
            themeModeInputs.set(m.id, input);

            modeOptions.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: m.label })
            ));
        }
        group.appendChild(modeOptions);

        group.appendChild(el('div', { class: 'setting-sublabel', text: '主题色' }));

        const row = el('div', { class: 'theme-picker-row' });

        const themeCustom = document.createElement('input');
        themeCustom.type = 'color';
        themeCustom.className = 'theme-picker-input';
        themeCustom.tabIndex = -1;
        themeCustom.value = settings.themeColor || '#2d2d2d';
        themeCustom.addEventListener('input', (e) => store.setTheme(e.target.value));
        themeCustomEl = themeCustom;
        row.appendChild(themeCustom);

        const themeBtn = el('button', {
            class: 'ena-btn ena-btn--sm theme-color-btn',
            type: 'button',
            text: '选取颜色',
            title: '选取颜色',
        });

        themeBtnEl = themeBtn;

        themeBtn.addEventListener('click', () => {
            if (typeof themeCustom.showPicker === 'function') {
                try { themeCustom.showPicker(); return; } catch {}
            }
            themeCustom.click();
        });

        row.appendChild(themeBtn);

        const resetBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '恢复默认');
        resetBtn.addEventListener('click', () => store.setTheme(''));
        row.appendChild(resetBtn);

        group.appendChild(row);

        return group;
    }

    function build() {
        const settings = store.get().settings;
        root.innerHTML = '';

        const perPageGroup = el('div', { class: 'setting-group' });
        perPageLabel = el('div', {
            class: 'setting-label',
            text: `每页显示数量：${settings.perPage}`,
        });
        perPageRange = el('input', {
            type: 'range',
            class: 'ena-range',
            min: '20',
            max: '100',
            step: '10',
            value: String(settings.perPage),
        });
        perPageRange.addEventListener('input', (e) => {
            const val = Number(e.target.value);
            perPageLabel.textContent = `每页显示数量：${val}`;
        });
        perPageRange.addEventListener('change', (e) => {
            const val = Number(e.target.value);
            store.update({ settings: { ...store.get().settings, perPage: val } });
            store.persist();
        });
        perPageGroup.appendChild(perPageLabel);
        perPageGroup.appendChild(perPageRange);
        root.appendChild(perPageGroup);

        root.appendChild(buildThemeGroup());
        root.appendChild(buildAppearanceGroup());

        root.appendChild(buildRadioGroup({
            label: '播放音质',
            name: 'play-quality',
            inputMap: qualityInputs,
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, quality: v } });
                store.persist();
            },
        }));

        root.appendChild(buildRadioGroup({
            label: '默认下载音质',
            name: 'download-quality',
            inputMap: downloadInputs,
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, downloadQuality: v } });
                store.persist();
            },
        }));

        const proxyGroup = el('div', { class: 'setting-group' });
        proxyGroup.appendChild(el('div', { class: 'setting-label', text: '代理设置' }));

        const apiProxyCb = buildCheckbox({
            label: '接口请求使用代理',
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, apiProxy: v } });
                store.persist();
            },
        });
        apiProxyInput = apiProxyCb.input;

        const playProxyCb = buildCheckbox({
            label: '播放使用代理',
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, playProxy: v } });
                store.persist();
            },
        });
        playProxyInput = playProxyCb.input;

        const downloadProxyCb = buildCheckbox({
            label: '下载使用代理',
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, downloadProxy: v } });
                store.persist();
            },
        });
        downloadProxyInput = downloadProxyCb.input;

        proxyGroup.appendChild(el('div', { class: 'setting-checkboxes' },
            apiProxyCb.node,
            playProxyCb.node,
            downloadProxyCb.node
        ));
        root.appendChild(proxyGroup);

        const modeGroup = el('div', { class: 'setting-group' });
        modeGroup.appendChild(el('div', { class: 'setting-label', text: '下载方式' }));

        const supported = supportsFileSystemAccess();
        const blobInput = el('input', { type: 'radio', name: 'download-mode' });
        const streamInput = el('input', { type: 'radio', name: 'download-mode' });
        if (!supported) streamInput.disabled = true;

        blobInput.addEventListener('change', () => {
            if (blobInput.checked) {
                store.update({ settings: { ...store.get().settings, downloadMode: 'blob' } });
                store.persist();
            }
        });
        streamInput.addEventListener('change', () => {
            if (streamInput.checked) {
                store.update({ settings: { ...store.get().settings, downloadMode: 'stream' } });
                store.persist();
            }
        });

        downloadModeInputs.set('blob', blobInput);
        downloadModeInputs.set('stream', streamInput);

        const modeOptions = el('div', { class: 'ena-radio-group' },
            el('label', { class: 'ena-radio' },
                blobInput,
                el('span', { class: 'dot' }),
                el('span', { text: '内存缓存' })
            ),
            el('label', { class: 'ena-radio' },
                streamInput,
                el('span', { class: 'dot' }),
                el('span', { text: '直接流式下载到本地' })
            )
        );
        modeGroup.appendChild(modeOptions);

        if (!supported) {
            modeGroup.appendChild(el('div', {
                class: 'setting-hint',
                text: '当前浏览器不支持 File System Access API，只能使用内存缓存。'
            }));
        }

        root.appendChild(modeGroup);

        const dirGroup = el('div', { class: 'setting-group' });
        dirGroup.appendChild(el('div', { class: 'setting-label', text: '本地目录' }));

        downloadDirNameEl = el('div', { class: 'setting-dir-name', text: '未选择目录' });

        const pickBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '选择目录');
        pickBtn.addEventListener('click', async () => {
            if (!supportsFileSystemAccess()) {
                Toast('当前浏览器不支持', 'warning', 1600);
                return;
            }
            try {
                const handle = await pickDownloadDir();
                const name = handle.name || '';
                store.update({ settings: { ...store.get().settings, downloadDirName: name } });
                store.persist();
                Toast(`已选择目录：${name}`, 'success', 1800);
            } catch (err) {
                if (err.name === 'AbortError') return;
                Toast(`选择目录失败：${err.message}`, 'danger', 2600);
            }
        });

        const clearDirBtn = el('button', { class: 'ena-btn ena-btn--sm' }, '清除目录');
        clearDirBtn.addEventListener('click', async () => {
            await clearSavedDir();
            store.update({ settings: { ...store.get().settings, downloadDirName: '' } });
            store.persist();
            Toast('已清除本地目录', 'success', 1400);
        });

        dirGroup.appendChild(el('div', { class: 'setting-dir-row' },
            downloadDirNameEl,
            pickBtn,
            clearDirBtn
        ));
        root.appendChild(dirGroup);

        const mvDirGroup = el('div', { class: 'setting-group' });
        mvDirGroup.appendChild(el('div', { class: 'setting-label', text: '视频保存位置' }));

        const mvDirDefs = [
            { id: 'same', label: '与音频同路径' },
            { id: 'separate', label: '单独保存在 MV 子目录' },
        ];
        const mvDirOptions = el('div', { class: 'ena-radio-group' });
        for (const def of mvDirDefs) {
            const input = el('input', { type: 'radio', name: 'mv-dir-mode' });
            input.addEventListener('change', () => {
                if (input.checked) {
                    store.update({ settings: { ...store.get().settings, mvDirMode: def.id } });
                    store.persist();
                }
            });
            mvDirModeInputs.set(def.id, input);
            mvDirOptions.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: def.label })
            ));
        }
        mvDirGroup.appendChild(mvDirOptions);
        root.appendChild(mvDirGroup);

        const threadsGroup = el('div', { class: 'setting-group' });
        downloadThreadsLabel = el('div', {
            class: 'setting-label',
            text: `下载线程数：${settings.downloadThreads}`,
        });
        downloadThreadsRange = el('input', {
            type: 'range',
            class: 'ena-range',
            min: '1',
            max: '64',
            step: '1',
            value: String(settings.downloadThreads),
        });
        downloadThreadsRange.addEventListener('input', (e) => {
            const val = Number(e.target.value);
            downloadThreadsLabel.textContent = `下载线程数：${val}`;
        });
        downloadThreadsRange.addEventListener('change', (e) => {
            const val = Number(e.target.value);
            store.update({ settings: { ...store.get().settings, downloadThreads: val } });
            store.persist();
        });
        threadsGroup.appendChild(downloadThreadsLabel);
        threadsGroup.appendChild(downloadThreadsRange);
        root.appendChild(threadsGroup);

        const concurrencyGroup = el('div', { class: 'setting-group' });
        concurrencyLabel = el('div', {
            class: 'setting-label',
            text: `同时下载数量：${settings.concurrency}`,
        });
        concurrencyRange = el('input', {
            type: 'range',
            class: 'ena-range',
            min: '1',
            max: '10',
            step: '1',
            value: String(settings.concurrency),
        });
        concurrencyRange.addEventListener('input', (e) => {
            const val = Number(e.target.value);
            concurrencyLabel.textContent = `同时下载数量：${val}`;
        });
        concurrencyRange.addEventListener('change', (e) => {
            const val = Number(e.target.value);
            store.update({ settings: { ...store.get().settings, concurrency: val } });
            store.persist();
        });
        concurrencyGroup.appendChild(concurrencyLabel);
        concurrencyGroup.appendChild(concurrencyRange);
        root.appendChild(concurrencyGroup);

        const formatGroup = el('div', { class: 'setting-group' });
        formatGroup.appendChild(el('div', { class: 'setting-label', text: '命名格式' }));
        namingFormatInput = el('input', {
            type: 'text',
            class: 'ena-input setting-format-input',
            placeholder: '{title} - {artist}',
            value: settings.namingFormat || '',
        });
        namingFormatInput.addEventListener('input', (e) => {
            store.update({ settings: { ...store.get().settings, namingFormat: e.target.value } });
            store.persist();
        });
        formatGroup.appendChild(namingFormatInput);
        formatGroup.appendChild(el('div', {
            class: 'setting-hint',
            text: '可用占位符：{title} 歌曲名、{artist} 歌手名、{album} 专辑名',
        }));
        formatGroup.appendChild(el('div', { class: 'setting-sublabel', text: '批量下载文件名序号' }));

        const seqCb = buildCheckbox({
            label: '为批量下载的歌曲和歌词文件名添加序号',
            onChange: (v) => {
                store.update({ settings: { ...store.get().settings, batchFilenameSeq: v } });
                store.persist();
                if (seqFormatGroup) seqFormatGroup.classList.toggle('is-disabled', !v);
                if (seqStartInput) seqStartInput.disabled = !v;
            },
        });
        seqCbInput = seqCb.input;
        formatGroup.appendChild(el('div', { class: 'setting-checkboxes' }, seqCb.node));

        formatGroup.appendChild(el('div', { class: 'setting-sublabel', text: '序号格式' }));

        const FORMATS = [
            { id: '(n)', label: '(1)' },
            { id: 'n.', label: '1.' },
            { id: 'n)', label: '1)' },
            { id: '[n]', label: '[1]' },
            { id: 'n-', label: '1-' },
        ];
        const fmtOptions = el('div', { class: 'ena-radio-group' });
        for (const fmt of FORMATS) {
            const input = el('input', { type: 'radio', name: 'batch-filename-seq-format' });
            input.addEventListener('change', () => {
                if (input.checked) {
                    store.update({ settings: { ...store.get().settings, batchFilenameSeqFormat: fmt.id } });
                    store.persist();
                }
            });
            seqFormatInputs.set(fmt.id, input);
            fmtOptions.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: fmt.label })
            ));
        }
        seqFormatGroup = fmtOptions;
        formatGroup.appendChild(fmtOptions);

        formatGroup.appendChild(el('div', { class: 'setting-sublabel', text: '序号起始编号' }));
        seqStartInput = el('input', {
            type: 'number',
            class: 'ena-input setting-seq-start-input',
            min: '1',
            step: '1',
            value: String(normalizeSeqStart(settings.batchFilenameSeqStart)),
        });
        seqStartInput.addEventListener('change', () => {
            const n = normalizeSeqStart(seqStartInput.value);
            seqStartInput.value = String(n);
            store.update({ settings: { ...store.get().settings, batchFilenameSeqStart: n } });
            store.persist();
        });
        seqStartInput.disabled = !settings.batchFilenameSeq;
        formatGroup.appendChild(seqStartInput);
        root.appendChild(formatGroup);
        const categoryGroup = el('div', { class: 'setting-group' });
        categoryGroup.appendChild(el('div', { class: 'setting-label', text: '批量下载分类方式' }));

        const categoryDefs = [
            { id: 'none', label: '不分类' },
            { id: 'artist', label: '按歌手分类' },
            { id: 'album', label: '按专辑分类' },
        ];
        const categoryOptions = el('div', { class: 'ena-radio-group' });
        for (const c of categoryDefs) {
            const input = el('input', { type: 'radio', name: 'batch-category' });
            input.addEventListener('change', () => {
                if (input.checked) {
                    store.update({ settings: { ...store.get().settings, batchCategory: c.id } });
                    store.persist();
                }
            });
            batchCategoryInputs.set(c.id, input);
            categoryOptions.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: c.label })
            ));
        }
        categoryGroup.appendChild(categoryOptions);
        root.appendChild(categoryGroup);

        const lyricGroup = el('div', { class: 'setting-group' });
        lyricGroup.appendChild(el('div', { class: 'setting-label', text: '歌词批量保存方式' }));

        const lyricDefs = [
            { id: 'same', label: '和对应歌曲同路径' },
            { id: 'separate', label: '单独保存' },
        ];
        const lyricOptions = el('div', { class: 'ena-radio-group' });
        for (const m of lyricDefs) {
            const input = el('input', { type: 'radio', name: 'lyric-save-mode' });
            input.addEventListener('change', () => {
                if (input.checked) {
                    store.update({ settings: { ...store.get().settings, lyricSaveMode: m.id } });
                    store.persist();
                }
            });
            lyricSaveModeInputs.set(m.id, input);
            lyricOptions.appendChild(el('label', { class: 'ena-radio' },
                input,
                el('span', { class: 'dot' }),
                el('span', { text: m.label })
            ));
        }
        lyricGroup.appendChild(lyricOptions);
        root.appendChild(lyricGroup);

        sync();
    }

    function sync() {
        const settings = store.get().settings;

        if (perPageLabel) {
            const text = `每页显示数量：${settings.perPage}`;
            if (perPageLabel.textContent !== text) perPageLabel.textContent = text;
        }
        if (perPageRange && document.activeElement !== perPageRange) {
            const val = String(settings.perPage);
            if (perPageRange.value !== val) perPageRange.value = val;
        }

        for (const [id, input] of qualityInputs) {
            const want = id === settings.quality;
            if (input.checked !== want) input.checked = want;
        }
        for (const [id, input] of downloadInputs) {
            const want = id === settings.downloadQuality;
            if (input.checked !== want) input.checked = want;
        }

        if (apiProxyInput) {
            const want = !!settings.apiProxy;
            if (apiProxyInput.checked !== want) apiProxyInput.checked = want;
        }
        if (playProxyInput) {
            const want = !!settings.playProxy;
            if (playProxyInput.checked !== want) playProxyInput.checked = want;
        }
        if (downloadProxyInput) {
            const want = !!settings.downloadProxy;
            if (downloadProxyInput.checked !== want) downloadProxyInput.checked = want;
        }

        const supported = supportsFileSystemAccess();
        const mode = settings.downloadMode === 'stream' && supported ? 'stream' : 'blob';
        for (const [key, input] of downloadModeInputs) {
            const want = key === mode;
            if (input.checked !== want) input.checked = want;
        }

        if (downloadDirNameEl) {
            const text = settings.downloadDirName || '未选择目录';
            if (downloadDirNameEl.textContent !== text) downloadDirNameEl.textContent = text;
        }

        if (downloadThreadsLabel) {
            const text = `下载线程数：${settings.downloadThreads}`;
            if (downloadThreadsLabel.textContent !== text) downloadThreadsLabel.textContent = text;
        }
        if (downloadThreadsRange && document.activeElement !== downloadThreadsRange) {
            const val = String(settings.downloadThreads);
            if (downloadThreadsRange.value !== val) downloadThreadsRange.value = val;
        }

        if (concurrencyLabel) {
            const text = `同时下载数量：${settings.concurrency}`;
            if (concurrencyLabel.textContent !== text) concurrencyLabel.textContent = text;
        }
        if (concurrencyRange && document.activeElement !== concurrencyRange) {
            const val = String(settings.concurrency);
            if (concurrencyRange.value !== val) concurrencyRange.value = val;
        }

        if (themeCustomEl && document.activeElement !== themeCustomEl) {
            const want = settings.themeColor || '#2d2d2d';
            if (themeCustomEl.value !== want) themeCustomEl.value = want;
        }

        if (themeBtnEl) {
            if (settings.themeColor) {
                themeBtnEl.style.background = settings.themeColor;
                themeBtnEl.style.borderBottomColor = settings.themeColor;
                themeBtnEl.style.color = pickTextColor(settings.themeColor);
            } else {
                themeBtnEl.style.background = '';
                themeBtnEl.style.borderBottomColor = '';
                themeBtnEl.style.color = '';
            }
        }

        for (const [id, input] of themeModeInputs) {
            const want = id === (settings.themeMode || 'auto');
            if (input.checked !== want) input.checked = want;
        }

        if (namingFormatInput && document.activeElement !== namingFormatInput) {
            const want = settings.namingFormat || '';
            if (namingFormatInput.value !== want) namingFormatInput.value = want;
        }

        if (seqCbInput) {
            const want = !!settings.batchFilenameSeq;
            if (seqCbInput.checked !== want) seqCbInput.checked = want;
        }
        for (const [id, input] of seqFormatInputs) {
            const want = id === (settings.batchFilenameSeqFormat || '(n)');
            if (input.checked !== want) input.checked = want;
        }
        if (seqFormatGroup) {
            seqFormatGroup.classList.toggle('is-disabled', !settings.batchFilenameSeq);
        }
        if (seqStartInput) {
            const want = String(normalizeSeqStart(settings.batchFilenameSeqStart));
            if (document.activeElement !== seqStartInput && seqStartInput.value !== want) {
                seqStartInput.value = want;
            }
            seqStartInput.disabled = !settings.batchFilenameSeq;
        }

        for (const [id, input] of batchCategoryInputs) {
            const want = id === (settings.batchCategory || 'none');
            if (input.checked !== want) input.checked = want;
        }

        for (const [id, input] of lyricSaveModeInputs) {
            const want = id === (settings.lyricSaveMode || 'same');
            if (input.checked !== want) input.checked = want;
        }

        for (const [id, input] of mvDirModeInputs) {
            const want = id === (settings.mvDirMode || 'same');
            if (input.checked !== want) input.checked = want;
        }
    }

    build();

    const unsubscribe = store.subscribe(sync);

    return {
        node: root,
        destroy: () => {
            if (themeGroupCleanup) {
                try { themeGroupCleanup(); } catch (e) {}
                themeGroupCleanup = null;
            }
            unsubscribe();
        },
    };
}

export function openParseModal(ctx) {
    const { api, searchActions } = ctx;

    const TYPE_OPTIONS = [
        { value: 'song', label: '单曲' },
        { value: 'artist', label: '歌手' },
        { value: 'album', label: '专辑' },
        { value: 'playlist', label: '歌单' },
    ];

    let selectedType = 'song';
    let modal = null;
    let backBtn = null;

    const form = el('div', { class: 'parse-form' });
    form.appendChild(el('div', { class: 'setting-label', text: '内容类型' }));

    const dropdownWrap = el('div', { class: 'parse-form__dropdown' });
    const dropdown = Dropdown({
        options: TYPE_OPTIONS,
        value: selectedType,
        onChange: (v) => { selectedType = v; },
    });
    dropdownWrap.appendChild(dropdown.node);
    form.appendChild(dropdownWrap);

    form.appendChild(el('div', { class: 'setting-label', text: '内容 ID' }));

    const input = el('input', {
        type: 'text',
        class: 'ena-input parse-form__input',
        placeholder: '输入内容 ID',
        autocomplete: 'off',
    });
    form.appendChild(input);

    const resultWrap = el('div', { class: 'parse-result hidden' });
    const body = el('div', { class: 'parse-modal' }, form, resultWrap);

    function resetToForm() {
        form.classList.remove('hidden');
        resultWrap.classList.add('hidden');
        resultWrap.innerHTML = '';
        if (backBtn) backBtn.classList.add('hidden');
        input.value = '';
        input.focus();
    }

    function showSongResult(song) {
        form.classList.add('hidden');
        resultWrap.classList.remove('hidden');
        resultWrap.innerHTML = '';

        const list = el('div', { class: 'song-list' });
        list.appendChild(SongRow(song, songRowHandlers(song, ctx)));
        resultWrap.appendChild(list);

        if (backBtn) backBtn.classList.remove('hidden');
    }

    async function parseSong(id) {
        if (modal?.confirmBtn) {
            modal.confirmBtn.disabled = true;
            modal.confirmBtn.textContent = '解析中…';
        }
        try {
            const song = await api.song(id);
            if (!song) {
                Toast('未找到对应单曲', 'warning', 1600);
                return;
            }
            showSongResult(song);
        } catch (err) {
            Toast(`解析失败：${err.message}`, 'danger', 2600);
        } finally {
            if (modal?.confirmBtn) {
                modal.confirmBtn.disabled = false;
                modal.confirmBtn.textContent = '解析';
            }
        }
    }

    function parseAndOpen(id) {
        modal?.close();
        if (selectedType === 'artist') {
            searchActions.openArtist(id);
        } else if (selectedType === 'album') {
            searchActions.openAlbumById(id);
        } else if (selectedType === 'playlist') {
            searchActions.openPlaylistById(id);
        }
    }

    function handleSubmit() {
        const id = input.value.trim();
        if (!id) {
            Toast('请输入内容 ID', 'warning', 1600);
            return;
        }
        if (selectedType === 'song') {
            parseSong(id);
        } else {
            parseAndOpen(id);
        }
    }

    modal = openModal({
        title: '内容 ID 解析',
        body,
        confirmText: '解析',
        onConfirm: () => {
            handleSubmit();
            return false;
        },
    });

    if (modal && modal.headerEl && modal.titleEl) {
        backBtn = el('button', {
            class: 'ena-btn ena-btn--icon ena-modal__back hidden',
            title: '返回',
        }, icon('chevron-left'));

        backBtn.addEventListener('click', resetToForm);

        const headerLeft = el('div', { class: 'ena-modal__header-left' });
        headerLeft.appendChild(backBtn);
        headerLeft.appendChild(modal.titleEl);
        modal.headerEl.insertBefore(headerLeft, modal.headerEl.firstChild);
    }

    setTimeout(() => input.focus(), 100);

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleSubmit();
        }
    });
}

function HomeContent(ctx) {
    const { store } = ctx;
    const root = el('div', { class: 'home-view' });

    const welcome = el('div', { class: 'home-welcome' },
        el('h1', { class: 'home-title', text: '欢迎，从哪里开始？' })
    );
    root.appendChild(welcome);

    const actions = el('div', { class: 'home-actions' });

    const searchBtn = el('button', { class: 'home-action' },
        el('div', { class: 'home-action__icon' }, icon('search')),
        el('div', { class: 'home-action__text', text: '搜索内容' })
    );
    searchBtn.addEventListener('click', () => {
        requestAnimationFrame(() => {
            const input = document.getElementById('search-input');
            if (input) {
                input.focus();
                input.select();
            }
        });
    });
    actions.appendChild(searchBtn);

    const accountBtn = el('button', { class: 'home-action' });
    function renderAccount() {
        const account = store.get().account;
        accountBtn.innerHTML = '';
        if (account.connected) {
            accountBtn.appendChild(el('div', { class: 'home-action__icon' }, icon('heart')));
            accountBtn.appendChild(el('div', { class: 'home-action__text', text: '我喜欢的音乐' }));
        } else {
            accountBtn.appendChild(el('div', { class: 'home-action__icon' }, icon('user')));
            accountBtn.appendChild(el('div', { class: 'home-action__text', text: '连接网易云账户' }));
        }
    }
    accountBtn.addEventListener('click', () => {
        const account = store.get().account;
        if (account.connected) {
            store.setFavoritesTab('liked');
            store.update({ view: 'myfavorites' });
        } else {
            ctx.openAccountModal();
        }
    });
    renderAccount();
    actions.appendChild(accountBtn);

    const parseBtn = el('button', { class: 'home-action' },
        el('div', { class: 'home-action__icon' }, icon('link')),
        el('div', { class: 'home-action__text', text: '内容 ID 解析' })
    );
    parseBtn.addEventListener('click', () => openParseModal(ctx));
    actions.appendChild(parseBtn);

    root.appendChild(actions);

    let lastAccountKey = '';
    const unsubscribe = store.subscribe((state) => {
        const key = `${state.account.connected}|${state.account.uid}`;
        if (key === lastAccountKey) return;
        lastAccountKey = key;
        renderAccount();
    });

    return {
        node: root,
        destroy: () => unsubscribe(),
    };
}