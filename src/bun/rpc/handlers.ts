import { resolve } from "node:path";
import { stat } from "node:fs/promises";
import type DiscordRPC from "../discord/index.ts";
import type Player from "../music/index.ts";
import DownloadController from "../controllers/download.ts";
import { getHomeFeed, getHomeFeedSnapshot, getHomeFeedSections, clearHomeCaches, getHomeArtists, getHomePlaylists, getHomeTracks, getHomeNewTracks, notifyHomeChanged, setHomeLoadVersion, getHomeData } from "../controllers/home.ts";
import MusicController from "../controllers/music.ts";
import formatArtists from "../../shared/utils/formatArtist.ts";
import { SleepMode, Repeat, Track, Shuffle, HomeFeedSectionKey } from "../../shared/types.ts";
import { MusicSource, MusicType, UserData } from "../../shared/types.ts";
import { QueueManager } from "../queue/manager.ts";
import {
  getAllLocalFiles,
  getLocalFileById,
  getSystemData,
  getUserData,
  getUserDatas,
  writeLogs,
  writeSystemData,
  writeUserData,
  writeUserDatas,
  createPlaylist,
  deletePlaylist as deletePlaylistDb,
  getAllPlaylists,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  getPlaylist,
  getArtistById,
  getArtistByPlaylistId,
  getTracks,
  clearThumbnail,
} from "../db/index.ts";
import { getHash, resolveId, tracksToFront, clearHashes, ensurePopulated } from "../lib/hash.ts";
import { isValidContextEntry } from "../lib/nextfrom.ts";
import { recordPlayed } from "../lib/history.ts";
import db from "../db/setup.ts";
import { decryptCredential, isEncrypted } from "../lib/crypto.ts";
import SearchController from "../controllers/search.ts";
import { normalizeYtCookies } from "../music/youtube/cookies.ts";
import { ytSession } from "../music/youtube/session.ts";
import { getPoTokenProvider } from "../music/youtube/po-token.ts";

export interface RpcContext {
  player: Player;
  queueManager?: QueueManager;
  current: {
    time: number;
    duration: number;
    isLived: boolean;
    isPlaying: boolean;
    abLoop: { a: number; b: number } | null;
    setAbLoop: (a: number, b: number) => void;
    clearAbLoop: (syncMpv?: boolean) => void;
  };
  isLocal: boolean;
  isDiscord: boolean;
  DiscordClientId: string;
  discordRPC: { instance: DiscordRPC | null };
  emitToFrontend: (message: string, payload: any) => void;
  emitError: (error: unknown) => void;
  play: () => void;
  setDiscordRPC: () => void;
}

const RATE_LIMIT_MS = 500;

const imageCache = new Map<string, { data: string; at: number }>();
const imageMisses = new Map<string, number>();
const IMAGE_TTL_MS = 30 * 60_000;
const IMAGE_MISS_TTL_MS = 10 * 60_000;
const IMAGE_CACHE_MAX = 256;
const IMAGE_MISS_MAX = 512;
const IMAGE_TIMEOUT_MS = 15_000;
const IMAGE_RETRIES = 1;
const IMAGE_CONCURRENCY = 6;
const IMAGE_FAIL_STREAK_LIMIT = 5;
const IMAGE_COOLDOWN_MS = 30_000;

let imageActive = 0;
let imageFailStreak = 0;
let imageCooldownUntil = 0;
const imageWaiters: (() => void)[] = [];

function purgeImageCache() {
  imageCache.clear();
  imageMisses.clear();
}

function evictOldest<V>(map: Map<string, V>, max: number, timeOf: (value: V) => number) {
  if (map.size <= max) return;
  let oldestKey: string | undefined;
  let oldestAt = Infinity;
  for (const [key, value] of map) {
    const at = timeOf(value);
    if (at < oldestAt) {
      oldestAt = at;
      oldestKey = key;
    }
  }
  if (oldestKey !== undefined) map.delete(oldestKey);
}

async function withImageSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (imageActive >= IMAGE_CONCURRENCY) {
    await new Promise<void>((release) => imageWaiters.push(release));
  }
  imageActive++;
  try {
    return await fn();
  } finally {
    imageActive--;
    const next = imageWaiters.shift();
    if (next) next();
  }
}

function rememberImageMiss(url: string) {
  imageMisses.set(url, Date.now());
  evictOldest(imageMisses, IMAGE_MISS_MAX, (at) => at);
}

function noteImageFailure() {
  imageFailStreak++;
  if (imageFailStreak >= IMAGE_FAIL_STREAK_LIMIT) {
    imageCooldownUntil = Date.now() + IMAGE_COOLDOWN_MS;
    imageFailStreak = 0;
  }
}

type ImageFetchResult =
  | { bytes: Uint8Array }
  | { permanent: true }
  | { skipped: true };

/**
 * Downloads a thumbnail behind a small concurrency gate: the home feed alone
 * asks for ~120 images at once, which used to time out in a burst.
 * Returns `{ permanent: true }` for images the CDN refuses for good (4xx), so a
 * deleted video's thumbnail is a "no image", not an app error.
 */
