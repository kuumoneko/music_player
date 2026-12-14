import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { MusicSource, MusicType, Repeat, type UserData, type System, type Track } from "../shared/types.ts";
import { parseAppArgs } from "./lib/args.ts";
import { RpcWsServer } from "./rpc/ws-server.ts";
import { QueueManager } from "./queue/manager.ts";
import { createRpcHandlers, isUiVisible } from "./rpc/handlers.ts";
import getLocalIPv4 from "./lib/ipv4.ts";
import CheckUserData from "./lib/env.ts";
import Player from "./music/index.ts";
import DiscordRPC from "./discord/index.ts";
import formatArtists from "../shared/utils/formatArtist.ts";
import { YTB_TRACK_START } from "../shared/constants.ts";
import {
	getAllLocalFiles,
	getTracks,
	getUserData,
	writeLogs,
	writeTracks,
	writeUserData,
	writeUserDatas,
	markTracksDeleted,
	purgeExpiredSearchCache,
	seedSystemFromAssets,
} from "./db/index.ts";
import { getHash, getPath } from "./lib/hash.ts";
import { recordPlayed } from "./lib/history.ts";
import { isValidContextEntry } from "./lib/nextfrom.ts";
import { isPermanentUnavailable } from "./lib/unavailable.ts";
import { notifyHomeChanged, setHomeEmitDataChanged, setHomeEmitSectionUpdate } from "./controllers/home.ts";
import { ytSession } from "./music/youtube/session.ts";
// --- Config ---
const APP_ROOT = resolve("./");
const appArgs = parseAppArgs(process.argv);
const assetsDir = appArgs.assetsDir || APP_ROOT;
const userData = appArgs.dataDir || resolve(APP_ROOT, "data");

function startupError(message: string): never {
	process.stdout.write(`KUUMO_ERROR=${message}\n`);
	process.exit(1);
}

try {
	mkdirSync(userData, { recursive: true });
} catch (e) {
	startupError(`Failed to create data directory "${userData}": ${e instanceof Error ? e.message : String(e)}`);
}

// Installer-run seeding mode: copies data/system.json into the app_data.sqlite
// system table, then deletes system.json and the now-empty data folder.
// Best-effort: failures exit 0 so the installer never aborts on this step.
if (process.argv.includes("--seed")) {
	try {
		const systemFilePath = join(assetsDir, "data", "system.json");
		const hadSystemFile = existsSync(systemFilePath);
		await seedSystemFromAssets(assetsDir, { deleteFile: true });
		if (hadSystemFile && !existsSync(systemFilePath)) {
			const dataFolder = dirname(systemFilePath);
			try {
				await rmdir(dataFolder);
				console.log("[seed] removed empty data folder.");
			} catch {
				// folder still non-empty or locked — leave it
			}
		}
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		console.error(`[seed] failed: ${message} (runtime seed will handle it)`);
	}
	process.exit(0);
}

const { isLocal, isDiscord, appPort, DiscordClientId } = await seedSystemFromAssets(assetsDir) as System;
if ([isLocal, isDiscord, appPort].includes(null)) {
	startupError("System configuration is incomplete. Please reinstall the app.");
}

try {
	CheckUserData();
	// Drop stale/invalid auto-play contexts (e.g. a video id stored as an artist id
	// by an older version) so the queue refill can't fail on them every track start.
	if (!isValidContextEntry(getUserData("nextfrom"))) {
		const staleNextfrom = getUserData("nextfrom");
		writeLogs([{ type: "info", message: `nextfrom is invalid, clearing: "${staleNextfrom}"` }]);
		writeUserData("__stale_nextfrom_backup", staleNextfrom ?? undefined);
		writeUserData("nextfrom", "");
	}
	const staleBatch = getUserData("batchQueue") ?? [];
	const cleanBatch = staleBatch.filter(isValidContextEntry);
	if (cleanBatch.length !== staleBatch.length) {
		writeLogs([{ type: "info", message: `batchQueue had ${staleBatch.length - cleanBatch.length} invalid entries, cleared` }]);
		writeUserData("__stale_batchQueue_backup", staleBatch);
		writeUserData("batchQueue", cleanBatch);
	}
	purgeExpiredSearchCache();
} catch (e) {
	startupError(`Failed to initialize user data: ${e instanceof Error ? e.message : String(e)}`);
}
const cachePurgeTimer = setInterval(purgeExpiredSearchCache, 6 * 60 * 60 * 1000);
(cachePurgeTimer as any).unref?.();

