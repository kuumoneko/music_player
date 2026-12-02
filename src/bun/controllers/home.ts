import { MusicSource, MusicType, HomeFeedSection, HomeFeedSectionKey, HomeFeedSectionStatus, HomeFeedSectionUpdate, HomeFeedSnapshot, Track, Artist, Playlist } from "../../shared/types.ts";
import Player from "../music/index.ts";
import { parseBrowseResponse } from "../music/youtube/InnerTube/browse-parser";
import { getLocalFileById, getPlaylist, getUserData, writeUserDatas } from "../db/index.ts";
import { resolveId, trackToFront } from "../lib/hash.ts";
import { isPinBroken } from "../music/youtube-data-api/index.ts";

interface Pin {
    source: MusicSource,
    type: MusicType,
    id: string
}

function parsePins(pin: string[]): Pin[] {
    return pin.map(item => {
        const [source, type, id] = item.split(":")
        return { source: source as MusicSource, type: type as MusicType, id }
    })
}

export interface HomeData {
    artists: (Artist | null)[],
    playlists: (Playlist | null)[],
    newTracks: Track[],
    tracks: Track[],
}

const HOME_FEED_PROGRESSIVE_VERSION = "2026-11-30";
const HOME_FEED_SECTION_ORDER: HomeFeedSectionKey[] = [
    "recently_played", "pinned_artists", "pinned_playlists",
    "pinned_tracks", "browse", "pinned_new_tracks",
];
const ALL_PROGRESSIVE_KEYS = HOME_FEED_SECTION_ORDER;

// 30s TTL cache for getHomeData (RESTORED — prevents duplicate YouTube API calls).
let homeDataCache: HomeData | null = null;
let homeDataCachePin: string | null = null;
let homeDataCacheAt: number = 0;
const HOME_DATA_CACHE_MS = 30_000;

// ── Per-section TTL cache (Stale-While-Revalidate) ──
// Reduces redundant network calls on tab switches within TTL window.

const SECTION_TTL: Record<HomeFeedSectionKey, number> = {
    recently_played: 30_000,
    pinned_artists: 60_000,
    pinned_playlists: 60_000,
    pinned_tracks: 60_000,
    browse: 300_000,
    pinned_new_tracks: 30_000,
};

interface SectionCacheEntry {
    sections: HomeFeedSection[];
    at: number;
}

const sectionCache = new Map<string, SectionCacheEntry>();

function sectionCacheKey(sectionKey: HomeFeedSectionKey, pin: string): string {
    return `${sectionKey}:${pin}`;
}

function getSectionCache(sectionKey: HomeFeedSectionKey, pin: string): HomeFeedSectionUpdate | null {
    const key = sectionCacheKey(sectionKey, pin);
    const entry = sectionCache.get(key);
    if (!entry) return null;
    const ttl = SECTION_TTL[sectionKey];
    const age = Date.now() - entry.at;
    if (age >= ttl * 2) return null; // expired — caller should fetch fresh
    if (age >= ttl) return null; // stale — caller should revalidate in background
    return {
        key: sectionKey,
        status: "ready",
        sections: entry.sections,
        at: entry.at,
        loadVersion: _currentLoadVersion,
    };
}

function setSectionCache(sectionKey: HomeFeedSectionKey, pin: string, sections: HomeFeedSection[]): void {
    const key = sectionCacheKey(sectionKey, pin);
    sectionCache.set(key, { sections, at: Date.now() });
}

function clearSectionCache(): void {
    sectionCache.clear();
}

interface ProgressiveFeedState {
    sections: Partial<Record<HomeFeedSectionKey, HomeFeedSection[]>>;
    status: Partial<Record<HomeFeedSectionKey, HomeFeedSectionStatus>>;
    errors: Partial<Record<HomeFeedSectionKey, string>>;
    jobs: Partial<Record<HomeFeedSectionKey, Promise<void>>>;
    /** Array of caller updates arrays; each caller pushes its own, job pushes to all. */
    sharedUpdates: HomeFeedSectionUpdate[][];
    at: number;
    /** Monotonic generation; incremented on notifyHomeChanged(). */
    generation: number;
}
const progressiveFeeds = new Map<string, ProgressiveFeedState>();
let emitSectionUpdate: ((u: HomeFeedSectionUpdate) => void) | null = null;
let _currentLoadVersion = 0;
let _homeFeedGeneration = 0;

