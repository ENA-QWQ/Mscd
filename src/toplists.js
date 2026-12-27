import { mountVirtualSongs } from './virtual-list.js';
import { el } from './dom.js';
import { store } from './store.js';
import {
    icon,
    SongRow,
    CollectionCard,
    EmptyState,
    LoadingState,
    ErrorState,
    Toast,
    openModal,
    closeAllMenus,
    positionFloatingMenu,
    openHistoryModal,
    copyText,
    shareSong,
    openShareCardModal,
} from './components.js';
import {
    openBatchAddModal,
    openDownloadOptionsModal,
    openMvDownloadOptionsModal,
    handleDownloadLyric,
} from './views.js';

const CATEGORY_RULES = [
    {
        key: 'official',
        label: '官方榜',
        match: (item) => !!item.toplistType,
    },
    {
        key: 'genre',
        label: '风格流派',
        match: (item) => /电音|说唱|摇滚|民谣|国风|古典|ACG|VOCALOID|舞曲|慢摇|BEAT|R&B/i.test(item.title),
    },
    {
        key: 'overseas',
        label: '海外榜单',
        match: (item) => /韩语|日语|欧美|俄语|越南|泰语|UK|Billboard|Oricon|NRJ/i.test(item.title),
    },
    {
        key: 'brand',
        label: '品牌与场景',
        match: (item) => /车友|黑胶VIP|KTV|听歌识曲|星云|直播|赏音|喜力|星电音|乐夏|蛋仔|小天才|合伙人/i.test(item.title),
    },
    {
        key: 'hot',
        label: '热门实时',
        match: (item) => /实时|网络热歌|潜力爆款|潮流风向|AI歌曲/i.test(item.title),
    },
];

function matchCategory(item, key) {
    if (key === 'all') return true;
    if (key === 'other') return !CATEGORY_RULES.some((r) => r.match(item));
    const rule = CATEGORY_RULES.find((r) => r.key === key);
    return rule ? rule.match(item) : true;
}

function songHandlers(song, ctx) {
    const mvStr = song && song.mv != null ? String(song.mv) : '';
    const hasMv = mvStr !== '' && mvStr !== '0';
    return {
        ctx,
        selectable: true,
        selected: ctx.store.get().selection.some((s) => s.id === song.id),
        onToggleSelect: (s) => ctx.store.toggleSelection(s),
        onPlay: (s) => ctx.player.playNow(s),
        onPlayNext: (s) => {
            ctx.player.playNext(s);
            Toast(`已设为下一首播放：${s.title}`, 'success', 1600);
        },
        onDownloadNow: (s) => openDownloadOptionsModal(s, ctx, 'now'),
        onDownloadLyric: (s) => handleDownloadLyric(s, ctx),
        onAddDownloadList: (s) => openDownloadOptionsModal(s, ctx, 'addToList'),
        onDownloadMv: hasMv ? (s) => openMvDownloadOptionsModal(s, ctx, 'now') : null,
    };
}

function makeDescriptionEl(text, modalTitle) {
    if (!text) return null;
    const node = el('div', {
        class: 'detail-header__description',
        text,
    });
    node.style.cursor = 'pointer';
    node.setAttribute('title', '点击查看完整介绍');
    node.addEventListener('click', (e) => {
        e.stopPropagation();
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
            title: modalTitle,
            body,
            showCancel: false,
            confirmText: '关闭',
        });
    });
    return node;
}