// --- State ---
const firstLoadCurrent = getUserData("current");
class PlayerState {
	time = 0;
	duration = firstLoadCurrent?.duration ?? 0;
	isLived = firstLoadCurrent?.isLived ?? false;
	isPlaying = false;
	abLoop: { a: number; b: number } | null = null;

	setAbLoop(a: number, b: number) {
		this.abLoop = { a, b };
		emitToFrontend("abLoopChanged", { a, b });
	}

	clearAbLoop(syncMpv = true) {
		const wasActive = this.abLoop !== null;
		this.abLoop = null;
		if (syncMpv) player.player?.clearAbLoop();
		if (wasActive) emitToFrontend("abLoopChanged", { a: null, b: null });
	}

	update(partial: Partial<Pick<PlayerState, "time" | "duration" | "isLived" | "isPlaying">>) {
		Object.assign(this, partial);
		if (isUiVisible()) {
			emitToFrontend("timeUpdate", { time: this.time, isPlaying: this.isPlaying });
		}
		if (partial.isPlaying !== undefined) {
			setDiscordRPC();
		}
	}

	updateDuration(duration: number) {
		this.duration = duration * 1000;
		let currentData = getUserData("current");
		if (currentData?.duration !== this.duration) {
			if (currentData === null) { currentData = { duration: 0, isLived: false } }
			currentData.duration = this.duration;
			writeUserData("current", currentData);
		}
		this.emitPlayerState({ isLoading: false });
	}

	updateIsLived(isLived: boolean) {
		this.isLived = isLived;
		let currentData = getUserData("current");
		if (currentData === null) { currentData = { duration: 0, isLived: false } }
		currentData.isLived = isLived;
		writeUserData("current", currentData);
		this.emitPlayerState({ isLoading: false });
	}

	emitPlayerState(extra: { isPlaying?: boolean; isLoading?: boolean; duration?: number; isLived?: boolean }) {
		emitToFrontend("playerStateChange", {
			isPlaying: extra.isPlaying ?? this.isPlaying,
			isLoading: extra.isLoading ?? false,
			duration: extra.duration ?? this.duration,
			isLived: extra.isLived ?? this.isLived,
		});
	}
}
const current = new PlayerState();
writeUserData("isLoading", true);

let isFirstLoad = true;
let folder = getUserData("folder") ?? "";
// --- Managers ---
let rpcServer: RpcWsServer | null = null;
const player = new Player(userData, APP_ROOT, folder);
try {
	await player.init();
	// Wire up the PO-token cache reset hook so it clears on session rotation.
	const { initPoTokenSessionHook } = await import("./music/youtube/po-token.ts");
	initPoTokenSessionHook(ytSession);
} catch (e) {
	startupError(`Failed to initialize player: ${e instanceof Error ? e.message : String(e)}`);
}
player.onStatusChange = (status) => emitToFrontend("download-status-changed", status);
let resolveMpvReady: () => void;
const mpvReady = new Promise<void>((resolve) => { resolveMpvReady = resolve; });
setTimeout(() => player.initMpv(), 0);
setTimeout(() => resolveMpvReady(), 10000); // safety timeout
const queueManager = new QueueManager(player);
	queueManager.loadManualQueue();
	void queueManager.ensureContext(getUserData("nextfrom") ?? "", true);
if (folder.length > 0 && isLocal) {
	player.local?.scanFolder(folder).then(() => {
		emitToFrontend("local-files-changed", null);
	});
}