export function setHomeLoadVersion(v: number) {
    _currentLoadVersion = v;
}

// Debounced persistence coalescing (Fix #1): batch concurrent finishers into one write.
let _persistDebounceMs = 250;
let _persistTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingPersist: { pin: string[] | null; state: ProgressiveFeedState } | null = null;
let _persistInFlight = false;
let _persistDirty = false;

function schedulePersist(pin: string[] | null, state: ProgressiveFeedState) {
    _pendingPersist = { pin, state };
    if (_persistInFlight || _persistTimer) return;
    // Start immediate write with a short debounce to coalesce concurrent finishers.
    _persistInFlight = true;
    _persistTimer = setTimeout(() => {
        _persistTimer = null;
        if (_pendingPersist) {
            try {
                persistProgressive(_pendingPersist.pin, _pendingPersist.state);
            } catch (err) {
                // Persist failure is non-fatal; log and continue so other sections
                // can still complete. The next section finisher will retry.
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`[home] persist failed: ${msg}`);
            }
            // Save the persisted state before clearing, in case _pendingPersist was
            // overwritten by a newer section that finished while we were writing.
            const persistedPending = _pendingPersist;
            _pendingPersist = null;
            _persistInFlight = false;
            // If another section finished while we were writing, re-queue immediately.
            if (_persistDirty) {
                _persistDirty = false;
                if (persistedPending) schedulePersist(persistedPending.pin, persistedPending.state);
            }
        }
    }, _persistDebounceMs);
}

let emitDataChanged: ((key: string) => void) | null = null;

export function setHomeEmitDataChanged(fn: (key: string) => void) {
    emitDataChanged = fn;
}

export function setHomeEmitSectionUpdate(fn: (u: HomeFeedSectionUpdate) => void) {
    emitSectionUpdate = fn;
}

export function notifyHomeChanged() {
    _homeFeedGeneration++;
    progressiveFeeds.clear();
    homeDataCache = null;
    homeDataCachePin = null;
    homeDataCacheAt = 0;
    clearSectionCache();
    writeUserDatas({ homeFeedProgressive: undefined });
    emitDataChanged?.("homeFeed");
}

export function clearHomeCaches() {
    _homeFeedGeneration++;
    progressiveFeeds.clear();
    homeDataCache = null;
    homeDataCachePin = null;
    homeDataCacheAt = 0;
    recentCache = null;
    clearSectionCache();
    writeUserDatas({ homeFeedProgressive: undefined });
}

function pinKey(pin: string[] | null) { return JSON.stringify(pin); }

function readPersistedProgressive(pin: string[] | null): ProgressiveFeedState | null {
    const saved = getUserData("homeFeedProgressive");
    if (!saved || saved.version !== HOME_FEED_PROGRESSIVE_VERSION) return null;
    if (saved.pinKey !== pinKey(pin)) return null;
    const status: Partial<Record<HomeFeedSectionKey, HomeFeedSectionStatus>> = {};
    for (const key of ALL_PROGRESSIVE_KEYS) status[key] = key in saved.sections ? "ready" : "pending";
    for (const key of saved.failed) status[key] = "error";
    return { sections: saved.sections, status, errors: {}, jobs: {}, sharedUpdates: [], at: saved.at, generation: _homeFeedGeneration };
}

function persistProgressive(pin: string[] | null, state: ProgressiveFeedState) {
    const failed = (Object.keys(state.status) as HomeFeedSectionKey[])
        .filter(k => state.status[k] === "error");
    writeUserDatas({
        homeFeedProgressive: {
            version: HOME_FEED_PROGRESSIVE_VERSION,
            pinKey: pinKey(pin),
            at: state.at,
            sections: state.sections,
            failed,
        },
    });
}