async function fetchImageBytes(url: string): Promise<ImageFetchResult> {
  return withImageSlot(async () => {
    if (Date.now() < imageCooldownUntil) return { skipped: true };

    let lastError: Error = new Error(`getImageDataUri: fetch failed for ${url}`);
    for (let attempt = 0; attempt <= IMAGE_RETRIES; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          imageFailStreak = 0;
          return { permanent: true };
        }
        if (!res.ok) {
          lastError = new Error(`getImageDataUri: fetch failed with status ${res.status} for ${url}`);
          continue;
        }
        imageFailStreak = 0;
        return { bytes: new Uint8Array(await res.arrayBuffer()) };
      } catch (e) {
        lastError = new Error(`getImageDataUri: ${e instanceof Error ? e.message : String(e)} for ${url}`);
      }
    }

    noteImageFailure();
    throw lastError;
  });
}

let uiVisible = true;
export function isUiVisible() { return uiVisible; }

let downloadInFlight = false;

/**
 * Rate-limit coalescing: deduplicates identical-arg calls within RATE_LIMIT_MS.
 * If the underlying fn throws, the rejection is cached and re-thrown to all
 * concurrent callers with the same key. This is safe because all callers in
 * practice wrap the fn with withErrorLogEmit which catches errors and returns
 * null (so the cached promise resolves to null, not rejects).
 *
 * For fn that throw synchronously without withErrorLogEmit (e.g. downloadMusic),
 * a single error will cause all concurrent callers to fail. This is acceptable
 * because those callers are expected to retry independently.
 */
function withRateLimit<T extends (...args: any[]) => any>(fn: T, name: string): T {
  const results = new Map<string, { at: number; value: Promise<unknown> }>();
  return ((...args: any[]) => {
    const now = Date.now();
    const key = args.length === 0 ? name : `${name}:${JSON.stringify(args)}`;
    const prev = results.get(key);
    if (prev && now - prev.at < RATE_LIMIT_MS) {
      return prev.value;
    }
    const value = Promise.resolve(fn(...args)).catch((e) => {
      results.delete(key);
      throw e;
    });
    results.set(key, { at: now, value });
    return value;
  }) as T;
}


function withErrorLog<T, A extends unknown[]>(
  label: string,
  fn: (...args: A) => Promise<T>,
  emitError?: (message: string) => void,
): (...args: A) => Promise<T | null> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeLogs([{ type: "error", message: `${label}: ${message}` }]);
      emitError?.(`${label}: ${message}`);
      return null;
    }
  };
}

