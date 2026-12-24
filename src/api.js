import { config } from '../config.js';
import { store } from './store.js';

function applyApiProxy(url) {
    if (!url) return url;
    if (url.startsWith(config.proxy)) return url;
    let settings;
    try {
        settings = store.get().settings;
    } catch {
        return url;
    }
    if (!settings || !settings.apiProxy) return url;
    if (!config.proxy) return url;
    return config.proxy + encodeURIComponent(url);
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('请求超时')), ms)
        ),
    ]);
}

async function fetchWithRetry(url, options = {}, retryConfig = config.retry) {
    const { maxRetries, baseDelay } = retryConfig;
    let lastError;
    url = applyApiProxy(upgradeToHttps(url));

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), config.timeout);

            const response = await fetch(url, {
                ...options,
                signal: controller.signal,
                redirect: 'follow',
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            return response;
        } catch (error) {
            lastError = error;

            if (error.name === 'AbortError') {
                throw new Error('请求超时');
            }

            if (attempt === maxRetries) break;

            const delay = baseDelay * Math.pow(2, attempt - 1);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    throw lastError;
}

function upgradeToHttps(url) {
    if (!url) return url;
    if (url.startsWith('http://')) return 'https://' + url.slice(7);
    return url;
}

function extractIdFromUrl(url) {
    if (!url) return '';
    try {
        return new URL(url).searchParams.get('id') || '';
    } catch {
        return '';
    }
}

function normalizeSong(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const artist = Array.isArray(raw.artist)
        ? raw.artist.filter(Boolean).join(' / ')
        : typeof raw.artist === 'string'
            ? raw.artist
            : Array.isArray(raw.artists)
                ? raw.artists.map(a => a?.name).filter(Boolean).join(' / ')
                : '';

    const album = typeof raw.album === 'string'
        ? raw.album
        : raw.album?.name
        ?? raw.al?.name
        ?? '';

    const idFromUrl = extractIdFromUrl(raw.url);
    const id = String(raw.id ?? raw.url_id ?? raw.song_id ?? idFromUrl ?? '');

    return {
        id,
        title: raw.name ?? raw.title ?? '',
        artist,
        artists: [],
        album,
        albumId: '',
        pop: null,
        url: raw.url ?? '',
        pic: raw.pic ?? raw.cover ?? '',
        lrc: raw.lrc ?? '',
        duration: raw.duration ?? 0,
        trackNo: Number.isFinite(Number(raw.no)) && Number(raw.no) > 0 ? Number(raw.no) : null,
        mv: raw.mv != null ? String(raw.mv) : (raw.mvid != null ? String(raw.mvid) : ''),
    };
}

class MetingAdapter {
    constructor(base) {
        this.base = base;
    }

    buildUrl(params) {
        const url = new URL(this.base);
        Object.entries(params).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== '') {
                url.searchParams.set(key, String(value));
            }
        });
        return url.toString();
    }

    async request(params) {
        const url = this.buildUrl(params);
        const response = await fetchWithRetry(url);
        const text = await response.text();
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    pickArray(data) {
        if (Array.isArray(data)) return data;
        if (data && Array.isArray(data.data)) return data.data;
        if (data && Array.isArray(data.result)) return data.result;
        if (data && Array.isArray(data.songs)) return data.songs;
        if (data && Array.isArray(data.tracks)) return data.tracks;
        if (data && Array.isArray(data.playlists)) return data.playlists;
        if (data && Array.isArray(data.albums)) return data.albums;
        return [];
    }

    async search(keyword, { limit = 50, offset = 0, searchType = 1 } = {}) {
        const page = Math.floor(offset / limit) + 1;
        const data = await this.request({
            server: 'netease',
            type: 'search',
            id: keyword,
            search_type: searchType,
            limit,
            page,
        });
        const list = this.pickArray(data);
        const items = list.map(normalizeSong).filter(Boolean);
        return { items, total: null };
    }

    async searchSuggest(keyword) {
        const empty = { keywords: [], songs: [], artists: [], albums: [] };
        const kw = String(keyword || '').trim();
        if (!kw) return empty;
        try {
            const { items } = await this.search(kw, { limit: 5, offset: 0, searchType: 1 });
            return { ...empty, songs: items || [] };
        } catch {
            return empty;
        }
    }

    async song(id) {
        const data = await this.request({ server: 'netease', type: 'song', id });
        const list = this.pickArray(data);
        return list.map(normalizeSong).filter(Boolean)[0] ?? null;
    }

    async songUrl(id, br) {
        const url = upgradeToHttps(this.buildUrl({ server: 'netease', type: 'url', id, br }));
        const response = await fetch(url, {
            method: 'GET',
            redirect: 'follow',
            referrerPolicy: 'no-referrer',
        });

        const finalUrl = response.url;

        if (finalUrl && finalUrl !== url) {
            try { response.body?.cancel(); } catch {}
            return upgradeToHttps(finalUrl);
        }

        const text = (await response.text()).trim();
        if (text.startsWith('@')) return upgradeToHttps(text.slice(1));
        if (text.startsWith('http')) return upgradeToHttps(text);
        throw new Error('无法解析音频地址');
    }

    async lyric(id) {
        try {
            const url = this.buildUrl({ server: 'netease', type: 'lrc', id });
            const response = await fetchWithRetry(url, {}, { maxRetries: 2, baseDelay: 800 });
            return await response.text();
        } catch {
            return '';
        }
    }

    async playlist(id) {
        const data = await this.request({ server: 'netease', type: 'playlist', id });
        const list = this.pickArray(data);
        return list.map(normalizeSong).filter(Boolean);
    }

    async album(id) {
        const data = await this.request({ server: 'netease', type: 'album', id });
        const list = this.pickArray(data);
        return list.map(normalizeSong).filter(Boolean);
    }
}

