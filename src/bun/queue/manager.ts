import Player from "../music/index.ts";
import { MusicSource, MusicType, Shuffle, Track } from "../../shared/types.ts";
import { YTB_TRACK_START } from "../../shared/constants.ts";
import {
  getTracks,
  getUserData,
  writeLogs,
  writeUserData,
} from "../db/index.ts";
import { resolveId } from "../lib/hash.ts";

const MAX_CONTEXT_TRACKS = 500;
const CONTEXT_PAGE_SIZE = 50;
const CONTEXT_REFILL_THRESHOLD = 3;
const CONTEXT_CACHE_TTL_MS = 10 * 60_000;

interface PlaybackContextCache {
  nextfrom: string;
  orderedTracks: Track[];
  indexById: Map<string, number>;
  hydratedCount: number;
  nextPageToken: string | null;
  fetchedAt: number;
  lastServedId: string;
}

function shuffleArray<T>(arr: T[]) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

export class QueueManager {
  private player: Player;

  constructor(player: Player) {
    this.player = player;
  }

  private manualQueue: string[] = [];
  private contextCache: PlaybackContextCache | null = null;
  private contextQueue: string[] = [];

  /** Hydrate once from sqlite: `manualQueue` wins, legacy `playQueue` is the fallback. */
  loadManualQueue() {
    const stored = (getUserData("manualQueue") ?? getUserData("playQueue") ?? []) as string[];
    this.manualQueue = stored.filter((e) => typeof e === "string" && e.split(":").length === 3);
    this.persistManualQueue();
  }

  getManualQueue(): string[] {
    return this.manualQueue;
  }

  private persistManualQueue() {
    writeUserData("manualQueue", this.manualQueue);
    writeUserData("playQueue", this.manualQueue);
  }

  /**
   * Replace Tier 1 and persist. Used by play() resets and by the `playing`
   * auto-consume path; never call this from shuffle/repeat code.
   */
  setManualQueue(entries: string[]) {
    this.manualQueue = [...new Set(entries)];
    this.persistManualQueue();
  }

  addToQueue(entry: string) {
    if (this.manualQueue.includes(entry)) return;
    this.manualQueue.push(entry);
    this.persistManualQueue();
  }

  playNext(entry: string) {
    this.manualQueue = [entry, ...this.manualQueue.filter((e) => e !== entry)];
    this.persistManualQueue();
  }

  removeFromQueue(entry: string) {
    const next = this.manualQueue.filter((e) => e !== entry);
    if (next.length !== this.manualQueue.length) this.setManualQueue(next);
  }

  /** True when the entry describing `id` is at the head of Tier 1. */
  consumeManual(id: string): boolean {
    if (this.manualQueue.length === 0) return false;
    if (!this.manualQueue[0].endsWith(`:${id}`)) return false;
    this.manualQueue = this.manualQueue.slice(1);
    this.persistManualQueue();
    return true;
  }

  /** Previous-button return stack: current track goes to the front of Tier 1. */
  pushPrevious(entry: string) {
    this.manualQueue = [entry, ...this.manualQueue];
    this.persistManualQueue();
  }

  /** `source:type:id` for a stored track id; null when the row is gone. */
  entryForId(id: string): string | null {
    if (id.includes(":")) return id;
    const row = getTracks([resolveId(id)])[0];
    if (!row) return null;
    return `${row.source}:${MusicType.Track}:${row.id}`;
  }

  getContextQueue(): string[] {
    return this.contextQueue;
  }

  /** Bounded snapshot for the `upcoming` half of `queueChanged`. */
  getUpcoming(limit = 100): string[] {
    return this.contextQueue.slice(0, limit);
  }