// --- Helpers ---
const emitToFrontend = (message: string, payload: any) => {
	try {
		rpcServer?.broadcast(message, payload);
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		writeLogs([{ type: "error", message }]);
	}
};

const emitError = (error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const stack = error instanceof Error ? error.stack : undefined;
	writeLogs([{ type: "error", message }]);
	if (stack) writeLogs([{ type: "error", message: stack }]);
	emitToFrontend("error", { message, stack });
};

player.youtubeDataAPI.emitDataChanged = (key) => emitToFrontend("dataChanged", { key });
setHomeEmitDataChanged((key) => emitToFrontend("dataChanged", { key }));
setHomeEmitSectionUpdate((update) => emitToFrontend("homeFeedSection", update));

const discordRPC = { instance: null as DiscordRPC | null };

const setDiscordRPC = () => {
	const currentPlaying = getUserData("currentPlaying");
	if (isDiscord) {
		if (current.isPlaying) {
			discordRPC.instance?.setMusic(currentPlaying, player, current);
		} else {
			discordRPC.instance?.clearMusic();
		}
	}
};

const play = async () => {
	await mpvReady;
	current.clearAbLoop();
	const currentPlaying = getUserData("currentPlaying");
	if (!currentPlaying?.id) {
		writeUserData("isLoading", false);
		current.emitPlayerState({ isLoading: false });
		return;
	}
	const url = currentPlaying.source === MusicSource.Youtube
		? `${YTB_TRACK_START}${currentPlaying.id}`
		: (getPath(currentPlaying.id) ?? currentPlaying.id);
	player.player?.play(url, currentPlaying.title, currentPlaying.thumbnail);
};

// Restarts playback from the first track of the current "nextfrom" context
// (artist/playlist). Used by Repeat.All to wrap back to the start when the
// queue is exhausted. Returns false when there is nothing to restart from.
let restartHistory: number[] = [];
const playContextStart = async (excludeId?: string): Promise<boolean> => {
	const nextfrom = getUserData("nextfrom");
	if (!nextfrom || !isValidContextEntry(nextfrom)) return false;
	const [source, type, id] = nextfrom.split(":");
	if (!source || !type || !id) return false;

	let track: Track | null = null;
	try {
		if (type === MusicType.Track) {
			track = (await player.youtubeDataAPI.fetchTrack([id]))?.[0] ?? null;
		} else if (type === MusicType.Artist) {
			const tracks = (await player.youtubeDataAPI.fetchArtist(id))?.tracks ?? [];
			track = tracks.find((t) => t.id !== excludeId) ?? tracks[0] ?? null;
		} else if (type === MusicType.Playlist) {
			const tracks = (await player.youtubeDataAPI.fetchPlaylist(id))?.tracks ?? [];
			track = tracks.find((t) => t.id !== excludeId) ?? tracks[0] ?? null;
		} else if (source === MusicSource.Local) {
			const files = getAllLocalFiles();
			track = files.find((t) => getHash(t.id) !== excludeId) ?? files[0] ?? null;
		}
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		writeLogs([{ type: "error", message: `repeat all: cannot restart from "${nextfrom}": ${message}` }]);
		return false;
	}
	if (!track) return false;

	const now = Date.now();
	restartHistory = [...restartHistory.filter((t) => now - t < 30_000), now];
	if (restartHistory.length > 6) {
		restartHistory = [];
		writeLogs([{ type: "error", message: "repeat all: 6+ restarts within 30s — unplayable tracks, stopping instead of looping" }]);
		return false;
	}

	const isYoutube = source === MusicSource.Youtube;
	writeLogs([{
		type: "info",
		message: JSON.stringify(track)
	}])
	if (!formatArtists(track.artist) && isYoutube) {
		markTracksDeleted([track.id]);
		const refetched = await player.youtubeDataAPI.refetchTrack(track.id);
		if (refetched) track = refetched;
	}
	const currentPlaying = {
		source: isYoutube ? MusicSource.Youtube : MusicSource.Local,
		id: isYoutube ? track.id : getHash(track.id),
		title: track.name,
		thumbnail: track.thumbnail,
		artist: formatArtists(track.artist),
		artistId: track.artist?.[0]?.id ?? "",
	};
	writeUserData("currentPlaying", currentPlaying);
	emitToFrontend("currentTrackChanged", { ...currentPlaying });
	await play();
	return true;
};
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- legacy Repeat.All path kept per spec
void playContextStart;