class NeteaseAdapter {
    constructor(base) {
        this.base = base.replace(/\/+$/, '');
    }

    buildUrl(path, params = {}) {
        const url = new URL(this.base + path);
        Object.entries(params).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== '') {
                url.searchParams.set(key, String(value));
            }
        });
        return url.toString();
    }

    async request(path, params = {}) {
        const url = this.buildUrl(path, params);
        const response = await fetchWithRetry(url);
        const text = await response.text();
        if (!text) return null;
        return JSON.parse(text);
    }

    pickArray(list) {
        if (!Array.isArray(list)) return [];
        return list.filter(Boolean);
    }

    normalizeSong(item) {
        if (!item) return null;

        let artists = item.ar || item.artists || [];
        if (!Array.isArray(artists) && artists?.name) {
            artists = [artists];
        }
        const artistList = artists
            .map(a => ({ id: String(a?.id ?? ''), name: a?.name ?? '' }))
            .filter(a => a.name);
        const artist = artistList.map(a => a.name).join(' / ');

        const albumObj = item.al || item.album || {};
        const albumName = albumObj.name
            ?? item.al?.name
            ?? item.album?.name
            ?? '';
        const albumId = String(albumObj.id ?? item.al?.id ?? item.album?.id ?? '');
        const pic = albumObj.picUrl ?? albumObj.pic ?? '';

        let duration = Number(item.dt ?? item.duration ?? 0) || 0;
        if (duration > 10000) duration = Math.round(duration / 1000);

        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist,
            artists: artistList,
            album: albumName,
            albumId,
            pop: typeof item.pop === 'number' ? item.pop : null,
            url: '',
            pic,
            lrc: '',
            duration,
            mv: item.mv != null ? String(item.mv) : (item.mvid != null ? String(item.mvid) : ''),
        };
    }

    normalizeMv(item) {
        if (!item) return null;
        const rawArtists = Array.isArray(item.artists) ? item.artists : [];
        const artists = rawArtists
            .map(a => ({ id: String(a?.id ?? ''), name: a?.name ?? '' }))
            .filter(a => a.name);
        const artist = item.artistName || artists.map(a => a.name).join(' / ');
        const duration = Math.round((Number(item.duration) || 0) / 1000);
        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist,
            artists,
            album: '',
            albumId: '',
            pop: null,
            url: '',
            pic: upgradeToHttps(item.cover ?? item.imgurl ?? ''),
            lrc: '',
            duration,
            mv: String(item.id ?? ''),
            _type: 'mv',
            _extra: {
                playCount: Number(item.playCount) || 0,
                briefDesc: item.briefDesc ?? '',
                desc: item.desc ?? '',
            },
        };
    }

    normalizeArtist(item) {
        if (!item) return null;
        const alias = Array.isArray(item.alias)
            ? item.alias.filter(Boolean).join(' / ')
            : (typeof item.alias === 'string' ? item.alias : '');
        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist: alias,
            url: '',
            pic: item.picUrl ?? item.img1v1Url ?? '',
            lrc: '',
            duration: 0,
            _type: 'artist',
            _extra: {
                albumSize: item.albumSize ?? 0,
                musicSize: item.musicSize ?? 0,
            },
        };
    }

    normalizeUser(item) {
        if (!item) return null;
        return {
            uid: String(item.userId ?? ''),
            nickname: item.nickname ?? '',
            avatarUrl: item.avatarUrl ?? '',
            signature: item.signature ?? '',
        };
    }

    normalizeUserPlaylist(item) {
        if (!item) return null;
        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist: item.creator?.nickname ?? '',
            pic: item.coverImgUrl ?? '',
            lrc: '',
            duration: 0,
            _type: 'playlist',
            _extra: {
                trackCount: item.trackCount ?? 0,
                playCount: item.playCount ?? 0,
                description: item.description ?? '',
            },
            _creatorId: String(item.creator?.userId ?? ''),
            _specialType: item.specialType ?? 0,
            _privacy: item.privacy ?? 0,
            _subscribed: item.subscribed === true,
        };
    }

    normalizeAlbum(item) {
        if (!item) return null;
        const rawArtists = Array.isArray(item.artists) ? item.artists : (item.artist ? [item.artist] : []);
        const artists = rawArtists
            .map(a => ({ id: String(a?.id ?? ''), name: a?.name ?? '' }))
            .filter(a => a.name);
        const artist = artists.map(a => a.name).join(' / ');
        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist,
            artists,
            url: '',
            pic: item.picUrl ?? item.blurPicUrl ?? '',
            lrc: '',
            duration: 0,
            _type: 'album',
            _extra: {
                size: item.size ?? 0,
                publishTime: item.publishTime ?? 0,
                description: item.description ?? '',
            },
        };
    }

    normalizePlaylist(item) {
        if (!item) return null;
        return {
            id: String(item.id ?? ''),
            title: item.name ?? '',
            artist: item.creator?.nickname ?? '',
            url: '',
            pic: item.coverImgUrl ?? '',
            lrc: '',
            duration: 0,
            _type: 'playlist',
            _extra: {
                trackCount: item.trackCount ?? 0,
                playCount: item.playCount ?? 0,
                description: item.description ?? '',
            },
        };
    }

    async search(keyword, { limit = 30, offset = 0, searchType = 1 } = {}) {
        const data = await this.request('/cloudsearch', {
            keywords: keyword,
            type: searchType,
            limit,
            offset,
        });

        if (!data || !data.result) return { items: [], total: 0 };

        const r = data.result;
        let items = [];
        let total = 0;

        if (searchType === 1) {
            items = this.pickArray(r.songs || []).map(s => this.normalizeSong(s));
            total = r.songCount ?? items.length;
        } else if (searchType === 10) {
            items = this.pickArray(r.albums || []).map(a => this.normalizeAlbum(a));
            total = r.albumCount ?? items.length;
        } else if (searchType === 100) {
            items = this.pickArray(r.artists || []).map(a => this.normalizeArtist(a));
            total = r.artistCount ?? items.length;
        } else if (searchType === 1000) {
            items = this.pickArray(r.playlists || []).map(p => this.normalizePlaylist(p));
            total = r.playlistCount ?? items.length;
        } else if (searchType === 1004) {
            items = this.pickArray(r.mvs || []).map(m => this.normalizeMv(m)).filter(Boolean);
            total = r.mvCount ?? items.length;
        }

        return { items, total };
    }

    async lightRequest(path, params, signal) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        const onAbort = () => controller.abort();
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            const url = applyApiProxy(upgradeToHttps(this.buildUrl(path, params)));
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    async suggestRequest(params, signal) {
        return this.lightRequest('/search/suggest', params, signal);
    }

    async searchSuggest(keyword, { signal } = {}) {
        const kw = String(keyword || '').trim();
        const empty = { keywords: [], songs: [], artists: [], albums: [] };
        if (!kw) return empty;
        const [entityRes, keywordRes] = await Promise.allSettled([
            this.suggestRequest({ keywords: kw }, signal),
            this.suggestRequest({ keywords: kw, type: 'mobile' }, signal),
        ]);
        const keywords = [];
        if (keywordRes.status === 'fulfilled') {
            const list = keywordRes.value?.result?.allMatch || [];
            for (const item of list) {
                const text = String(item?.keyword || '').trim();
                if (text) keywords.push(text);
            }
        }
        const result = { ...empty, keywords };
        if (entityRes.status !== 'fulfilled') return result;
        const r = entityRes.value?.result || {};
        result.songs = this.pickArray(r.songs).map((s) => this.normalizeSong(s)).filter(Boolean);
        result.artists = this.pickArray(r.artists).map((a) => this.normalizeArtist(a)).filter(Boolean);
        result.albums = this.pickArray(r.albums).map((a) => this.normalizeAlbum(a)).filter(Boolean);
        const needsPic = result.songs.some((s) => !s.pic) || result.albums.some((a) => !a.pic);
        if (needsPic) {
            const songPicById = new Map();
            const albumPicById = new Map();
            const tasks = [];
            const songIds = result.songs.filter((s) => s.id && !s.pic).map((s) => s.id);
            if (songIds.length) {
                tasks.push(
                    this.lightRequest('/song/detail', { ids: songIds.join(',') }, signal)
                        .then((data) => {
                            for (const raw of data?.songs || []) {
                                const item = this.normalizeSong(raw);
                                if (!item || !item.pic) continue;
                                if (item.id) songPicById.set(item.id, item.pic);
                                if (item.albumId && !albumPicById.has(item.albumId)) albumPicById.set(item.albumId, item.pic);
                            }
                        })
                        .catch(() => {})
                );
            }
            for (const album of result.albums.filter((a) => a.id && !a.pic)) {
                tasks.push(
                    this.lightRequest('/album', { id: album.id }, signal)
                        .then((data) => {
                            const item = data?.album ? this.normalizeAlbum(data.album) : null;
                            if (item && item.id && item.pic) albumPicById.set(item.id, item.pic);
                        })
                        .catch(() => {})
                );
            }
            await Promise.all(tasks);
            for (const song of result.songs) {
                if (!song.pic) song.pic = songPicById.get(song.id) || albumPicById.get(song.albumId) || '';
            }
            for (const album of result.albums) {
                if (!album.pic) album.pic = albumPicById.get(album.id) || '';
            }
        }
        return result;
    }

    async song(id) {
        const data = await this.request('/song/detail', { ids: id });
        const songs = data?.songs || [];
        return songs.length ? this.normalizeSong(songs[0]) : null;
    }

    async songUrl(id, br) {
        const brLevel = br >= 2000 ? 999000 : br >= 320 ? 320000 : 128000;

        const data = await this.request('/song/url', { id, br: brLevel });
        const item = data?.data?.[0];

        if (!item || !item.url) {
            try {
                const level = br >= 2000 ? 'lossless' : br >= 320 ? 'exhigh' : 'standard';
                const data2 = await this.request('/song/url/v1', { id, level });
                const item2 = data2?.data?.[0];
                if (item2?.url) return upgradeToHttps(item2.url);
            } catch {
            }
            throw new Error('无法获取歌曲 URL');
        }

        return upgradeToHttps(item.url);
    }

    async lyric(id) {
        try {
            const data = await this.request('/lyric', { id });
            return data?.lrc?.lyric ?? '';
        } catch {
            return '';
        }
    }

    async lyricNew(id) {
        try {
            const url = applyApiProxy(upgradeToHttps(this.buildUrl('/lyric/new', { id })));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 30000);
            let response;
            try {
                response = await fetch(url, {
                    signal: controller.signal,
                    redirect: 'follow',
                });
            } finally {
                clearTimeout(timer);
            }
            if (!response.ok) return { lrc: '', yrc: '', tlyric: '' };
            const data = JSON.parse(await response.text());
            return {
                lrc: data?.lrc?.lyric ?? '',
                yrc: data?.yrc?.lyric ?? '',
                tlyric: data?.tlyric?.lyric ?? '',
            };
        } catch {
            return { lrc: '', yrc: '', tlyric: '' };
        }
    }

    async playlist(id) {
        const data = await this.request('/playlist/detail', { id });
        const playlist = data?.playlist;
        if (!playlist) return [];

        const total = playlist.trackCount || 0;
        const pageSize = 500;
        const pages = Math.max(1, Math.ceil(total / pageSize));

        const tasks = [];
        for (let i = 0; i < pages; i++) {
            tasks.push(this.request('/playlist/track/all', {
                id,
                limit: pageSize,
                offset: i * pageSize,
            }));
        }

        const results = await Promise.all(tasks);
        const all = [];
        for (const r of results) {
            if (r && Array.isArray(r.songs)) {
                for (const s of r.songs) {
                    const song = this.normalizeSong(s);
                    if (song) all.push(song);
                }
            }
        }

        if (!all.length) {
            return (playlist.tracks || []).map(t => this.normalizeSong(t)).filter(Boolean);
        }

        return all;
    }

    async album(id) {
        const data = await this.request('/album', { id });
        const songs = data?.songs || [];
        return songs.map(s => this.normalizeSong(s)).filter(Boolean);
    }

    async albumInfo(id) {
        const data = await this.request('/album', { id });
        const album = data?.album;
        if (!album) return null;
        return this.normalizeAlbum(album);
    }

    async playlistInfo(id) {
        const data = await this.request('/playlist/detail', { id });
        const playlist = data?.playlist;
        if (!playlist) return null;
        return this.normalizePlaylist(playlist);
    }

    async toplists() {
        const data = await this.request('/toplist');
        if (!data || !Array.isArray(data.list)) return [];
        return data.list
            .map((item) => ({
                id: String(item?.id ?? ''),
                title: item?.name ?? '',
                pic: upgradeToHttps(item?.coverImgUrl ?? ''),
                artist: item?.updateFrequency ?? '',
                updateFrequency: item?.updateFrequency ?? '',
                toplistType: item?.ToplistType ?? '',
                trackCount: Number(item?.trackCount) || 0,
                playCount: Number(item?.playCount) || 0,
                subscribedCount: Number(item?.subscribedCount) || 0,
                description: item?.description ?? '',
            }))
            .filter((t) => t.id);
    }

    async playlistPreview(id, limit = 5) {
        const data = await this.request('/playlist/detail', { id });
        const playlist = data?.playlist;
        if (!playlist) return { tracks: [], total: 0 };
        const total = Number(playlist.trackCount) || 0;
        const raw = Array.isArray(playlist.tracks) ? playlist.tracks.slice(0, limit) : [];
        const tracks = raw.map(t => this.normalizeSong(t)).filter(Boolean);
        return { tracks, total };
    }

    async artistDetail(id) {
        const data = await this.request('/artist/detail', { id });
        const a = data?.data?.artist;
        if (!a) throw new Error('无法获取歌手信息');
        const alias = Array.isArray(a.alias)
            ? a.alias.filter(Boolean).join(' / ')
            : (typeof a.alias === 'string' ? a.alias : '');
        return {
            id: String(a.id ?? id),
            name: a.name ?? '',
            pic: a.cover ?? a.avatar ?? '',
            alias,
            briefDesc: a.briefDesc ?? '',
            albumSize: a.albumSize ?? 0,
            musicSize: a.musicSize ?? 0,
            mvSize: a.mvSize ?? 0,
        };
    }

    async artistSongs(id, { limit = 50, offset = 0 } = {}) {
        const data = await this.request('/artists', { id, limit, offset });
        const songs = (data?.hotSongs || []).map(s => this.normalizeSong(s)).filter(Boolean);
        return { songs };
    }

    async artistAlbums(id, { limit = 50, offset = 0 } = {}) {
        const data = await this.request('/artist/album', { id, limit, offset });
        const albums = (data?.hotAlbums || []).map(a => this.normalizeAlbum(a)).filter(Boolean);
        const total = data?.artist?.albumSize || albums.length;
        return { albums, total };
    }

    async artistMvs(id, { limit = 50, offset = 0 } = {}) {
        const data = await this.request('/artist/mv', { id, limit, offset });
        const mvs = (data?.mvs || []).map(m => this.normalizeMv(m)).filter(Boolean);
        return { mvs, hasMore: data?.hasMore === true };
    }

    async searchUser(keyword, { limit = 30, offset = 0 } = {}) {
        const data = await this.request('/cloudsearch', {
            keywords: keyword,
            type: 1002,
            limit,
            offset,
        });
        const r = data?.result;
        if (!r) return { users: [], total: 0 };
        const users = (r.userprofiles || []).map(u => this.normalizeUser(u)).filter(Boolean);
        return { users, total: r.userprofileCount ?? users.length };
    }

    async userDetail(uid) {
        const data = await this.request('/user/detail', { uid });
        const profile = data?.profile;
        if (!profile) throw new Error('无法获取用户信息');
        return {
            uid: String(profile.userId ?? uid),
            nickname: profile.nickname ?? '',
            avatarUrl: profile.avatarUrl ?? '',
            signature: profile.signature ?? '',
            description: profile.description ?? '',
            playlistCount: profile.playlistCount ?? 0,
            followeds: profile.followeds ?? 0,
            follows: profile.follows ?? 0,
            level: profile.level ?? 0,
            listenSongs: profile.listenSongs ?? 0,
        };
    }

    async userPlaylists(uid) {
        const data = await this.request('/user/playlist', { uid });
        const playlists = (data?.playlist || []).map(p => this.normalizeUserPlaylist(p)).filter(Boolean);
        return { playlists, more: data?.more === true };
    }

    async userFollows(uid, { limit = 100, offset = 0 } = {}) {
        const data = await this.request('/user/follows', { uid, limit, offset });
        const follows = (data?.follow || []).map((u) => {
            if (!u) return null;
            return {
                uid: String(u.userId ?? ''),
                nickname: u.nickname ?? '',
                avatarUrl: u.avatarUrl ?? '',
                signature: u.signature ?? '',
                userType: u.userType ?? 0,
                artistId: u.artistId ? String(u.artistId) : '',
                musicSize: u.musicSize ?? u.artist?.musicSize ?? 0,
                albumSize: u.albumSize ?? u.artist?.albumSize ?? 0,
            };
        }).filter(Boolean);
        return { follows, more: data?.more === true };
    }

    async playlistTrackAll(id, { limit = 500, offset = 0 } = {}) {
        const data = await this.request('/playlist/track/all', { id, limit, offset });
        const songs = (data?.songs || []).map(s => this.normalizeSong(s)).filter(Boolean);
        return { songs };
    }

    async mvDetail(mvid) {
        const data = await this.request('/mv/detail', { mvid });
        const detail = data?.data;
        if (!detail) throw new Error('无法获取 MV 详情');
        return {
            id: String(detail.id ?? mvid),
            name: detail.name ?? '',
            artistName: detail.artistName ?? '',
            cover: upgradeToHttps(detail.cover ?? ''),
            duration: Number(detail.duration ?? 0),
            playCount: detail.playCount ?? 0,
            publishTime: detail.publishTime ?? '',
            brs: Array.isArray(detail.brs)
                ? detail.brs.filter(b => b && typeof b.br === 'number')
                : [],
        };
    }

    async mvUrl(id, r = 1080) {
        const data = await this.request('/mv/url', { id, r });
        const item = data?.data;
        if (!item || !item.url) throw new Error('无法获取 MV 地址');
        return {
            url: upgradeToHttps(item.url),
            r: item.r ?? r,
            size: item.size ?? 0,
            expi: item.expi ?? 0,
        };
    }

    async simiSong(id, limit = 30) {
        if (!id) return [];
        const target = Math.max(20, limit);
        const seen = new Set([String(id)]);
        const result = [];

        try {
            const data = await this.request('/simi/song', { id });
            for (const raw of data?.songs || []) {
                const s = this.normalizeSong(raw);
                if (!s || !s.id) continue;
                if (seen.has(String(s.id))) continue;
                seen.add(String(s.id));
                result.push(s);
            }
        } catch {}

        if (result.length >= target) return result.slice(0, limit);

        let artistId = '';
        let albumId = '';
        try {
            const songDetail = await this.request('/song/detail', { ids: id });
            const detail = songDetail?.songs?.[0];
            artistId = detail?.ar?.[0]?.id ? String(detail.ar[0].id) : '';
            albumId = detail?.al?.id ? String(detail.al.id) : '';
        } catch {}

        if (artistId) {
            try {
                const artistHot = await this.request('/artists', { id: artistId, limit: 100 });
                for (const raw of artistHot?.hotSongs || []) {
                    const s = this.normalizeSong(raw);
                    if (!s || !s.id) continue;
                    if (seen.has(String(s.id))) continue;
                    seen.add(String(s.id));
                    result.push(s);
                    if (result.length >= target) break;
                }
            } catch {}
        }

        if (result.length >= target) return result.slice(0, limit);

        if (albumId) {
            try {
                const albumData = await this.request('/album', { id: albumId });
                for (const raw of albumData?.songs || []) {
                    const s = this.normalizeSong(raw);
                    if (!s || !s.id) continue;
                    if (seen.has(String(s.id))) continue;
                    seen.add(String(s.id));
                    result.push(s);
                    if (result.length >= target) break;
                }
            } catch {}
        }

        return result.slice(0, limit);
    }
}