export function createToplistsActions(ctx) {
    const { api, store } = ctx;

    return {
        async load(force = false) {
            const state = store.get().toplists;
            if (state.loading) return;
            if (!force && state.loadedAt && Date.now() - state.loadedAt < 5 * 60 * 1000) return;
            store.update({ toplists: { ...state, loading: true, error: null } });
            try {
                const items = await api.toplists();
                store.update({
                    toplists: { ...store.get().toplists, items, loading: false, loadedAt: Date.now() },
                });
            } catch (err) {
                store.update({
                    toplists: {
                        ...store.get().toplists,
                        loading: false,
                        error: err.message || '加载失败',
                    },
                });
            }
        },

        async open(id, meta = {}) {
            const cur = store.get().toplists;
            if (
                cur.detail
                && String(cur.detail.id) === String(id)
                && !cur.detail.error
            ) {
                if (store.get().view !== 'toplists') store.update({ view: 'toplists' });
                return;
            }

            const cached = cur.items.find((t) => String(t.id) === String(id)) || null;
            const merged = {
                id,
                title: meta.title || cached?.title || '加载中…',
                pic: meta.pic || cached?.pic || '',
                updateFrequency: meta.updateFrequency || cached?.updateFrequency || '',
                trackCount: meta.trackCount || cached?.trackCount || 0,
                playCount: meta.playCount || cached?.playCount || 0,
                description: meta.description || cached?.description || '',
            };

            store.update({
                view: 'toplists',
                toplists: {
                    ...cur,
                    detail: { ...merged, tracks: [], loading: true, error: null },
                },
            });

            try {
                const tracks = await api.playlist(id);
                const now = store.get().toplists;
                if (!now.detail || String(now.detail.id) !== String(id)) return;
                const updated = { ...now.detail, tracks, loading: false };
                if (!updated.title || updated.title === '加载中…') {
                    updated.title = tracks.length ? (tracks[0].album || '排行榜') : '排行榜';
                }
                if (!updated.pic) updated.pic = tracks[0]?.pic || '';
                if (!updated.trackCount) updated.trackCount = tracks.length;
                store.update({ toplists: { ...now, detail: updated } });
            } catch (err) {
                const now = store.get().toplists;
                if (!now.detail || String(now.detail.id) !== String(id)) return;
                store.update({
                    toplists: {
                        ...now,
                        detail: { ...now.detail, loading: false, error: err.message || '加载失败' },
                    },
                });
            }
        },

        close() {
            store.update({ toplists: { ...store.get().toplists, detail: null } });
        },

        setCategory(key) {
            const cur = store.get().toplists;
            if (cur.category === key) return;
            store.update({ toplists: { ...cur, category: key } });
        },
    };
}