  /**
   * Fetch (or refresh) the context for `nextfrom`. Ordering:
   * playlist -> position ASC (API order), fallback addedAt ASC (oldest first);
   * artist/uploads -> releasedDate DESC (newest first, already sorted upstream).
   * Capped at MAX_CONTEXT_TRACKS; extra pages are hydrated lazily by 3.4.
   */
  async ensureContext(nextfrom: string, force = false): Promise<PlaybackContextCache | null> {
    const now = Date.now();
    if (!force && this.contextCache && this.contextCache.nextfrom === nextfrom &&
        now - this.contextCache.fetchedAt < CONTEXT_CACHE_TTL_MS) {
      return this.contextCache;
    }
    const [source, type, id] = nextfrom.split(":");
    if (!source || !type || !id || type === MusicType.Track) {
      this.contextCache = null;
      return null;
    }
    const tracks = await this.fetchContextTracks(source, type, id);
    if (tracks.length === 0) {
      this.contextCache = null;
      return null;
    }
    let ordered = [...tracks];
    if (type === MusicType.Artist) {
      ordered.sort((a, b) => (b.releasedDate ?? "").localeCompare(a.releasedDate ?? ""));
    }
    ordered = ordered.slice(0, MAX_CONTEXT_TRACKS);
    const indexById = new Map<string, number>();
    ordered.forEach((t, i) => { if (!indexById.has(t.id)) indexById.set(t.id, i); });
    this.contextCache = {
      nextfrom,
      orderedTracks: ordered,
      indexById,
      hydratedCount: Math.min(CONTEXT_PAGE_SIZE, ordered.length),
      nextPageToken: ordered.length > CONTEXT_PAGE_SIZE ? `hydrate:${CONTEXT_PAGE_SIZE}` : null,
      fetchedAt: now,
      lastServedId: "",
    };
    return this.contextCache;
  }

  invalidateContextCache(nextfrom?: string) {
    if (!nextfrom || this.contextCache?.nextfrom === nextfrom) {
      this.contextCache = null;
      this.contextQueue = [];
    }
  }

  /** Append the next page of `orderedTracks`; shuffles the page when shuffle is on. */
  private hydratePage(shuffleIt: boolean): string[] {
    const cache = this.contextCache;
    if (!cache) return [];
    const end = Math.min(cache.hydratedCount + CONTEXT_PAGE_SIZE, cache.orderedTracks.length);
    if (cache.hydratedCount >= end) {
      cache.nextPageToken = null;
      return [];
    }
    const page = cache.orderedTracks.slice(cache.hydratedCount, end);
    cache.hydratedCount = end;
    cache.nextPageToken = end < cache.orderedTracks.length ? `hydrate:${end}` : null;
    const entries = page
      .map((t) => `${t.source ?? MusicSource.Youtube}:${MusicType.Track}:${t.id}`)
      .filter((e) => !this.contextQueue.includes(e));
    if (shuffleIt) shuffleArray(entries);
    return entries;
  }

  /** Refill Tier 2 when it runs thin; cheap no-op while the window is healthy. */
  async refillContext(emitToFrontend?: (message: string, payload: any) => void) {
    const cache = this.contextCache;
    if (!cache || this.manualQueue.length > 0) return;
    if (this.contextQueue.length > CONTEXT_REFILL_THRESHOLD) return;
    if (!cache.nextPageToken) return;
    const added = this.hydratePage(getUserData("shuffle") === Shuffle.Enable);
    if (added.length === 0) return;
    this.contextQueue.push(...added);
    if (emitToFrontend) this.emitQueue(emitToFrontend);
  }

  /**
   * Rebuild ONLY `contextQueue` (never Tier 1) for the given context.
   * Shuffle.Enable  -> Fisher-Yates over orderedTracks excluding `currentId`.
   * Shuffle.Disable -> orderedTracks after `currentId`, in natural order.
   * `excludeLastId` guarantees a repeat cycle does not restart on the same track.
   */
  async rebuildContext(
    nextfrom: string,
    currentId: string,
    opts: { excludeLastId?: string } = {},
  ): Promise<string[]> {
    const cache = await this.ensureContext(nextfrom);
    if (!cache) {
      this.contextQueue = [];
      return this.contextQueue;
    }
    const shuffled = getUserData("shuffle") === Shuffle.Enable;
    const blocked = new Set([currentId, opts.excludeLastId ?? ""].filter(Boolean));
    let ordered = cache.orderedTracks.filter((t) => !blocked.has(t.id));
    if (shuffled) {
      shuffleArray(ordered);
    } else {
      const start = cache.indexById.get(currentId);
      ordered = start === undefined
        ? ordered
        : cache.orderedTracks.slice(start + 1).filter((t) => !blocked.has(t.id));
    }
    cache.hydratedCount = Math.min(CONTEXT_PAGE_SIZE, cache.orderedTracks.length);
    cache.nextPageToken = ordered.length > cache.hydratedCount ? `hydrate:${cache.hydratedCount}` : null;
    this.contextQueue = ordered
      .slice(0, cache.hydratedCount)
      .map((t) => `${t.source ?? MusicSource.Youtube}:${MusicType.Track}:${t.id}`);
    return this.contextQueue;
  }