export class Meting {
    constructor(cfg = config) {
        this.config = cfg;

        const backends = cfg.backends || {};
        const metingBase = backends.meting?.base ?? cfg.backend;
        const neteaseBase = backends.netease?.base ?? 'http://localhost:3000';

        this.adapters = {
            meting: new MetingAdapter(metingBase),
            netease: new NeteaseAdapter(neteaseBase),
        };

        this.services = cfg.services || {};
    }

    pick(feature) {
        const name = this.services[feature] || 'meting';
        const adapter = this.adapters[name];
        if (!adapter) throw new Error(`未知后端: ${name}`);
        return adapter;
    }

    async enrichSongsWithAlbum(songs) {
        if (!Array.isArray(songs) || !songs.length) return songs;

        const needs = songs.filter((s) => s && s.id && (!s.album || !s.albumId || !s.artists || !s.artists.length));
        if (!needs.length) return songs;

        const netease = this.adapters && this.adapters.netease;
        if (!netease || typeof netease.request !== 'function') return songs;

        const detailById = new Map();
        const ids = needs.map((s) => String(s.id));
        const BATCH = 100;

        for (let i = 0; i < ids.length; i += BATCH) {
            const batch = ids.slice(i, i + BATCH);
            try {
                const data = await netease.request('/song/detail', { ids: batch.join(',') });
                const list = (data && data.songs) || [];
                for (const ds of list) {
                    const albumName = ds?.al?.name || ds?.album?.name || '';
                    const albumId = String(ds?.al?.id ?? ds?.album?.id ?? '');
                    const rawArtists = ds?.ar || ds?.artists || [];
                    const artists = (Array.isArray(rawArtists) ? rawArtists : [])
                        .map(a => ({ id: String(a?.id ?? ''), name: a?.name ?? '' }))
                        .filter(a => a.name);
                    const pop = typeof ds?.pop === 'number' ? ds.pop : null;
                    detailById.set(String(ds.id), { album: albumName, albumId, artists, pop });
                }
            } catch {}
        }

        if (!detailById.size) return songs;

        return songs.map((s) => {
            if (!s || !s.id) return s;
            const info = detailById.get(String(s.id));
            if (!info) return s;
            const out = { ...s };
            if (!out.album && info.album) out.album = info.album;
            if (!out.albumId && info.albumId) out.albumId = info.albumId;
            if ((!out.artists || !out.artists.length) && info.artists.length) out.artists = info.artists;
            if (out.pop == null && info.pop != null) out.pop = info.pop;
            return out;
        });
    }

