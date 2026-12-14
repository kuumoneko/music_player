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
  /** Served-track IDs in the current shuffle cycle. */
  private consumedIds = new Set<string>();
  private lastServedId = "";

  private resetConsumed() {
    this.consumedIds.clear();
    this.lastServedId = "";
  }
  private markConsumed(id: string) {
    this.consumedIds.add(id);
  }
  private isConsumed(id: string): boolean {
    return this.consumedIds.has(id);
  }
  /** Returns true when every track in the current cache has been served. */
  private areAllConsumed(): boolean {
    if (!this.contextCache) return true;
    const total = this.contextCache.orderedTracks.length;
    return this.consumedIds.size >= total - 1; // -1 accounts for current track not yet consumed
  }
  private entryForTrack(t: Track): string {
    return (t.source ?? MusicSource.Youtube) + ":" + MusicType.Track + ":" + t.id;
  }
  /** Public API to check if all tracks in the current cycle have been served. */
  public areAllServed(): boolean {
    return this.areAllConsumed();
  }
  /** Mark a track as served from the context queue. */
  public markServed(id: string): void {
    this.markConsumed(id);
  }
  /** Reset consumed-IDs and reshuffle for a repeat-all rollover. */
  public async resetAndReshuffle(nextfrom: string, currentId: string, opts?: { excludeLastId?: string }): Promise<string[]> {
    this.resetConsumed();
    return await this.rebuildContext(nextfrom, currentId, { ...opts, excludeLastId: opts?.excludeLastId || currentId });
  }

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

  consumeManual(id: string): boolean {
    if (this.manualQueue.length === 0) return false;
    if (!this.manualQueue[0].endsWith(`:${id}`)) return false;
    this.manualQueue = this.manualQueue.slice(1);
    this.persistManualQueue();
    return true;
  }

  pushPrevious(entry: string) {
    this.manualQueue = [entry, ...this.manualQueue];
    this.persistManualQueue();
  }

  entryForId(id: string): string | null {
    if (id.includes(":")) return id;
    const row = getTracks([resolveId(id)])[0];
    if (!row) return null;
    return (row.source as string) + ":" + MusicType.Track + ":" + row.id;
  }

  getContextQueue(): string[] {
    return this.contextQueue;
  }

  getUpcoming(limit: number = 100): string[] {
    return this.contextQueue.slice(0, limit);
  }

  async ensureContext(nextfrom: string, force: boolean = false): Promise<PlaybackContextCache | null> {
    const now = Date.now();
    if (!force && this.contextCache && this.contextCache.nextfrom === nextfrom &&
        now - this.contextCache.fetchedAt < CONTEXT_CACHE_TTL_MS) {
      return this.contextCache;
    }
    const parts = nextfrom.split(":");
    const source = parts[0];
    const type = parts[1];
    const id = parts[2];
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
      this.resetConsumed();
    }
  }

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
    const entries = page.map((t) => this.entryForTrack(t)).filter((e) => !this.contextQueue.includes(e));
    if (shuffleIt) shuffleArray(entries);
    return entries;
  }

  async refillContext(emitToFrontend?: (message: string, payload: any) => void) {
    const cache = this.contextCache;
    if (!cache || this.manualQueue.length > 0) return;
    if (this.contextQueue.length > CONTEXT_REFILL_THRESHOLD) return;
    if (!cache.nextPageToken) return;
    // For shuffle mode: mark the refilled entries as consumed too.
    const isShuffleActive = getUserData("shuffle") === Shuffle.Enable;
    const added = this.hydratePage(isShuffleActive);
    if (added.length === 0) return;
    if (isShuffleActive && cache.orderedTracks.length > 0) {
      // Mark the refilled entries' IDs so they're tracked in the cycle.
      const newStart = cache.hydratedCount - CONTEXT_PAGE_SIZE;
      const freshEnd = Math.min(newStart + CONTEXT_PAGE_SIZE, cache.orderedTracks.length);
      for (let j = newStart; j < Math.min(freshEnd, cache.orderedTracks.length); j++) {
        const t = cache.orderedTracks[j];
        if (t && !this.isConsumed(t.id)) {
          this.markConsumed(t.id);
        }
      }
      // Also mark all remaining tracks from the current page that are now in contextQueue
      for (const e of added) {
        const parts2 = e.split(":");
        const id2 = parts2[2];
        if (id2 && !this.isConsumed(id2)) {
          this.markConsumed(id2);
        }
      }
    }
    this.contextQueue.push(...added);
    if (emitToFrontend) this.emitQueue(emitToFrontend);
  }

  /**
   * Rebuild ONLY `contextQueue` (never Tier 1) for the given context.
   * Shuffle.Enable  -> Fisher-Yates over orderedTracks excluding consumed-IDs.
   *                    Preserves existing ordering during playback; reshuffles
   *                    only on initial build or repeat-all rollover.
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
    const blocked = new Set([currentId, opts.excludeLastId].filter(Boolean));
    const remaining = cache.orderedTracks.filter((t) => !blocked.has(t.id));

    if (shuffled) {
      // Mid-cycle: just mark current and keep existing queue intact.
      if (this.consumedIds.size > 0 && !this.areAllConsumed()) {
        this.markConsumed(currentId);
        return this.contextQueue;
      }
      // Initial build or repeat-all rollover: reshuffle.
      const pool = [...remaining];
      const freshPool = pool.filter((t) => !this.isConsumed(t.id));
      if (freshPool.length > 0) {
        shuffleArray(freshPool);
        const count = Math.min(freshPool.length, CONTEXT_PAGE_SIZE);
        const result: string[] = [];
        let i = 0;
        while (i < count) {
          const t = freshPool[i];
          this.markConsumed(t.id);
          result.push(this.entryForTrack(t));
          i++;
        }
        this.contextQueue = result;
      } else {
        // All consumed — reset and reshuffle everything.
        this.resetConsumed();
        const fresh = [...remaining];
        shuffleArray(fresh);
        const count = Math.min(fresh.length, CONTEXT_PAGE_SIZE);
        const result: string[] = [];
        for (let j = 0; j < count; j++) {
          const t = fresh[j];
          this.markConsumed(t.id);
          result.push(this.entryForTrack(t));
        }
        this.contextQueue = result;
      }
    } else {
      // Non-shuffle: advance past currentId as before.
      const start = cache.indexById.get(currentId);
      const afterCurrent = start === undefined
        ? remaining
        : cache.orderedTracks.slice(start + 1).filter((t) => !blocked.has(t.id));
      for (const t of afterCurrent) {
        this.markConsumed(t.id);
      }
      const hydrated = Math.min(CONTEXT_PAGE_SIZE, afterCurrent.length);
      const hadToken = !!cache.nextPageToken;
      const newToken = afterCurrent.length > hydrated
        ? `hydrate:${String(hydrated)}`
        : null;
      if (hadToken || newToken) {
        cache.hydratedCount = Math.min(CONTEXT_PAGE_SIZE, cache.orderedTracks.length);
        cache.nextPageToken = newToken;
      }
      this.contextQueue = afterCurrent.slice(0, hydrated).map((t) => this.entryForTrack(t));
    }
    return this.contextQueue;
  }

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
      (t) => t.id !== currentId && t.id !== this.lastServedId,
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
      .map((t) => this.entryForTrack(t));
  }

  private buildPreload(): { url: string; title: string; thumbnail: string } | null {
    const entry = this.manualQueue[0] ?? this.contextQueue[0];
    if (!entry) return null;
    const parts = entry.split(":");
    const source = parts[0];
    const id = parts[2];
    const row = getTracks([resolveId(id)])[0];
    if (!row) return null;
    return {
      url: (source === MusicSource.Youtube ? YTB_TRACK_START : "") + row.id,
      title: row.name,
      thumbnail: row.thumbnail,
    };
  }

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
        return ((await this.player?.youtubeDataAPI?.fetchArtist(id)) || {}).tracks ?? [];
      }
      if (type === MusicType.Playlist) {
        return ((await this.player?.youtubeDataAPI?.fetchPlaylist(id)) || {}).tracks ?? [];
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeLogs([{ type: "error", message: `refillQueue: fetch ${type} ${id} failed: ${message}` }]);
    }
    return [];
  }

  /**
   * Called from the `queue` event on every track change.
   * - Shuffle.Disable : always rebuilds so the cursor advances past currentId.
   * - Shuffle.Enable  : skips rebuild while a valid context exists and we're
   *                     mid-cycle; only rebuilds on initial build or repeat-all
   *                     rollover (handled in the `ended` handler).
   */
  async refillQueue(
    data: { filename: string; playing: boolean }[],
    emitToFrontend: (message: string, payload: any) => void,
  ) {
    if (!data || data.length === 0) return;
    const current = data.find((item) => item.playing)?.filename
      ?? data[0]?.filename
      ?? "";
    const nextfrom = (getUserData("nextfrom") as string | null) ?? "";
    if (!current || !nextfrom) return;
    if (this.manualQueue.length > 0) {
      await this.syncPreload();
      this.emitQueue(emitToFrontend);
      return;
    }
    // Non-shuffle: rebuild to advance past currentId each time.
    const isShuffleActive = getUserData("shuffle") === Shuffle.Enable;
    if (!isShuffleActive) {
      const videoId = current.includes(YTB_TRACK_START)
        ? current.split(YTB_TRACK_START)[1]
        : null;
      const id = videoId ?? current.replace(/^[^:]+:/, "");
      await this.rebuildContext(nextfrom, id);
    } else {
      // Shuffle: only rebuild when there's no cache yet or it's exhausted.
      if (!this.contextCache || this.areAllConsumed()) {
        const videoId = current.includes(YTB_TRACK_START)
          ? current.split(YTB_TRACK_START)[1]
          : null;
        const id = videoId ?? current.replace(/^[^:]+:/, "");
        await this.rebuildContext(nextfrom, id);
      }
      // Otherwise keep existing contextQueue intact — drain naturally.
    }
    await this.syncPreload();
    this.emitQueue(emitToFrontend);
  }
}