export async function getHomeArtists(player: Player, pin: string[]): Promise<Artist[]> {
    const newPins = parsePins(pin);
    const artistPins = newPins.filter((item: Pin) => item.type === MusicType.Artist && !isPinBroken(`${item.source}:${item.type}:${item.id}`));
    const results = await Promise.all(artistPins.map(item => player.youtubeDataAPI.fetchArtist(item.id, true).catch(() => null)));
    return results.filter((a): a is Artist => a !== null);
}

export async function getHomePlaylists(player: Player, pin: string[]): Promise<Playlist[]> {
    const newPins = parsePins(pin);
    const playlistPins = newPins.filter((item: Pin) => item.type === MusicType.Playlist);
    const results = await Promise.all(playlistPins.map(item => {
        if (item.source === MusicSource.Local) return getPlaylist(item.id, true);
        return player.youtubeDataAPI.fetchPlaylist(item.id, true).catch(() => null);
    }));
    // Also include YouTube playlists from the stored youtubePlaylists field
    const ytPlaylists = getUserData("youtubePlaylists") ?? [];
    const pinnedYtIds = new Set(playlistPins.filter((item: Pin) => item.source === MusicSource.Youtube).map((item: Pin) => item.id));
    // Add YouTube playlists that aren't already in the pin
    for (const pl of ytPlaylists) {
        if (!pinnedYtIds.has(pl.id)) {
            results.push(pl);
        }
    }
    return results.filter((p): p is Playlist => p !== null);
}

export async function getHomeTracks(player: Player, pin: string[]): Promise<Track[]> {
    const newPins = parsePins(pin);
    const trackPins = newPins.filter((item: Pin) => item.type === MusicType.Track);
    const results = await player.youtubeDataAPI.fetchTrack(trackPins.map(item => item.id)).catch(() => []);
    return results.filter((t): t is Track => t !== null);
}

export async function getHomeNewTracks(player: Player, pin: string[]): Promise<Track[]> {
    const newPins = parsePins(pin);
    const artistPins = newPins.filter((item: Pin) => item.type === MusicType.Artist && !isPinBroken(`${item.source}:${item.type}:${item.id}`));
    const results = await player.youtubeDataAPI.getNewTracks(artistPins.map((item: Pin) => item.id).filter(Boolean)).catch(() => []);
    results.sort((a, b) => new Date(b.releasedDate).getTime() - new Date(a.releasedDate).getTime());
    return results;
}

type PinnedSections = Partial<Record<HomeFeedSectionKey, HomeFeedSection[]>>;

async function loadPinnedSections(player: Player, pin: string[] | null): Promise<PinnedSections> {
    if (pin === null) return {};
    const out: PinnedSections = {};
    const [artists, playlists, tracks, newTracks] = await Promise.all([
        getHomeArtists(player, pin).catch(() => [] as Artist[]),
        getHomePlaylists(player, pin).catch(() => [] as Playlist[]),
        getHomeTracks(player, pin).catch(() => [] as Track[]),
        getHomeNewTracks(player, pin).catch(() => [] as Track[]),
    ]);
    if (artists.length) out.pinned_artists = [{ title: "Your Artists", type: "pinned_artists", items: artists, itemType: "artist" }];
    if (playlists.length) out.pinned_playlists = [{ title: "Your Playlists", type: "pinned_playlists", items: playlists, itemType: "playlist" }];
    if (tracks.length) out.pinned_tracks = [{ title: "Your Tracks", type: "pinned_tracks", items: tracks, itemType: "track" }];
    if (newTracks.length) out.pinned_new_tracks = [{ title: "New From Your Artists", type: "pinned_new_tracks", items: newTracks, itemType: "track" }];
    return out;
}

export async function getHomeData(player: Player, pin: string[]): Promise<HomeData> {
    const cacheKey = JSON.stringify(pin);
    const now = Date.now();
    if (homeDataCachePin === cacheKey && now - homeDataCacheAt < HOME_DATA_CACHE_MS) {
        return homeDataCache!;
    }
    const [artists, playlists, tracks, newTracks] = await Promise.all([
        getHomeArtists(player, pin).catch(() => [] as Artist[]),
        getHomePlaylists(player, pin).catch(() => [] as Playlist[]),
        getHomeTracks(player, pin).catch(() => [] as Track[]),
        getHomeNewTracks(player, pin).catch(() => [] as Track[]),
    ]);
    const result: HomeData = { artists, playlists, tracks, newTracks };
    homeDataCache = result;
    homeDataCachePin = cacheKey;
    homeDataCacheAt = now;
    return result;
}