// --- Player Events ---
player.player?.on("player-retrying", (data: any) => {
	emitToFrontend("player-retrying", data);
});

player.player?.on("network-retry", (data: any) => {
	emitToFrontend("network-retry", data);
});

player.player?.on("network-restored", (data: any) => {
	emitToFrontend("network-restored", data);
});

player.player?.on("track-error", (data: any) => {
	const id = typeof data === "string" ? data : data.id;
	const error = typeof data === "string" ? "not found" : data.error;
	// Invalidate in-flight play intents so stale selections are discarded.
	handlers?.incrementPlayIntentSeq();
	// Transient outages (recovery window exhausted) must not erase history:
	// the track itself is fine, the network is not.
	const transient = typeof data !== "string" && data?.transient === true;
	emitToFrontend("error", { message: `"${id}" is unavailable (${error}). Skipping to next.`, transient, id });
	if (!transient) {
		const saved = getUserData("currentPlaying") as UserData["currentPlaying"] | null;
		writeUserData("currentPlaying", { source: MusicSource.Youtube, id: "", title: "", thumbnail: "", artist: "", artistId: "" });
		emitToFrontend("currentTrackChanged", { source: saved?.source ?? "", id: saved?.id ?? "", title: saved?.title ?? "", thumbnail: saved?.thumbnail ?? "", artist: saved?.artist ?? "", artistId: saved?.artistId ?? "" });
		const playedTrack = getUserData("playedTrack") ?? [];
		writeUserData("playedTrack", playedTrack.filter((t: string) => t !== id));
		discordRPC.instance?.clearMusic();
		notifyHomeChanged();
		if (typeof data !== "string" && isPermanentUnavailable(error)) {
			markTracksDeleted([id]);
		}
		player.player?.next();
		player.player?.getQueue();
	}
});

player.player?.on("smtc-update", (data: unknown) => {
	emitToFrontend("smtc-update", data);
});

// The backend player cleared a range that drifted out of bounds; mirror it
// without touching mpv again.
player.player?.on("ab-loop-cleared", () => {
	current.clearAbLoop(false);
});player.player?.on("exit", () => {
	emitToFrontend("app-exit", null);
	setTimeout(() => process.exit(0), 2000);
});

// Forward libmpv init failures to the frontend.
player.player?.on("error", (data: { error: string } | string) => {
  const message = typeof data === "string" ? data : String((data as any).error ?? "Unknown error");
  emitToFrontend("error", { message: `libmpv initialization failed: ${message}` });
  current.emitPlayerState({ isLoading: false });
});

let lastPlayStateToken = -1;

player.player?.on("change-playState", (data: { isPlaying: boolean; time: number; token?: number }) => {
	const token = typeof data.token === "number" ? data.token : 0;
	if (token < lastPlayStateToken) return;
	lastPlayStateToken = token;
	const update: Partial<Pick<PlayerState, "time" | "isPlaying">> = {};
	if (data.isPlaying !== undefined && data.isPlaying !== null) {
		update.isPlaying = data.isPlaying;
		current.emitPlayerState({ isPlaying: data.isPlaying });
	}
	if (data.time !== undefined && data.time !== null) {
		update.time = data.time;
	}
	if (Object.keys(update).length > 0) {
		current.update(update);
	}
	if (data.time === 0 && current.isPlaying) {
		setDiscordRPC();
	}
});

let lastPlayingKey = "";