    async search(keyword, options = {}) {
        const adapter = this.pick('search');
        const searchType = options.searchType ?? 1;
        return adapter.search(keyword, { ...options, searchType });
    }

    async searchSuggest(keyword, options = {}) {
        const empty = { keywords: [], songs: [], artists: [], albums: [] };
        try {
            const adapter = this.pick('suggest');
            if (adapter && typeof adapter.searchSuggest === 'function') {
                return await adapter.searchSuggest(keyword, options);
            }
        } catch {}
        try {
            const netease = this.adapters && this.adapters.netease;
            if (netease && typeof netease.searchSuggest === 'function') {
                return await netease.searchSuggest(keyword, options);
            }
        } catch {}
        return empty;
    }

    async song(id, options = {}) {
        const song = await this.pick('song').song(id, options);
        if (!song) return song;
        const enriched = await this.enrichSongsWithAlbum([song]);
        return enriched[0] || song;
    }

    async resolveAudio(song, quality) {
        if (!song?.id) throw new Error('歌曲缺少 ID');
        return this.pick('url').songUrl(song.id, quality);
    }

    async resolveLyric(song) {
        if (!song?.id) return '';
        const netease = this.adapters && this.adapters.netease;
        if (netease && typeof netease.lyricNew === 'function') {
            try {
                const result = await netease.lyricNew(song.id);
                if (result && (result.yrc || result.lrc)) return result;
            } catch {}
        }
        const adapter = this.pick('lyric');
        const text = await adapter.lyric(song.id);
        return text || '';
    }