export async function getHomeFeed(player: Player, pin: string[] | null): Promise<{ sections: HomeFeedSection[] }> {
    if (pin === null) return { sections: [] };
    const [pinned, browse] = await Promise.all([
        loadPinnedSections(player, pin),
        loadBrowseSections(player),
    ]);
    const ordered: HomeFeedSection[] = [];
    for (const k of HOME_FEED_SECTION_ORDER) {
        if (k === "recently_played") continue;
        const secs = k === "browse" ? browse : pinned[k];
        if (secs && secs.length) ordered.push(...secs);
    }
    const recent = await getRecentlyPlayedSection(player);
    if (recent) ordered.unshift(recent);
    return { sections: ordered };
}

export function getHomeFeedSnapshot(pin: string[] | null): HomeFeedSnapshot {
    const key = pinKey(pin);
    const state = progressiveFeeds.get(key);
    if (!state) {
        // Return cached persisted data or empty snapshot.
        const saved = getUserData("homeFeedProgressive");
        if (saved && saved.version === HOME_FEED_PROGRESSIVE_VERSION && saved.pinKey === key) {
            return {
                version: HOME_FEED_PROGRESSIVE_VERSION,
                sections: saved.sections,
                pending: ALL_PROGRESSIVE_KEYS.filter(k => !(k in saved.sections) || !saved.sections[k]?.length),
                failed: saved.failed ?? [],
            };
        }
        return { version: HOME_FEED_PROGRESSIVE_VERSION, sections: {}, pending: [...ALL_PROGRESSIVE_KEYS], failed: [] };
    }
    const sections: Partial<Record<HomeFeedSectionKey, HomeFeedSection[]>> = {};
    for (const k of ALL_PROGRESSIVE_KEYS) {
        if (state.sections[k]?.length) sections[k] = state.sections[k];
    }
    const pending: HomeFeedSectionKey[] = [];
    const failed: HomeFeedSectionKey[] = [];
    for (const k of ALL_PROGRESSIVE_KEYS) {
        if (state.status[k] === "error") failed.push(k);
        else if (state.status[k] === "pending") pending.push(k);
    }
    return { version: HOME_FEED_PROGRESSIVE_VERSION, sections, pending, failed };
}