player.player?.on("playing", async (data) => {
	if (!data) return;

	let id = data.split(`${YTB_TRACK_START}`)[1];
	let isYoutube = true;
	if (!id) {
		id = data;
		isYoutube = false;
	}
	// A-B repeat belongs to the track it was set on: drop it as soon as a
	// different file starts (auto-advance, repeat-all wrap, queue refill).
	// Recovery reloads of the same file keep their loop.
	const playingKey = `${isYoutube ? "y" : "l"}:${id}`;
	if (playingKey !== lastPlayingKey) {
		lastPlayingKey = playingKey;
		current.clearAbLoop();
	}
	let track = getTracks([id])[0] ?? null;
	if (track === null) {
		discordRPC.instance?.clearMusic();
		return;
	}
	let tempThumbnail = track.thumbnail;
	if (!isYoutube) {
		if (track.youtubeTrackId) {
			const ytTrack = getTracks([track.youtubeTrackId])[0];
			if (ytTrack?.thumbnail) {
				tempThumbnail = ytTrack.thumbnail;
			}
		} else if (track.youtubeTrackId === null || track.youtubeTrackId === undefined) {
			try {
				const ytSearch = await player.youtubeDataAPI.search(track.name, MusicType.Track) ?? { tracks: [] };
				if (ytSearch.tracks.length > 0) {
					const matched = ytSearch.tracks[0];
					writeTracks([matched]);
					writeTracks([{ ...track, youtubeTrackId: matched.id }]);
					tempThumbnail = matched.thumbnail;
				} else {
					writeTracks([{ ...track, youtubeTrackId: "" }]);
				}
			} catch (e) {
				writeLogs([{ type: "error", message: `YouTube search for local track failed: ${e instanceof Error ? e.message : String(e)}` }]);
			}
		}
	}

	writeLogs([{
		type: "info",
		message: JSON.stringify(track)
	}])
	if (!formatArtists(track.artist) && isYoutube) {
		markTracksDeleted([track.id]);
		const refetched = await player.youtubeDataAPI.refetchTrack(track.id);
		if (refetched) track = refetched;
	}
	const currentPlaying = {
		source: isYoutube ? MusicSource.Youtube : MusicSource.Local,
		title: track.name,
		thumbnail: tempThumbnail,
		artist: formatArtists(track.artist),
		artistId: track.artist?.[0]?.id ?? "",
		duration: track.duration,
		id: track.id,
	};
	writeUserData("currentPlaying", currentPlaying);
		const playingId = isYoutube ? currentPlaying.id : getHash(currentPlaying.id);
		const history = (getUserData("playedTrack") ?? []) as string[];
		if (history[history.length - 1] !== playingId) {
			writeUserData("playedTrack", recordPlayed(playingId));
		}
		queueManager.consumeManual(playingId);
	notifyHomeChanged();
	player.player?.updateSMTC();
	emitToFrontend("currentTrackChanged", {
		...currentPlaying,
		id: isYoutube ? currentPlaying.id : getHash(currentPlaying.id),
	});
	await queueManager.syncPreload();
	queueManager.emitQueue(emitToFrontend);
	setDiscordRPC();
});

player.player?.on("queue", async (data: { filename: string; playing: boolean }[]) => {
	try {
		await queueManager.refillQueue(data, emitToFrontend);
		await queueManager.refillContext(emitToFrontend);
	} catch (error) {
		emitError(error);
	}
});

player.player?.on("duration-update", (duration) => {
	current.updateDuration(duration);
});

player.player?.on("is-live", (isLived) => {
	current.updateIsLived(isLived);
});

player.player?.on("loading", (data) => {
	writeUserData("isLoading", data);
	current.emitPlayerState({ isLoading: data });
});