    async resolveCover(song) {
        return song?.pic || '';
    }

    async playlist(id) {
        const songs = await this.pick('playlist').playlist(id);
        return await this.enrichSongsWithAlbum(songs);
    }

    async album(id) {
        const songs = await this.pick('album').album(id);
        return await this.enrichSongsWithAlbum(songs);
    }

    async albumInfo(id) {
        const adapter = this.pick('album');
        if (typeof adapter.albumInfo !== 'function') return null;
        return adapter.albumInfo(id);
    }

    async playlistInfo(id) {
        const adapter = this.pick('playlist');
        if (typeof adapter.playlistInfo === 'function') {
            try {
                const result = await adapter.playlistInfo(id);
                if (result) return result;
            } catch {}
        }
        const netease = this.adapters.netease;
        if (netease && typeof netease.playlistInfo === 'function') {
            try {
                const result = await netease.playlistInfo(id);
                if (result) return result;
            } catch {}
        }
        return null;
    }

    async toplists() {
        const adapter = this.pick('playlist');
        if (typeof adapter.toplists !== 'function') return [];
        return await adapter.toplists();
    }

    async playlistPreview(id, limit = 5) {
        const netease = this.adapters && this.adapters.netease;
        if (netease && typeof netease.playlistPreview === 'function') {
            try {
                const result = await netease.playlistPreview(id, limit);
                if (result) return result;
            } catch {}
        }
        return { tracks: [], total: 0 };
    }