  /** Shuffle toggle path: RAM only, no network, no Tier 1 mutation. */
  async toggleShuffle(enabled: boolean, currentId: string) {
    if (this.manualQueue.length > 0) return;
    const nextfrom = (getUserData("nextfrom") ?? "") as string;
    if (!nextfrom) return;
    if (!this.contextCache) {
      await this.rebuildContext(nextfrom, currentId);
      return;
    }
    const shuffled = enabled;
    const rest = this.contextCache.orderedTracks.filter(
      (t) => t.id !== currentId && t.id !== this.contextCache?.lastServedId,
    );
    if (shuffled) {
      shuffleArray(rest);
    } else {
      const start = this.contextCache.indexById.get(currentId);
      rest.sort((a, b) =>
        (this.contextCache?.indexById.get(a.id) ?? (start ?? 0)) -
        (this.contextCache?.indexById.get(b.id) ?? (start ?? 0)));
    }
    this.contextQueue = rest
      .slice(0, Math.max(this.contextCache.hydratedCount, CONTEXT_PAGE_SIZE))
      .map((t) => `${t.source ?? MusicSource.Youtube}:${MusicType.Track}:${t.id}`);
  }

  private buildPreload(): { url: string; title: string; thumbnail: string } | null {
    const entry = this.manualQueue[0] ?? this.contextQueue[0];
    if (!entry) return null;
    const [source, , id] = entry.split(":");
    const row = getTracks([resolveId(id)])[0];
    if (!row) return null;
    return {
      url: (source === MusicSource.Youtube ? YTB_TRACK_START : "") + row.id,
      title: row.name,
      thumbnail: row.thumbnail,
    };
  }

  /** Keep mpv at [current, optional preload]. Safe to call on every event. */
  async syncPreload() {
    await this.player.player?.setPreloadNext(this.buildPreload());
  }

  emitQueue(emitToFrontend: (message: string, payload: any) => void) {
    emitToFrontend("queueChanged", {
      manualQueue: this.manualQueue,
      upcoming: this.getUpcoming(),
      playQueue: this.manualQueue,
      batchQueue: getUserData("batchQueue"),
      nextfrom: getUserData("nextfrom"),
      playedTrack: getUserData("playedTrack"),
    });
  }

  private async fetchContextTracks(source: string, type: string, id: string): Promise<Track[]> {
    try {
      if (source !== MusicSource.Youtube) return [];
      if (type === MusicType.Artist) {
        return (await this.player?.youtubeDataAPI?.fetchArtist(id))?.tracks ?? [];
      }
      if (type === MusicType.Playlist) {
        return (await this.player?.youtubeDataAPI?.fetchPlaylist(id))?.tracks ?? [];
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeLogs([{ type: "error", message: `refillQueue: fetch ${type} ${id} failed: ${message}` }]);
    }
    return [];
  }

  async refillQueue(
    data: { filename: string; playing: boolean }[],
    emitToFrontend: (message: string, payload: any) => void,
  ) {
    if (!data || data.length === 0) return;
    const current = data.find((item) => item.playing)?.filename ?? data[0]?.filename ?? "";
    const nextfrom = (getUserData("nextfrom") ?? "") as string;
    if (!current || !nextfrom) return;
    if (this.manualQueue.length === 0) {
      await this.rebuildContext(nextfrom, current.split(YTB_TRACK_START)[1] ?? current);
    }
    await this.syncPreload();
    this.emitQueue(emitToFrontend);
  }
}