export async function getHomeFeedSections(keys: HomeFeedSectionKey[], player: Player, pin: string[] | null): Promise<{ updates: HomeFeedSectionUpdate[] }> {
    // Early return for unauthenticated users — prevents sharing progressiveFeeds state.
    if (!pin) {
        const emptyUpdates: HomeFeedSectionUpdate[] = keys.map(k => ({
            key: k, status: "ready", sections: [], at: Date.now(), loadVersion: _currentLoadVersion,
        }));
        return { updates: emptyUpdates };
    }

    const pinStr = pinKey(pin);
    let state = progressiveFeeds.get(pinStr);
    if (!state) {
        const persisted = readPersistedProgressive(pin);
        state = persisted ?? { sections: {}, status: {}, errors: {}, jobs: {}, sharedUpdates: [], at: Date.now(), generation: _homeFeedGeneration };
        // Ensure sharedUpdates is always an array (persisted state may lack it).
        if (!Array.isArray(state.sharedUpdates)) state.sharedUpdates = [];
        for (const k of ALL_PROGRESSIVE_KEYS) {
            if (!(k in state.status)) state.status[k] = "pending";
        }
        progressiveFeeds.set(pinStr, state);
    }

    const updates: HomeFeedSectionUpdate[] = [];
    const loadJobs: Partial<Record<HomeFeedSectionKey, Promise<void>>> = {};

    for (const k of keys) {
        // ── Section TTL cache check ──
        const cached = getSectionCache(k, pinStr);
        if (cached) {
            // Fresh cache — return immediately, no network job needed.
            updates.push(cached);
            continue;
        }

        // Stale cache (ttl <= age < ttl*2): return stale data + revalidate in background.
        const staleEntry = sectionCache.get(sectionCacheKey(k, pinStr));
        if (staleEntry) {
            updates.push({
                key: k, status: "ready", sections: staleEntry.sections, at: staleEntry.at, loadVersion: _currentLoadVersion,
            });
            // Fall through to start revalidation job below.
        } else if (k === "recently_played") {
            // recently_played is not progressive; load directly.
            loadJobs[k] = (async () => {
                try {
                    const section = await getRecentlyPlayedSection(player);
                    // Guard: skip if notifyHomeChanged() invalidated this generation.
                    if (state.generation !== _homeFeedGeneration) return;
                    const secs = section ? [section] : [];
                    const upd: HomeFeedSectionUpdate = { key: k, status: "ready", sections: secs, at: Date.now(), loadVersion: _currentLoadVersion };
                    updates.push(upd);
                    setSectionCache(k, pinStr, secs);
                    emitSectionUpdate?.(upd);
                } catch (err) {
                    // Guard: skip if notifyHomeChanged() invalidated this generation.
                    if (state.generation !== _homeFeedGeneration) return;
                    const upd: HomeFeedSectionUpdate = { key: k, status: "error", sections: [], error: err instanceof Error ? err.message : String(err), at: Date.now(), loadVersion: _currentLoadVersion };
                    updates.push(upd);
                    emitSectionUpdate?.(upd);
                }
            })();
            state.jobs[k] = loadJobs[k];
            continue;
        }
        if (state.jobs[k]) {
            // Already in-flight; register our updates array so the job pushes to us.
            state.sharedUpdates.push(updates);
            loadJobs[k] = state.jobs[k];
        } else {
            // First caller for this key — initialize sharedUpdates and start the job.
            state.sharedUpdates = [updates];
            loadJobs[k] = (async () => {
                // Defer heavy network keys so fast local sections flush first.
                if (k === "browse" || k === "pinned_new_tracks") {
                    await new Promise<void>(resolve => setTimeout(resolve, 100));
                }
                try {
                    let secs: HomeFeedSection[] = [];
                    if (k === "browse") {
                        secs = await loadBrowseSections(player);
                    } else if (k === "pinned_artists" || k === "pinned_playlists" || k === "pinned_tracks" || k === "pinned_new_tracks") {
                        const pinned = await loadPinnedSections(player, pin);
                        secs = pinned[k] ?? [];
                    }
                    // Guard: skip if notifyHomeChanged() invalidated this generation.
                    if (state.generation !== _homeFeedGeneration) return;
                    state.sections[k] = secs;
                    setSectionCache(k, pinStr, secs);
                    state.status[k] = "ready";
                    delete state.errors[k];
                    state.at = Date.now();
                    if (_persistInFlight) { _pendingPersist = { pin, state }; _persistDirty = true; } else schedulePersist(pin, state);
                    const upd: HomeFeedSectionUpdate = { key: k, status: "ready", sections: secs, at: state.at, loadVersion: _currentLoadVersion };
                    // Push to all caller arrays.
                    for (const arr of state.sharedUpdates) arr.push(upd);
                    emitSectionUpdate?.(upd);
                } catch (err) {
                    // Guard: skip if notifyHomeChanged() invalidated this generation.
                    if (state.generation !== _homeFeedGeneration) return;
                    state.status[k] = "error";
                    state.errors[k] = err instanceof Error ? err.message : String(err);
                    state.at = Date.now();
                    if (_persistInFlight) { _pendingPersist = { pin, state }; _persistDirty = true; } else schedulePersist(pin, state);
                    const upd: HomeFeedSectionUpdate = { key: k, status: "error", sections: [], error: state.errors[k], at: state.at, loadVersion: _currentLoadVersion };
                    for (const arr of state.sharedUpdates) arr.push(upd);
                    emitSectionUpdate?.(upd);
                } finally {
                    delete state.jobs[k];
                    state.sharedUpdates = [];
                }
            })();
            state.jobs[k] = loadJobs[k];
        }
    }

    await Promise.allSettled(Object.values(loadJobs));
    return { updates };
}