    async artistDetail(id) {
        const adapter = this.pick('artist');
        if (typeof adapter.artistDetail !== 'function') throw new Error('当前后端不支持歌手详情');
        return adapter.artistDetail(id);
    }

    async artistSongs(id, options = {}) {
        const adapter = this.pick('artist');
        if (typeof adapter.artistSongs !== 'function') throw new Error('当前后端不支持歌手单曲');
        return adapter.artistSongs(id, options);
    }

    async artistAlbums(id, options = {}) {
        const adapter = this.pick('artist');
        if (typeof adapter.artistAlbums !== 'function') throw new Error('当前后端不支持歌手专辑');
        return adapter.artistAlbums(id, options);
    }

    async artistMvs(id, options = {}) {
        const adapter = this.pick('artist');
        if (typeof adapter.artistMvs !== 'function') return { mvs: [], hasMore: false };
        return adapter.artistMvs(id, options);
    }

    async searchUser(keyword, options = {}) {
        return this.pick('user').searchUser(keyword, options);
    }

    async userDetail(uid) {
        return this.pick('user').userDetail(uid);
    }

    async userPlaylists(uid) {
        return this.pick('user').userPlaylists(uid);
    }

    async userFollows(uid, options = {}) {
        return this.pick('user').userFollows(uid, options);
    }