export function TopListsView(ctx) {
    const { store, player } = ctx;
    const actions = createToplistsActions(ctx);
    const root = el('div', { class: 'toplists-view' });
    let lastState = null;
    let lastSongView = null;

    function renderSquare(state) {
        const header = el('div', { class: 'view-header' });
        header.appendChild(el('div', { class: 'view-header__left' }, el('div', { class: 'view-title', text: '排行榜' })));

        const filtered = state.items.filter((item) => matchCategory(item, state.category || 'all'));
        header.appendChild(el('span', {
            class: 'view-header__count',
            text: state.items.length ? `共 ${filtered.length} 个榜单` : '',
        }));
        root.appendChild(header);

        if (state.loading && !state.items.length) {
            root.appendChild(LoadingState('正在加载榜单…'));
            store.setVisibleTracks([]);
            return;
        }

        if (state.error) {
            root.appendChild(ErrorState(state.error, () => actions.load(true)));
            store.setVisibleTracks([]);
            return;
        }

        if (!state.items.length) {
            root.appendChild(EmptyState('暂无榜单', 'list'));
            store.setVisibleTracks([]);
            return;
        }

        const tabsEl = el('div', { class: 'search-tabs' });
        const tabsNav = el('div', { class: 'search-tabs__nav' });
        const tabs = [{ key: 'all', label: '全部' }, ...CATEGORY_RULES, { key: 'other', label: '其他' }];
        for (const tab of tabs) {
            const btn = el('button', { class: 'search-tab', type: 'button' }, tab.label);
            btn.dataset.key = tab.key;
            if ((state.category || 'all') === tab.key) btn.classList.add('is-active');
            btn.addEventListener('click', () => actions.setCategory(tab.key));
            tabsNav.appendChild(btn);
        }
        tabsEl.appendChild(tabsNav);
        root.appendChild(tabsEl);

        if (!filtered.length) {
            root.appendChild(EmptyState('该分类下暂无榜单', 'list'));
            store.setVisibleTracks([]);
            return;
        }

        const grid = el('div', { class: 'song-list song-list--playlist' });
        for (const item of filtered) {
            const card = CollectionCard({
                ...item,
                _type: 'playlist',
                artist: item.updateFrequency || '',
                _extra: { description: item.description || '', trackCount: item.trackCount },
            }, {
                ctx,
                preview: true,
                onOpen: () => actions.open(item.id, item),
            });
            grid.appendChild(card);
        }
        root.appendChild(grid);
        store.setVisibleTracks([]);
    }

    function podiumItem(song, rank) {
        const item = el('div', {
            class: 'toplist-podium__item' + (rank === 1 ? ' toplist-podium__item--first' : ''),
        });
        const cover = el('div', { class: 'toplist-podium__cover' });
        if (song.pic) {
            const img = el('img', { src: song.pic, alt: '', loading: 'lazy' });
            img.addEventListener('error', () => {
                cover.innerHTML = '';
                cover.appendChild(icon('music'));
            });
            cover.appendChild(img);
        } else {
            cover.appendChild(icon('music'));
        }
        cover.appendChild(el('div', { class: 'toplist-podium__overlay' }, icon('play', true)));
        item.appendChild(cover);

        const info = el('div', { class: 'toplist-podium__info' });
        info.appendChild(el('span', { class: 'toplist-podium__rank', text: String(rank) }));
        const text = el('div', { class: 'toplist-podium__text' });
        text.appendChild(el('div', { class: 'toplist-podium__title', text: song.title || '未知歌曲' }));
        text.appendChild(el('div', { class: 'toplist-podium__artist', text: song.artist || '未知歌手' }));
        info.appendChild(text);
        item.appendChild(info);

        const mvStr = song && song.mv != null ? String(song.mv) : '';
        const hasMv = mvStr !== '' && mvStr !== '0';
        const menuItems = [
            { icon: 'play-next', filled: true, text: '下一首播放', handler: (s) => { player.playNext(s); Toast(`已设为下一首播放：${s.title}`, 'success', 1600); } },
            { icon: 'plus', text: '添加下载队列', handler: (s) => openDownloadOptionsModal(s, ctx, 'addToList') },
            { icon: 'lyric', text: '下载歌词', handler: (s) => handleDownloadLyric(s, ctx) },
        ];
        if (hasMv) {
            menuItems.push({ icon: 'video', text: '下载 MV', handler: (s) => openMvDownloadOptionsModal(s, ctx, 'now') });
        }
        if (song.id) {
            menuItems.push({ icon: 'clock', text: '下载历史', handler: (s) => openHistoryModal(s, ctx) });
            menuItems.push({
                icon: 'copy',
                text: '复制内容 ID',
                handler: (s) => {
                    copyText(s.id).then((ok) => {
                        if (ok) Toast('已复制内容 ID：' + s.id, 'success', 1600);
                        else Toast('复制失败', 'danger', 1600);
                    });
                },
            });
            menuItems.push({ icon: 'link', text: '分享', handler: (s) => shareSong(s) });
            menuItems.push({ icon: 'share-card', text: '生成分享图', handler: (s) => openShareCardModal(s) });
        }

        const menuPanel = el('div', { class: 'song-menu-panel' });
        for (const menuItem of menuItems) {
            const btn = el('button', { class: 'song-menu-item' }, icon(menuItem.icon, menuItem.filled), el('span', { text: menuItem.text }));
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeAllMenus();
                menuItem.handler(song);
            });
            menuPanel.appendChild(btn);
        }

        const menuTrigger = el('button', {
            class: 'collection-card__more toplist-podium__more',
            title: '更多操作',
        }, icon('dots-vertical', true));
        const menuWrap = el('div', { class: 'collection-card__menu song-menu toplist-podium__menu' }, menuTrigger, menuPanel);

        menuTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = !menuWrap.classList.contains('is-open');
            closeAllMenus();
            if (willOpen) {
                menuWrap.classList.add('is-open');
                positionFloatingMenu(menuTrigger, menuPanel, { gap: 6, align: 'right' });
            }
        });

        item.appendChild(menuWrap);
        item.addEventListener('click', (e) => {
            if (e.target.closest('.song-menu')) return;
            player.playNow(song);
        });
        return item;
    }

    function renderDetail(state) {
        const detail = state.detail;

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

        const metaChildren = [];
        if (detail.updateFrequency) {
            metaChildren.push(el('span', { class: 'detail-header__artist', text: detail.updateFrequency }));
            metaChildren.push(el('span', { class: 'detail-header__dot', text: '·' }));
        }
        metaChildren.push(el('span', { class: 'detail-header__count', text: `共 ${detail.trackCount || detail.tracks.length} 首` }));

        const infoChildren = [];
        infoChildren.push(el('div', { class: 'detail-header__title', text: detail.title || '排行榜' }));
        if (detail.description) {
            infoChildren.push(makeDescriptionEl(detail.description, '榜单简介'));
        }
        infoChildren.push(el('div', { class: 'detail-header__meta' }, ...metaChildren));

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
            openBatchAddModal(detail.tracks, ctx, 'append');
        });

        infoChildren.push(el('div', { class: 'detail-header__actions' }, playAllBtn, downloadAllBtn));

        const info = el('div', { class: 'detail-header__info' }, ...infoChildren);
        header.appendChild(el('div', { class: 'detail-header__inner' }, cover, info));
        root.appendChild(header);

        if (detail.loading) {
            root.appendChild(LoadingState('正在加载榜单曲目…'));
            store.setVisibleTracks([]);
            return;
        }

        if (detail.error) {
            root.appendChild(ErrorState(detail.error, () => actions.open(detail.id, detail)));
            store.setVisibleTracks([]);
            return;
        }

        if (!detail.tracks.length) {
            root.appendChild(EmptyState('榜单暂无歌曲', 'music'));
            store.setVisibleTracks([]);
            return;
        }

        const tracks = detail.tracks;
        if (tracks.length) {
            const podium = el('div', { class: 'toplist-podium' });
            if (tracks[1]) podium.appendChild(podiumItem(tracks[1], 2));
            if (tracks[0]) podium.appendChild(podiumItem(tracks[0], 1));
            if (tracks[2]) podium.appendChild(podiumItem(tracks[2], 3));
            root.appendChild(podium);
        }

        const tail = tracks.slice(3);
        if (!tail.length) {
            store.setVisibleTracks([]);
            return;
        }

        const list = el('div', { class: 'song-list song-list--toplist-index' });
        if (store.get().settings.songView === 'detail') {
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
        mountVirtualSongs(list, tail, (song, i) => SongRow(song, {
            ...songHandlers(song, ctx),
            showIndex: true,
            index: 4 + i,
        }), { selectionSource: () => store.get().selection });
        root.appendChild(list);

        store.setVisibleTracks(tracks);
        store.setAllTracks(tracks);
        store.setFilteredTracks(tracks);
    }

    function render() {
        const state = store.get();
        const songView = state.settings.songView || 'tile';
        if (state.toplists === lastState && (!state.toplists.detail || songView === lastSongView)) {
            lastSongView = songView;
            return;
        }
        lastState = state.toplists;
        lastSongView = songView;

        root.innerHTML = '';
        if (state.toplists.detail) {
            renderDetail(state.toplists);
        } else {
            renderSquare(state.toplists);
        }
    }

    const unsubscribe = store.subscribe(render);

    void actions.load();

    return {
        node: root,
        destroy: () => {
            unsubscribe();
        },
    };
}