function parseBrowseItem(item: { id: string; title: string; type: "video" | "playlist" | "channel"; artist?: string; channelId?: string; duration?: number; thumbnail: string }): Track | Artist | Playlist | null {
    if (item.type === "video") {
        return {
            source: MusicSource.Youtube,
            id: item.id,
            name: item.title,
            artist: item.artist ? [{ name: item.artist, id: item.channelId ?? "" }] : [],
            thumbnail: item.thumbnail,
            duration: (item.duration ?? 0) * 1000,
            releasedDate: "",
        } as Track;
    }
    if (item.type === "playlist") {
        return {
            source: MusicSource.Youtube,
            id: item.id,
            name: item.title,
            thumbnail: item.thumbnail,
            duration: 0,
        } as Playlist;
    }
    if (item.type === "channel") {
        return {
            source: MusicSource.Youtube,
            id: item.id,
            name: item.title,
            thumbnail: item.thumbnail,
            tracks: [],
            playlistId: "",
        } as Artist;
    }
    return null;
}

async function loadBrowseSections(player: Player): Promise<HomeFeedSection[]> {
    const sections: HomeFeedSection[] = [];
    const browseData = await player.youtube?.browse("FEwhat_to_watch");
    if (!browseData) return sections;
    const parsed = parseBrowseResponse(browseData);
    for (const section of parsed) {
        const tracks: Track[] = [];
        const playlists: Playlist[] = [];
        const artists: Artist[] = [];
        for (const item of section.items) {
            const item2 = parseBrowseItem(item);
            if (!item2) continue;
            if ("artist" in item2) tracks.push(item2 as Track);
            else if ("playlistId" in item2) artists.push(item2 as Artist);
            else playlists.push(item2 as Playlist);
        }
        if (!(tracks.length || playlists.length || artists.length)) continue;
        const dominantType = tracks.length > 0 ? "track" : playlists.length > 0 ? "playlist" : "artist";
        const existing = sections.find(s => s.title === section.title && s.itemType === dominantType);
        if (existing) existing.items.push(...tracks, ...playlists, ...artists);
        else sections.push({ title: section.title, type: "mixed", items: [...tracks, ...playlists, ...artists], itemType: dominantType });
    }
    return sections;
}

const RECENT_LIMIT = 24;
const RECENT_TTL = 60_000;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
export let recentCache: { key: string; at: number; section: HomeFeedSection | null } | null = null;

export async function getRecentlyPlayedSection(player: Player): Promise<HomeFeedSection | null> {
    const ids: string[] = (getUserData("playedTrack") ?? []) as string[];
    // History is stored most recent last.
    const latestFirst = [...ids].reverse().slice(0, RECENT_LIMIT);
    if (latestFirst.length === 0) return null;

    const key = latestFirst.join(",");
    if (recentCache && recentCache.key === key && Date.now() - recentCache.at < RECENT_TTL) {
        return recentCache.section;
    }

    const youtubeIds = latestFirst.filter((id) => YOUTUBE_ID.test(id));
    const tracks = await player.youtubeDataAPI.fetchTrack(youtubeIds).catch(() => [] as Track[]);
    const byId = new Map<string, Track>();
    for (const track of tracks) {
        if (track?.id) byId.set(track.id, track);
    }
    for (const id of latestFirst) {
        if (YOUTUBE_ID.test(id)) continue;
        const local = getLocalFileById(resolveId(id));
        if (local) byId.set(id, trackToFront(local));
    }
    const ordered = latestFirst.map((id) => byId.get(id)).filter((t): t is Track => t !== undefined);
    const items = ordered.length > 0 ? ordered : tracks;
    const section: HomeFeedSection | null = items.length > 0
        ? { title: "Recently Played", type: "recently_played", items, itemType: "track" }
        : null;

    recentCache = { key, at: Date.now(), section };
    return section;
}