    async playlistTrackAll(id, options = {}) {
        return this.pick('user').playlistTrackAll(id, options);
    }

    async mvDetail(mvid) {
        const adapter = this.pick('mv');
        if (typeof adapter.mvDetail !== 'function') {
            throw new Error('当前后端不支持 MV 详情');
        }
        return adapter.mvDetail(mvid);
    }

    async mvUrl(id, r) {
        const adapter = this.pick('mv');
        if (typeof adapter.mvUrl !== 'function') {
            throw new Error('当前后端不支持 MV 地址');
        }
        return adapter.mvUrl(id, r);
    }

    async simiSong(id, limit = 30) {
        if (!id) return [];
        const adapter = this.pick('simi');
        if (!adapter || typeof adapter.simiSong !== 'function') return [];
        return adapter.simiSong(id, limit);
    }

    async fetchAllPlaylistTracks(id, totalCount) {
        const adapter = this.pick('user');
        const pageSize = 500;
        const total = totalCount || 0;
        if (total <= 0) {
            const result = await adapter.playlistTrackAll(id, { limit: pageSize, offset: 0 });
            return result.songs;
        }
        const pages = Math.ceil(total / pageSize);
        const tasks = [];
        for (let i = 0; i < pages; i++) {
            tasks.push(adapter.playlistTrackAll(id, {
                limit: pageSize,
                offset: i * pageSize,
            }));
        }
        const results = await Promise.all(tasks);
        const all = [];
        for (const r of results) {
            if (r && r.songs) all.push(...r.songs);
        }
        return all;
    }

    getQualityLevels() {
        return this.config.quality.levels;
    }
}