export function createRpcHandlers(ctx: RpcContext) {
  const { player, queueManager: qm, current, isLocal, isDiscord, DiscordClientId, emitToFrontend, play, setDiscordRPC } = ctx;
  
  // Define missing functions that are referenced in the handler methods
  let playIntentSeq = 0;
  const queueManager = qm ?? new QueueManager(player);

  /**
   * Play a track — used by the `play` RPC and (via `fromPrevious`) by `previous`.
   * Drains Tier 1 ahead of the item, resolves metadata, writes state, rebuilds
   * context cache, updates preload, then emits `currentTrackChanged` + `queueChanged`.
   */
  const playTrack = async (
    { item, source, type, id }: { item: Track; source: MusicSource; type: string; id: string },
    fromPrevious = false,
  ) => {
    // Capture the intent before any await so a newer selection can supersede this play.
    const intent = ++playIntentSeq;

    return await enqueuePlayerCommand("play", async () => {
      writeLogs([{
        type: "info",
        message: JSON.stringify({ item, source, type, id })
      }]);
      const user = getUserDatas(["playQueue", "currentPlaying", "shuffle", "repeat", "playedTrack", "nextfrom"]) as UserData;
      player.player?.setRepeat(false);

      const trackSource = item?.source ?? source;

      // Drain Tier 1: keep remainder after the matching entry, or clear if absent.
      const manual = queueManager.getManualQueue();
      const at = manual.findIndex((e) => e.endsWith(`:${item.id}`));
      queueManager.setManualQueue(at === -1 ? [] : manual.slice(at + 1));
      user.playQueue = queueManager.getManualQueue();

      if (trackSource === MusicSource.Youtube) {
        let tracks = await player.youtubeDataAPI.fetchTrack([item.id]);
        if (intent !== playIntentSeq) return null;

        let track = tracks?.[0];
        if (!track) {
          // Track deleted/private — clean pin + notify frontend
          const pin = getUserData("pin") ?? [];
          const key = `${source}:${MusicType.Track}:${item.id}`;
          if (pin.includes(key)) {
            writeUserData("pin", pin.filter((p: string) => p !== key));
          }
          emitToFrontend("trackUnavailable", { id: item.id, name: item.name });
          return null;
        }

        if (!formatArtists(track.artist)) {
          const refetched = await player.youtubeDataAPI.refetchTrack(item.id);
          if (intent !== playIntentSeq) return null;
          if (refetched) {
            track = refetched;
          }
        }

        if (intent !== playIntentSeq) return null;
        user.currentPlaying = {
          source: trackSource,
          id: item.id,
          title: track.name,
          thumbnail: track.thumbnail,
          artist: formatArtists(track.artist),
          artistId: track.artist?.[0]?.id ?? "",
        };
        current.duration = track.duration;
      } else if (trackSource === MusicSource.Local) {
        const track = getLocalFileById(resolveId(item.id));
        if (!track) return null;
        if (intent !== playIntentSeq) return null;
        user.currentPlaying = {
          source: MusicSource.Local,
          id: getHash(track.id),
          title: track.name ?? "",
          thumbnail: track.thumbnail ?? "",
          artist: formatArtists(track.artist ?? [{ name: "", id: "" }]),
          artistId: track.artist?.[0]?.id ?? "",
        };
        current.duration = track.duration ?? 0;
        current.isLived = false;
      }

      if (intent !== playIntentSeq) return null;

      user.nextfrom = isValidContextEntry(`${source}:${type}:${id}`) ? `${source}:${type}:${id}` : "";
      writeLogs([{
        type: "info",
        message: `play: nextfrom="${user.nextfrom}" (input "${source}:${type}:${id}", item id="${item?.id}")`
      }]);

      current.time = 0;
      // Search, new tracks, recently played: loop the file like Repeat.One.
      // If user already set Repeat.All or Repeat.One, keep their choice.
      user.repeat = user.repeat === Repeat.Disable ? Repeat.One : Repeat.All;

      // Guard before ANY state mutation: a newer selection supersedes this play.
      if (intent !== playIntentSeq) return null;
      if (!fromPrevious) {
        user.playedTrack = recordPlayed(user.currentPlaying.id);
      } else {
        user.playedTrack = (getUserData("playedTrack") ?? []) as string[];
      }
      writeUserDatas(user);
      notifyHomeChanged();

      await queueManager.rebuildContext(user.nextfrom, user.currentPlaying.id);
      await queueManager.syncPreload();

      // Last cheap guard before the side effects the user can observe.
      if (intent !== playIntentSeq) return null;

      emitToFrontend("currentTrackChanged", {
        source: user.currentPlaying.source,
        id: user.currentPlaying.id,
        title: user.currentPlaying.title,
        thumbnail: user.currentPlaying.thumbnail,
        artist: user.currentPlaying.artist,
        artistId: user.currentPlaying.artistId,
      });
      queueManager.emitQueue(emitToFrontend);
      emitToFrontend("settingsChanged", {
        shuffle: user.shuffle,
        repeat: user.repeat,
        volume: getUserData("volume"),
      });
      play();

      return user.currentPlaying;
    });
  };

  let playerCommandChain: Promise<unknown> = Promise.resolve();

  function enqueuePlayerCommand<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
    // Fast path: mpv never initialized or init failed — short-circuit to avoid
    // silent failures where the frontend sees no feedback.
    if (!player.player?.isReady) {
      const reason = player.player?.lastInitError
        ? `libmpv init failed: ${player.player.lastInitError}`
        : "libmpv not yet initialized";
      return Promise.reject(new Error(`Playback unavailable (${reason})`));
    }
    const run = playerCommandChain.then(
      () => fn(),
      () => fn(),
    );
    // Keep the chain alive on both success and failure; the caller still sees `run`.
    playerCommandChain = run.then(
      () => undefined,
      (e) => {
        const message = e instanceof Error ? e.message : String(e);
        writeLogs([{ type: "error", message: `player command "${label}" failed: ${message}` }]);
      },
    );
    return run;
  }

  const withErrorLogEmit = <T, A extends unknown[]>(label: string, fn: (...args: A) => Promise<T | null>) => {
    return withErrorLog(label, fn, (message: string) => {
      emitToFrontend("error", { message });
    });
  };

  return {
    getMusicData: withRateLimit(
      withErrorLogEmit("getMusicData", async ({ source, type, id }: { source: MusicSource; type: MusicType; id: string }) =>
        MusicController(player, source, type, id),
      ),
      "getMusicData",
    ),
    getQueueData: async (items: string[]) => {
      if (!items || items.length === 0) return [];
      const results = await Promise.all(items.map(async (entry) => {
        const parts = entry.split(":");
        const source = parts[0] as MusicSource;
        const type = (parts[1] || MusicType.Track) as MusicType;
        const id = parts[2] || parts[1] || "";
        try {
          return await MusicController(player, source, type, id);
        } catch {
          return null;
        }
      }));
      return results;
    },

    getLocalfile: withErrorLogEmit("getLocalfile", async () => tracksToFront(getAllLocalFiles())),

    searchMusic: withErrorLogEmit("searchMusic", async ({ type, query, source }: { type: MusicType; query: string; source: MusicSource }) =>
      SearchController(player, source, type, query),
    ),

    searchMore: withErrorLogEmit(
      "searchMore",
      async ({ type, query, source, continuation }: { type: MusicType; query: string; source: MusicSource; continuation: string }) => {
        if (source !== MusicSource.Youtube || !continuation) {
          return { tracks: [], playlists: [], artists: [] };
        }
        if (!query || typeof query !== "string") {
          throw new Error("Search query is required");
        }
        if (query.length > 200) {
          throw new Error("Search query exceeds maximum length");
        }
        return player.youtubeDataAPI.searchMore(query, type, continuation);
      },
    ),

    getHomeData: withRateLimit(
      withErrorLogEmit("getHomeData", async () => {
        const pin = getUserData("pin");
        if (!pin) return { artists: [], playlists: [], newTracks: [], tracks: [] };
        return getHomeData(player, pin);
      }),
      "getHomeData",
    ),

    getHomeFeed: withErrorLogEmit("getHomeFeed", async () => {
      const pin = getUserData("pin");
      return getHomeFeed(player, pin);
    }),

    getHomeFeedSnapshot: withErrorLogEmit("getHomeFeedSnapshot", () => Promise.resolve(getHomeFeedSnapshot(getUserData("pin")))),

    getHomeFeedSections: withErrorLogEmit("getHomeFeedSections", async ({ keys, loadVersion }: { keys?: HomeFeedSectionKey[], loadVersion?: number }) => {
      const pin = getUserData("pin");
      if (loadVersion != null) setHomeLoadVersion(loadVersion);
      return getHomeFeedSections(keys ?? [], player, pin);
    }),

    getHomeArtists: withRateLimit(
      withErrorLogEmit("getHomeArtists", async () => {
        const pin = getUserData("pin") ?? [];
        return getHomeArtists(player, pin);
      }),
      "getHomeArtists",
    ),

    getHomePlaylists: withRateLimit(
      withErrorLogEmit("getHomePlaylists", async () => {
        const pin = getUserData("pin") ?? [];
        return getHomePlaylists(player, pin);
      }),
      "getHomePlaylists",
    ),

    getHomeTracks: withRateLimit(
      withErrorLogEmit("getHomeTracks", async () => {
        const pin = getUserData("pin") ?? [];
        return getHomeTracks(player, pin);
      }),
      "getHomeTracks",
    ),

    getHomeNewTracks: withRateLimit(
      withErrorLogEmit("getHomeNewTracks", async () => {
        const pin = getUserData("pin") ?? [];
        return getHomeNewTracks(player, pin);
      }),
      "getHomeNewTracks",
    ),

    getIsLocal: () => {
      return isLocal;
    },

    downloadMusic: withRateLimit(
      withErrorLogEmit("downloadMusic", async () => {
        if (downloadInFlight) {
          throw new Error("Download already in progress");
        }
        const downloadQueue = getUserData("downloadQueue") ?? [];
        if (downloadQueue.length === 0) {
          throw new Error("No download queue");
        }
        if (!isLocal) {
          throw new Error("User dont set this app has local file");
        }
        downloadInFlight = true;
        try {
          return await DownloadController(player);
        } finally {
          downloadInFlight = false;
        }
      }),
      "downloadMusic",
    ),

    getDownloadStatus: async () => {
      return !isLocal ? null : player.status;
    },

    toggleQuitOnClose: async () => {
      writeUserData("QuitOnClose", !getUserData("QuitOnClose"));
    },

    isQuitOnClose: async () => {
      return getUserData("QuitOnClose");
    },

    togglePlayPause: async () => {
      if (!player.player?.isReady) return;
      try {
        await enqueuePlayerCommand("togglePlayPause", () => player.player?.togglePlayPause(!current.isPlaying));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLogs([{ type: "error", message: `togglePlayPause failed: ${message}` }]);
      }
    },

    getUserData: async (key: keyof UserData) => {
      if (key === "folder" && !isLocal) {
        return null;
      }
      return getUserData(key);
    },

    setUserData: async ({ key, data }: { key: keyof UserData; data: any }) => {
      try {
        if (key === "folder" && !isLocal) {
          return null;
        }
        if (key === "folder") {
          const value = data;

          if (!value) {
            return { ok: false, data: "No folder selected" };
          }
          const canonicalPath = resolve(value);
          try {
            const stats = await stat(canonicalPath);
            if (!stats.isDirectory()) {
              return { ok: false, data: "Selected path is not a directory" };
            }
          } catch {
            return { ok: false, data: "Selected folder does not exist" };
          }

          writeUserData("folder", canonicalPath);
          player.local?.scanFolder(canonicalPath).then(() => {
            emitToFrontend("local-files-changed", null);
          });
          return canonicalPath;
        }

        writeUserData(key, data);

        if (key === "pin" && Array.isArray(data)) {
          // Re-pinning an item clears its broken marker so it is retried immediately.
          const broken = getUserData("brokenPins") ?? {};
          let changed = false;
          for (const p of data) {
            if (p in broken) {
              delete broken[p];
              changed = true;
            }
          }
          if (changed) writeUserData("brokenPins", broken);
        }

        if (key === "volume") {
          player.player?.setVolume(data);
          emitToFrontend("settingsChanged", {
            shuffle: getUserData("shuffle"),
            repeat: getUserData("repeat"),
            volume: data,
          });
        }
        if (key === "repeat") {
          player.player?.setRepeat(data === Repeat.One);
          emitToFrontend("settingsChanged", {
            shuffle: getUserData("shuffle"),
            repeat: data,
            volume: getUserData("volume"),
          });
        }
        if (key === "shuffle") {
          const cur = getUserData("currentPlaying");
          await queueManager.toggleShuffle(data === Shuffle.Enable, cur?.id ?? "");
          await queueManager.syncPreload();
          emitToFrontend("settingsChanged", {
            shuffle: data,
            repeat: getUserData("repeat"),
            volume: getUserData("volume"),
          });
          queueManager.emitQueue(emitToFrontend);
        }
        if (key === "equalizerBands") {
          const enabled = getUserData("equalizerEnabled") ?? true;
          player.player?.setEqualizer(enabled ? data : []);
        }
        if (key === "equalizerEnabled") {
          const bands = getUserData("equalizerBands") ?? [];
          player.player?.setEqualizer(data ? bands : []);
        }
        if (key === "playQueue" || key === "manualQueue") {
          queueManager.setManualQueue(Array.isArray(data) ? data.filter((e: string) => typeof e === "string" && e.split(":").length === 3) : []);
          data = queueManager.getManualQueue();
        }
        if (key === "playQueue" || key === "batchQueue" || key === "nextfrom") {
          player.player?.getQueue();
          queueManager.emitQueue(emitToFrontend);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLogs([{ type: "error", message: `Error when writing user data with\nKey = ${key}\nValue = ${data}\n${message}` }]);
        return null;
      }
    },

    getPlayingData: async () => {
      const result = getUserDatas(["shuffle", "repeat", "isLoading", "playedTrack", "current"]);
      return {
        ...result,
        current,
        isPlaying: current.isPlaying,
        abLoop: current.abLoop,
      };
    },

    next: withErrorLogEmit("next", async () => {
      playIntentSeq++;
      const repeatOne = getUserData("repeat") === Repeat.One;
      await enqueuePlayerCommand("next", async () => {
        // Repeat.One loops the file inside mpv; a manual Next must still advance.
        if (repeatOne) player.player?.setRepeat(false);
        await player.player?.next();
        if (repeatOne) player.player?.setRepeat(true);
      });
    }),

    previous: withErrorLogEmit("previous", async () => {
      playIntentSeq++;
      const intent = playIntentSeq;
      await enqueuePlayerCommand("previous", async () => {
        if (current.time > 3) {
          await player.player?.seekTo(0);
          return;
        }
        const played = (getUserData("playedTrack") ?? []) as string[];
        if (played.length === 0) {
          await player.player?.seekTo(0);
          return;
        }
        const prevId = played[played.length - 1];
        const cur = getUserData("currentPlaying");
        if (cur?.id) {
          queueManager.pushPrevious(`${cur.source}:${MusicType.Track}:${cur.id}`);
        }
        if (intent !== playIntentSeq) return;
        writeUserData("playedTrack", played.slice(0, -1));
        const row = getTracks([resolveId(prevId)])[0];
        if (!row) return;
        await playTrack(
          { item: { id: prevId } as Track, source: row.source, type: MusicType.Track, id: prevId },
          true,
        );
        await queueManager.syncPreload();
      });
    }),

    play: async (args: { item: Track; source: MusicSource; type: string; id: string }) => await playTrack(args),

    seekTo: withErrorLogEmit("seekTo", async (time: number) => {
      await enqueuePlayerCommand("seekTo", () => {
        // Only apply seek if we're not in a recovery process or if it's for the current recovery
        const currentRecoveryToken = player.player?.recoveryToken ?? 0;
        const pendingSeekToken = player.player?.pendingSeekToken ?? null;
        
        // If we're in recovery but the seek token doesn't match the current recovery token, skip this seek
        if (player.player?.recoveryActive && 
            pendingSeekToken !== null && 
            pendingSeekToken !== currentRecoveryToken) {
          // Skip seek if it's for an old recovery attempt
          return;
        }
        
        current.time = time;
        // A deliberate seek outside the range releases it, so playback is
        // never yanked back to A after the user moved the playhead.
        const ab = current.abLoop;
        if (ab && (time < ab.a - 0.25 || time > ab.b + 0.25)) {
          current.clearAbLoop();
        }
        player.player?.seekTo(time);
        emitToFrontend("timeUpdate", { time: current.time, isPlaying: current.isPlaying });
        setDiscordRPC();
      });
    }),

    setAbLoop: withErrorLogEmit("setAbLoop", async (range: { a: number; b: number } | null) => {
      await enqueuePlayerCommand("setAbLoop", () => {
        if (!range) {
          current.clearAbLoop();
          return;
        }
        const duration = current.duration / 1000;
        let a = Number(range.a);
        let b = Number(range.b);
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0) {
          throw new Error("Invalid A-B range");
        }
        if (duration > 0) {
          b = Math.min(b, duration - 0.25);
        }
        if (b - a < 1) {
          throw new Error("B must be at least 1 second after A");
        }
        a = Math.min(a, b - 1);
        current.setAbLoop(a, b);
        player.player?.setAbLoop(a, b);
      });
    }),

    getCurrentPlaying: async () => {
      return getUserData("currentPlaying") ?? null;
    },

    setSleep: withErrorLogEmit("setSleep", async (mode: SleepMode) => { player.player?.setSleep(mode); }),

    getSleep: async () => player.player?.getSleep() ?? SleepMode.no,

    isHasDiscordRPC: async () => {
      if (isDiscord) {
        return ctx.discordRPC.instance?.username ?? false;
      }
      return null;
    },

    connectDiscordRPC: async () => {
      try {
        if (isDiscord) {
          const DiscordModule = await import("../discord/index.ts");
          ctx.discordRPC.instance?.disconnect();
          ctx.discordRPC.instance = new DiscordModule.default(String(DiscordClientId));
          ctx.discordRPC.instance.onReady = () => setDiscordRPC();
          const ok = await ctx.discordRPC.instance.connectWithRetry();
          if (ok) {
            return ctx.discordRPC.instance?.username ?? false;
          }
          emitToFrontend("showMessage", {
            title: "Discord Client is not running",
            message: "Please open Discord Client then Connect again.",
          });
          return false;
        } else {
          emitToFrontend("showMessage", {
            title: "Discord RPC is not installed",
            message: "Please reinstall and set isDiscord is true.",
          });
          return null;
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLogs([{ type: "error", message: `Error when connecting with Discord\n${message}` }]);
        emitToFrontend("error", { message: `Discord error: ${message}` });
        return null;
      }
    },

    disconnectDiscordRPC: async () => {
      ctx.discordRPC.instance?.disconnect();
      ctx.discordRPC.instance = null;
    },

    sendError: (error: Error) => {
      const message = error.message || error.name || "Unknown error";
      writeLogs([
        { type: "error", message: error.name ?? "" },
        { type: "error", message: error.message ?? "" },
        { type: "error", message: error.stack ?? "" },
      ]);
      emitToFrontend("error", { message });
    },

    writeLog: ({ type, source, message }: { type: "info" | "error"; source?: string; message: string }) => {
      writeLogs([{ type: type === "error" ? "error" : "info", source: source ?? "app", message: String(message ?? "") }]);
    },

    setUiVisibility: async (visible: boolean) => {
      uiVisible = visible;
      if (!visible) {
        purgeImageCache();
        clearHomeCaches();
        try {
          db.run("PRAGMA shrink_memory;");
        } catch {
          // non-fatal
        }
        Bun.gc(false);
      }
      return true;
    },

    getImageDataUri: withErrorLogEmit("getImageDataUri", async (url: string) => {
      const cached = imageCache.get(url);
      if (cached && Date.now() - cached.at < IMAGE_TTL_MS) {
        return cached.data;
      }
      const missedAt = imageMisses.get(url);
      if (missedAt !== undefined && Date.now() - missedAt < IMAGE_MISS_TTL_MS) {
        return null;
      }

      const result = await fetchImageBytes(url);
      if ("skipped" in result) {
        return null;
      }
      if ("permanent" in result) {
        // Deleted video or expired avatar: remember the URL and forget the stale
        // one in sqlite so it is not requested again on the next run.
        rememberImageMiss(url);
        clearThumbnail(url);
        return null;
      }

      const bytes = result.bytes;

      let ext = "jpeg";
      if (bytes[0] === 0x89 && bytes[1] === 0x50) ext = "png";
      else if (bytes[0] === 0x47 && bytes[1] === 0x49) ext = "gif";
      else if (bytes[0] === 0x52 && bytes[1] === 0x49) ext = "webp";

      const b64 = Buffer.from(bytes).toString("base64");
      const data = `data:image/${ext};base64,${b64}`;
      imageCache.set(url, { data, at: Date.now() });
      evictOldest(imageCache, IMAGE_CACHE_MAX, (entry) => entry.at);
      return data;
    }),

    resolveThumbnailUrl: withErrorLogEmit("resolveThumbnailUrl", async ({ id, type }: { id: string, type: MusicType }) => {
      if (type === MusicType.Track) {
        return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
      }
      if (type === MusicType.Playlist) {
        const playlist = getPlaylist(id, false);
        if (playlist?.thumbnail) return playlist.thumbnail;
        if (id.startsWith("UU")) {
          const artist = getArtistByPlaylistId(id);
          if (artist?.thumbnail) return artist.thumbnail;
        }
        return null;
      }
      if (type === MusicType.Artist) {
        const artist = getArtistById(id, false);
        return artist?.thumbnail ?? null;
      }
      return null;
    }),

    createPlaylist: withErrorLogEmit("createPlaylist", async ({ name }: { name: string }) => {
      const playlist = createPlaylist(name);
      const pin = getUserData("pin") ?? [];
      const key = `local:playlist:${playlist.id}`;
      if (!pin.includes(key)) {
        pin.push(key);
        writeUserData("pin", pin);
      }
      return playlist;
    }),

    deletePlaylist: withErrorLogEmit("deletePlaylist", async ({ id }: { id: string }) => {
      const pin = getUserData("pin") ?? [];
      const newPin = pin.filter((item: string) => item !== `local:playlist:${id}`);
      writeUserData("pin", newPin);
      deletePlaylistDb(id);
    }),

    getUserPlaylists: withErrorLogEmit("getUserPlaylists", async () => {
      return getAllPlaylists();
    }),

    addToPlaylist: withErrorLogEmit("addToPlaylist", async ({ playlistId, track }: { playlistId: string; track: Track }) => {
      addTrackToPlaylist(playlistId, track);
    }),

    removeFromPlaylist: withErrorLogEmit("removeFromPlaylist", async ({ playlistId, trackId }: { playlistId: string; trackId: string }) => {
      removeTrackFromPlaylist(playlistId, trackId);
    }),

    getYoutubeApiKeys: async () => {
      const storedKeys = getSystemData().youtubeApiKeys ?? [];
      const plainKeys: string[] = [];
      for (const k of storedKeys) {
        plainKeys.push(isEncrypted(k) ? ((await decryptCredential(k)) ?? k) : k);
      }
      return plainKeys;
    },

    addYoutubeApiKey: async ({ key }: { key: string }) => {
      const keys = getSystemData().youtubeApiKeys ?? [];
      const trimmed = key.trim();
      if (trimmed && !keys.includes(trimmed)) {
        keys.push(trimmed);
        writeSystemData({ youtubeApiKeys: keys });
        player.youtubeDataAPI.updateApiKeys(keys);
      }
      return keys;
    },

    removeYoutubeApiKey: async ({ key }: { key: string }) => {
      const keys = getSystemData().youtubeApiKeys ?? [];
      const updated = keys.filter((k: string) => k !== key);
      writeSystemData({ youtubeApiKeys: updated });
      player.youtubeDataAPI.updateApiKeys(updated);
      return updated;
    },

    importYoutubeApiKeys: async ({ keys }: { keys: string[] }) => {
      const existing = getSystemData().youtubeApiKeys ?? [];
      const trimmed = keys.map((k: string) => k.trim()).filter((k: string) => k.length > 0);
      const merged = [...new Set([...existing, ...trimmed])];
      writeSystemData({ youtubeApiKeys: merged });
      player.youtubeDataAPI.updateApiKeys(merged);
      return merged;
    },

    getYtCookies: async () => {
      return getUserData("ytCookies") ?? "";
    },

    setYtCookies: withErrorLogEmit("setYtCookies", async ({ cookies }: { cookies: string }) => {
      const normalized = normalizeYtCookies(cookies);
      if (!normalized.header) {
        throw new Error("No cookies found. Paste the Cookie header or a cookies.txt export from a signed-in YouTube session.");
      }
      if (!normalized.hasAuth) {
        throw new Error("Those cookies are not signed in. Include SAPISID / __Secure-3PSID (export while logged in to youtube.com).");
      }
      writeUserData("ytCookies", normalized.header);
      // Drop cached visitorData/PO tokens so the next resolve uses the new session.
      ytSession.invalidate();
      getPoTokenProvider().reset();
      writeLogs([{ type: "info", message: `YouTube cookies updated (${normalized.count} cookies)` }]);
      return normalized.header;
    }),

    clearYtCookies: async () => {
      writeUserData("ytCookies", "");
      ytSession.invalidate();
      getPoTokenProvider().reset();
      writeLogs([{ type: "info", message: "YouTube cookies cleared" }]);
      return "";
    },

    getPoTokenStatus: async () => {
      const system = getSystemData();
      const enabled = system.botguardEnabled !== false; // default to true
      const provider = getPoTokenProvider();
      // Find the most recent cache entry to report last mint time.
      const entries = [...provider.getCachedEntries()];
      const lastEntry = entries.length > 0
        ? entries.reduce((a, b) => a.lastAccessed > b.lastAccessed ? a : b)
        : null;
      return {
        enabled,
        lastMintAt: lastEntry ? new Date(lastEntry.lastAccessed).toISOString() : null,
        lastError: null,
      };
    },

    setPoTokenEnabled: withErrorLogEmit("setPoTokenEnabled", async ({ enabled }: { enabled: boolean }) => {
        writeSystemData({ botguardEnabled: enabled });
        getPoTokenProvider().setBotguardEnabled(enabled);
        return enabled;
      }
    ),

    addToBatchQueue: async ({ source, type, id }: { source: MusicSource; type: MusicType; id: string }) => {
      const entry = `${source}:${type}:${id}`;
      if (!isValidContextEntry(entry)) {
        writeLogs([{ type: "error", message: `addToBatchQueue: invalid entry "${entry}"` }]);
        return null;
      }
      const batchQueue = getUserData("batchQueue") as string[];
      if (!batchQueue.includes(entry)) {
        batchQueue.push(entry);
        writeUserData("batchQueue", batchQueue);
        emitToFrontend("queueChanged", {
          playQueue: getUserData("playQueue"),
          batchQueue,
          nextfrom: getUserData("nextfrom"),
          playedTrack: getUserData("playedTrack"),
        });
      }
    },

    // Insert straight after the current track instead of at the end of the queue.
    playNext: withRateLimit(
      withErrorLogEmit("playNext", async ({ track }: { track: Track }) => {
        playIntentSeq++;
        const id = resolveId(track.id);
        const row = getTracks([id])[0];
        const source = row?.source ?? track.source;
        const entry = `${source}:${MusicType.Track}:${row?.id ?? id}`;
        queueManager.playNext(entry);
        queueManager.invalidateContextCache();
        await enqueuePlayerCommand("playNext", async () => {
          if (queueManager.getManualQueue()[0] === entry) {
            // Tier 1 is authoritative: the preload slot follows its head.
          }
          await queueManager.syncPreload();
          queueManager.emitQueue(emitToFrontend);
        });
      }),
      "playNext",
    ),

    refreshPlaylist: withErrorLogEmit("refreshPlaylist", async ({ id }: { id: string }) => {
      const playlist = await player.youtubeDataAPI.fetchPlaylist(id, false, true);
      emitToFrontend("refetch", null);
      return playlist ?? null;
    }),

    refreshArtist: withErrorLogEmit("refreshArtist", async ({ id }: { id: string }) => {
      const artist = await player.youtubeDataAPI.fetchArtist(id, false, true);
      emitToFrontend("refetch", null);
      return artist ?? null;
    }),

    getGoogleAuthStatus: withErrorLogEmit("getGoogleAuthStatus", async () => {
      await player.googleAuth.init();
      return player.googleAuth.authState;
    }),

    saveGoogleCredentials: withErrorLogEmit("saveGoogleCredentials", async ({ clientId, clientSecret }: { clientId: string, clientSecret?: string }) => {
      player.googleAuth.saveCredentials(clientId, clientSecret ?? "");
      writeLogs([{ type: "info", message: "Google OAuth credentials saved" }]);
    }),

    clearGoogleCredentials: withErrorLogEmit("clearGoogleCredentials", async () => {
      player.googleAuth.clearCredentials();
      writeLogs([{ type: "info", message: "Google OAuth credentials cleared" }]);
    }),

    signInWithGoogle: withErrorLogEmit("signInWithGoogle", async () => {
      if (!player.googleAuth.hasCredentials) {
        return { success: false };
      }
      player.googleAuth.clearFailureReason();
      const servers: ReturnType<typeof Bun.serve>[] = [];
      let callbackPort = 0;
      const emitAuthState = (ok: boolean, reason?: "expired" | "revoked" | "manual") => {
        const state = player.googleAuth.authState;
        emitToFrontend("googleAuthState", {
          isSignedIn: ok,
          hasOAuth: state.hasOAuth,
          email: ok ? state.email : null,
          expiresAt: ok ? state.expiresAt : null,
          reason: ok ? undefined : (reason ?? state.reason),
        });
      };
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const closeServers = () => {
        if (timeout) clearTimeout(timeout);
        timeout = null;
        servers.forEach((s) => s.stop());
      };
      const handleCallback = async (req: Request) => {
        const url = new URL(req.url);
        if (url.pathname === "/" || url.pathname === "/oauth/callback") {
          const code = url.searchParams.get("code");
          const error = url.searchParams.get("error");
          if (error || !code) {
            closeServers();
            emitAuthState(false);
            return new Response(`OAuth error: ${error ?? "missing code"}`, { status: 400 });
          }
          const ok = await player.googleAuth.exchangeCode(code, callbackPort);
          closeServers();
          emitAuthState(ok);
          if (ok) {
            player.youtubeDataAPI.invalidateUserResources();
            emitToFrontend("dataChanged", { key: "userPlaylists" });
            emitToFrontend("dataChanged", { key: "userSubscriptions" });
            const email = player.googleAuth.authState.email ?? "";
            const script = `<script>window.close();</script><p style="font-family:sans-serif">Signed in as <b>${email}</b>! You can close this window and return to the app.</p>`;
            return new Response(script, { headers: { "content-type": "text/html" } });
          }
          return new Response("Sign-in failed", { status: 400 });
        }
        return new Response("Not Found", { status: 404 });
      };
      let ipv4Error = "";
      try {
        servers.push(Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handleCallback }));
        callbackPort = servers[0].port!;
      } catch (e) {
        ipv4Error = e instanceof Error ? e.message : String(e);
      }
      if (callbackPort > 0) {
        timeout = setTimeout(() => {
          closeServers();
          emitAuthState(false, "expired");
        }, 300_000);
      }

      // localhost resolves to ::1 too; listen on both loopback stacks so the
      // browser's IPv6-first connection to localhost isn't refused.
      if (callbackPort > 0) {
        try {
          servers.push(Bun.serve({
            hostname: "::1",
            port: callbackPort,
            fetch: handleCallback,
          }));
        } catch (e) {
          writeLogs([{ type: "info", message: `OAuth IPv6 loopback unavailable: ${e instanceof Error ? e.message : String(e)}` }]);
        }
      }

      if (callbackPort === 0) {
        closeServers();
        emitAuthState(false, "expired");
        writeLogs([{ type: "error", message: `OAuth loopback bind failed: ${ipv4Error || "unknown"}` }]);
        return { success: false, error: `Could not start local OAuth callback server: ${ipv4Error || "unknown"}` };
      }

      const authUrl = await player.googleAuth.getAuthUrl(callbackPort);
      return { success: true, authUrl, port: callbackPort };
    }),

    signOut: withErrorLogEmit("signOut", async () => {
      player.googleAuth.signOut();
      const state = player.googleAuth.authState;
      emitToFrontend("googleAuthState", {
        isSignedIn: false,
        hasOAuth: state.hasOAuth,
        email: null,
        expiresAt: null,
        reason: "manual",
      });
      player.youtubeDataAPI.invalidateUserResources(true);
      emitToFrontend("dataChanged", { key: "userPlaylists" });
      emitToFrontend("dataChanged", { key: "userSubscriptions" });
    }),

    getUserYoutubePlaylists: withErrorLogEmit("getUserYoutubePlaylists", async () => {
      return player.youtubeDataAPI.getUserPlaylists();
    }),

    getUserYoutubeSubscriptions: withErrorLogEmit("getUserYoutubeSubscriptions", async () => {
      return player.youtubeDataAPI.getUserSubscriptions();
    }),

    getUserYoutubePlaylistTracks: withErrorLogEmit("getUserYoutubePlaylistTracks", async ({ playlistId }: { playlistId: string }) => {
      return player.youtubeDataAPI.getPlaylistTracks(playlistId);
    }),

    rehashLocalFiles: withErrorLogEmit("rehashLocalFiles", async () => {
      clearHashes();
      ensurePopulated();
      emitToFrontend("local-files-changed", null);
    }),

    // Invalidates in-flight play intents when a track error occurs during recovery.
    incrementPlayIntentSeq: () => { ++playIntentSeq; },
  };
}