const playTrackId = async (entry: string): Promise<boolean> => {
	const [source, type, id] = entry.split(":");
	if (!source || !id) return false;
	writeUserData("nextfrom", `${source}:${type}:${id}`);
	const currentPlaying = getUserData("currentPlaying");
	if (currentPlaying?.id) queueManager.addToQueue(`${currentPlaying.source}:${MusicType.Track}:${currentPlaying.id}`);
	writeUserData("currentPlaying", { ...(currentPlaying ?? {}), source: source as MusicSource, id, title: "", thumbnail: "", artist: "", artistId: "" });
	await play();
	return true;
};

player.player?.on("ended", async () => {
	const repeat = getUserData("repeat");
	const manualEmpty = queueManager.getManualQueue().length === 0;
	const cur = getUserData("currentPlaying");
	if ((repeat === Repeat.One || repeat === Repeat.All) && manualEmpty) {
		const nextfrom = (getUserData("nextfrom") ?? "") as string;
		const isLone = !nextfrom || nextfrom.split(":")[1] === MusicType.Track;
		if (!isLone) {
			await queueManager.rebuildContext(nextfrom, "", { excludeLastId: cur?.id ?? "" });
			await queueManager.syncPreload();
			const first = queueManager.getContextQueue()[0];
			if (first && (await playTrackId(first))) return;
		} else if (cur?.id) {
			// Lone track / no context: behave like Repeat.One.
			writeUserData("currentPlaying", cur);
			await play();
			return;
		}
	}
	current.isPlaying = false;
	current.emitPlayerState({ isPlaying: false });
	discordRPC.instance?.clearMusic();
});

player.player?.on("ready", () => {
	resolveMpvReady();
	current.emitPlayerState({ isLoading: false });
});

// --- Discord Init (before RPC so context sees value) ---
if (isDiscord && String(DiscordClientId).length > 0) {
	const DiscordModule = await import("./discord/index.ts");
	discordRPC.instance = new DiscordModule.default(String(DiscordClientId));
	discordRPC.instance.onReady = () => setDiscordRPC();
	await discordRPC.instance.connectWithRetry();
}

// --- RPC ---
let handlers: any;
try {
	handlers = createRpcHandlers({
		player,
		queueManager,
		current,
		isLocal: isLocal ?? false,
		isDiscord: isDiscord ?? false,
		DiscordClientId,
		discordRPC,
		emitToFrontend,
		emitError,
		play,
		setDiscordRPC,
	});
} catch (e) {
	startupError(`Failed to create RPC handlers: ${e instanceof Error ? e.message : String(e)}`);
}

// Warm YouTube InnerTube session during boot so first Home Feed request doesn't
// block on resolveApiKey() + fetchConfig() (200–500ms). Fire-and-forget:
// failures are non-fatal; the session will retry on first real API call.
void ytSession.ensure().catch(() => {});

// --- Cleanup local-only resources ---
if (!isLocal) {
	writeUserDatas({
		folder: "",
		downloadQueue: [],
	});
}

// --- Server (lock check + WebSocket RPC) ---
const host = getLocalIPv4();
const port = appArgs.port ?? appPort ?? 12345;

if (!appArgs.noLock) {
	try {
		const response = await fetch(`http://${host}:${port}`, { signal: AbortSignal.timeout(100) });
		if (response.ok) {
			writeLogs([{
				type: "error",
				message: `Error on sending tick to http://${host}:${port}\n${response.statusText}`,
			}]);
			process.exit(42);
		}
	} catch {
		// port free, bind below
	}
}

rpcServer = new RpcWsServer(handlers, {
	onTick: () => {
		rpcServer?.broadcast("open-app", null);
	},
	onFirstClient: () => {
		if (isFirstLoad) {
			isFirstLoad = false;
			play();
		}
	},
});

try {
	rpcServer.start(host, port);
} catch (e) {
	startupError(`Failed to start server: ${e instanceof Error ? e.message : String(e)}`);
}

const endpointLine = `KUUMO_WS=ws://${rpcServer.hostname}:${rpcServer.port}/ws`;
process.stdout.write(endpointLine + "\n");
writeLogs([{ type: "info", source: "backend", message: endpointLine }]);
