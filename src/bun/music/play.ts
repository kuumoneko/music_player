import EventEmitter from "node:events";
import { dlopen, read, CString } from "bun:ffi";
import { writeLogs, getUserData, markTracksDeleted } from "../db";

import { Repeat, SleepMode } from "../../shared/types.ts";
import { resolve } from "node:path";
import { INNERTUBE_USER_AGENT } from "../../shared/constants.ts";
import { isPermanentUnavailable } from "../lib/unavailable.ts";
import { getNetworkState, reportNetworkFailure, reportNetworkSuccess, waitForNetworkRestored } from "../lib/network.ts";
import { MediaProxy } from "./media-proxy.ts";

/** Total wall-clock budget for a single playback recovery loop. */
const RECOVERY_WINDOW_MS = 60_000;
/** Exponential backoff between recovery attempts (1s -> 2s -> 4s -> 8s). */
const RECOVERY_DELAYS = [1_000, 2_000, 4_000, 8_000];
const RECOVERY_MAX_ATTEMPTS = 8;

const MPV_EVENT_SHUTDOWN = 1;
const MPV_EVENT_START_FILE = 6;
const MPV_EVENT_END_FILE = 7;
const MPV_EVENT_FILE_LOADED = 8;
const MPV_EVENT_PLAYBACK_RESTART = 11;
const MPV_EVENT_PROPERTY_CHANGE = 22;

const MPV_FORMAT_NONE = 0;
const MPV_FORMAT_STRING = 1;
const MPV_FORMAT_FLAG = 2;
const MPV_FORMAT_DOUBLE = 4;

type Pointer = any;

const S = (s: string) => Buffer.from(s + "\0");

export default class Play extends EventEmitter {
    private handle: Pointer = 0;
    private symbols: any = null;
    private appPath: string;
    private sleep: SleepMode = SleepMode.no;
    private timer: NodeJS.Timeout | undefined;
    private eventTimer: NodeJS.Timeout | undefined;
    private timePosTimer: NodeJS.Timeout | undefined;
    public isReady: boolean = false;
    public lastInitError: string | null = null;
    private isFirstLoad: boolean = true;
    private isRepeat: boolean = false;
    private isPlaying: boolean = false;
    public resolveYoutubeUrl?: (videoId: string) => Promise<{ url: string | null; error?: string } | null>;
    /** Called by the media-proxy on mid-stream 403 to force-refresh with a fresh PO-token. */
    public refreshYoutubeUrl?: (videoId: string) => Promise<{ url: string | null; error?: string } | null>;
    private playlistUrls: string[] = [];
    private playlistIndex: number = 0;
    private loadedUrl: string = "";
    private isLiveStream: boolean = false;
    private fadeTimer: NodeJS.Timeout | null = null;
    private fadeSeq = 0;
    private fadeResolve: (() => void) | null = null;
    private fadeDelayTimer: NodeJS.Timeout | null = null;
    private suppressEndFile: boolean = false;
    private lastTimePos: number = 0;
    private abLoopEnd: number | null = null;
    private pendingSeek: number | null = null;
    private pendingResume: boolean = false;
    private isLoadingFile: boolean = false;
    private pendingPauseIntent: boolean | null = null;
    private loadToken: number = 0;
    private expectedLoadPath: string | null = null;
    public recoveryActive: boolean = false;
    private recoveryWake: (() => void) | null = null;
    private recoveryTimer: NodeJS.Timeout | null = null;
    public recoveryToken: number = 0;
    public pendingSeekToken: number | null = null;
    private recoveryGuardToken: number = 0;
    /** Monotonically increasing counter for each new track load — used by the proxy to skip stale re-resolution. */
    private proxyGeneration = 0;
    private lastAppliedLoadToken: number = 0;
    private readonly mediaProxy = new MediaProxy();
    /** videoId whose stream was cut off by YouTube's anonymous preview cap. */
    private previewLimitedVideo: string | null = null;

    constructor(appPath: string) {
        super();
        this.appPath = appPath;
        this.sleep = SleepMode.no;
    }

    initialize() {
        this.init();
    }

    private init() {
        try {
            const lib = dlopen(resolve(this.appPath, "libmpv.dll"), {
                mpv_create: { args: [], returns: "pointer" },
                mpv_initialize: { args: ["pointer"], returns: "int" },
                mpv_set_option_string: { args: ["pointer", "cstring", "cstring"], returns: "int" },
                mpv_command_string: { args: ["pointer", "cstring"], returns: "int" },
                mpv_get_property_string: { args: ["pointer", "cstring"], returns: "pointer" },
                mpv_set_property_string: { args: ["pointer", "cstring", "cstring"], returns: "int" },
                mpv_observe_property: { args: ["pointer", "u64", "cstring", "int"], returns: "int" },
                mpv_wait_event: { args: ["pointer", "double"], returns: "pointer" },
                mpv_terminate_destroy: { args: ["pointer"], returns: "void" },
                mpv_free: { args: ["pointer"], returns: "void" },
                mpv_error_string: { args: ["int"], returns: "pointer" },
                mpv_free_node_contents: { args: ["pointer"], returns: "void" },
            });
            this.symbols = lib.symbols;

            const rawHandle = this.symbols.mpv_create();
            if (!rawHandle || rawHandle === 0) {
                throw new Error("mpv_create returned null");
            }
            this.handle = rawHandle;

            const opts: [string, string][] = [
                ["vo", "null"],
                ["ao", "wasapi"],
                ["cache", "yes"],
                ["cache-pause", "yes"],
                ["demuxer-readahead-secs", "2"],
                ["demuxer-max-bytes", "4194304"],
                ["keepaspect", "no"],
                ["referrer", "https://www.youtube.com/"],
                ["user-agent", INNERTUBE_USER_AGENT],
                // P3 network resilience: give slow/again-failing streams time to recover.
                ["network-timeout", "15"],
                ["stream-lavf-o", "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=5"],
            ];
            for (const [k, v] of opts) {
                try {
                    const r = this.symbols.mpv_set_option_string(this.handle, S(k), S(v));
                    if (r < 0) {
                        writeLogs([{ type: "error", message: `mpv option rejected (${k}=${v}): ${this.mpvError(r)}` }]);
                    }
                } catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    writeLogs([{ type: "error", message: `mpv option rejected (${k}=${v}): ${message}` }]);
                }
            }

            const initErr = this.symbols.mpv_initialize(this.handle);
            if (initErr < 0) throw new Error(`mpv_initialize: ${this.mpvError(initErr)}`);

            this.setVolume(0);

            this.symbols.mpv_observe_property(this.handle, BigInt(1), S("duration"), MPV_FORMAT_DOUBLE);
            this.symbols.mpv_observe_property(this.handle, BigInt(2), S("pause"), MPV_FORMAT_FLAG);
            this.symbols.mpv_observe_property(this.handle, BigInt(3), S("path"), MPV_FORMAT_STRING);
            this.symbols.mpv_observe_property(this.handle, BigInt(4), S("stream-live"), MPV_FORMAT_FLAG);

            this.startEventLoop();
            this.startTimePolling();

            const savedRepeat = getUserData("repeat");
            if (savedRepeat === Repeat.One) {
                this.setRepeat(true);
            }

            const eqEnabled = getUserData("equalizerEnabled") ?? true;
            const eqBands = getUserData("equalizerBands") ?? [];
            this.setEqualizer(eqEnabled ? eqBands : []);

            this.isReady = true;
            void this.ensureMediaProxy();
            this.emit("ready");
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            this.lastInitError = message;
            this.isReady = false;
            writeLogs([{ type: "error", message: `Libmpv init failed: ${message}` }]);
            this.emit("error", { error: message });
        }
    }

    private startEventLoop() {
        const poll = () => {
            if (!this.isReady || !this.symbols) return;
            try {
                const eventPtr = this.symbols!.mpv_wait_event(this.handle, 0);
                if (eventPtr && eventPtr !== 0) {
                    this.processEvent(eventPtr);
                }
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                writeLogs([{ type: "error", message: `Event loop: ${message}` }]);
            }
            this.eventTimer = setTimeout(poll, 50);
        };
        this.eventTimer = setTimeout(poll, 50);
    }

    private startTimePolling() {
        this.timePosTimer = setInterval(() => {
            if (!this.isReady || !this.symbols || this.lastInitError) return;
            // While a file is loading, mpv still reports the previous file's
            // time-pos; do not poll, do not touch lastTimePos, do not emit.
            if (this.isLoadingFile) return;
            try {
                const strPtr: Pointer = this.symbols.mpv_get_property_string(this.handle, S("time-pos"));
                if (strPtr && strPtr !== 0) {
                    const time = parseFloat(new CString(strPtr).toString());
                    this.symbols.mpv_free(strPtr);
                    if (!isNaN(time)) {
                        this.lastTimePos = time;
                        this.setPlaybackState(this.isPlaying, { time, token: this.loadToken });
                        // mpv owns the loop, but recover from any seek/reload that
                        // lands past it so the state can never drift out of sync.
                        if (this.abLoopEnd !== null && time > this.abLoopEnd + 0.5) {
                            this.clearAbLoop();
                            this.emit("ab-loop-cleared");
                        }
                    }
                }
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                writeLogs([{ type: "error", message: `Time polling failed: ${message}` }]);
            }
        }, 250);
    }

    private processEvent(eventPtr: Pointer) {
        const eventId = read.i32(eventPtr, 0);
        const data: Pointer = read.ptr(eventPtr, 16);
        switch (eventId) {
            case MPV_EVENT_PROPERTY_CHANGE:
                if (data) this.handlePropertyChange(data);
                break;
            case MPV_EVENT_START_FILE:
                this.isLoadingFile = true;
                this.emit("loading", true);
                break;
            case MPV_EVENT_FILE_LOADED:
                this.handleFileLoaded();
                break;
            case MPV_EVENT_END_FILE:
                this.handleEndFile(data);
                break;
            case MPV_EVENT_PLAYBACK_RESTART:
                if (this.isRepeat) this.emit("change-playState", { time: 0 });
                break;
            case MPV_EVENT_SHUTDOWN:
                this.isReady = false;
                break;
        }
    }

    private handlePropertyChange(propPtr: Pointer) {
        if (!propPtr) return;
        const namePtr: Pointer = read.ptr(propPtr, 0);
        if (!namePtr) return;
        const name = new CString(namePtr).toString();
        const format = read.i32(propPtr, 8);
        if (format === MPV_FORMAT_NONE) return;
        const dataPtr: Pointer = read.ptr(propPtr, 16);
        if (!dataPtr) return;
        if (name === "duration" && format === MPV_FORMAT_DOUBLE) {
            const duration = read.f64(dataPtr, 0);
            if (duration > 0.5) {
                this.emit("duration-update", duration);
                this.emit("is-live", false);
                this.updateSMTC();
            } else {
                this.emit("is-live", true);
            }
        } else if (name === "pause" && format === MPV_FORMAT_FLAG) {
            const isPaused = read.i32(dataPtr, 0);
            // mpv emits pause during its own load sequence; ignore it. Explicit
            // user intent is recorded by togglePlayPause instead.
            if (this.isLoadingFile) return;
            // The helper owns isPlaying and SMTC; never pre-assign isPlaying here
            // (that would trip its no-op guard and suppress the emit).
            this.setPlaybackState(!isPaused, { token: this.loadToken });
        } else if (name === "stream-live" && format === MPV_FORMAT_FLAG) {
            const isLive = read.i32(dataPtr, 0);
            if (isLive) this.emit("is-live", true);
        } else if (name === "path" && format === MPV_FORMAT_STRING) {
            const charPtr: Pointer = read.ptr(dataPtr, 0);
            if (!charPtr) return;
            const path = new CString(charPtr).toString();
            if (path && path !== this.loadedUrl) {
                this.loadedUrl = path;
                const original = this.playlistUrls[this.playlistIndex];
                this.emit("playing", original || path);
                this.emitQueue();
                this.updateSMTC();
            }
        }
    }

    private handleFileLoaded() {
        this.suppressEndFile = false;
        // Ignore FILE_LOADED for a superseded load: mpv may still deliver the
        // old file's event after a newer loadfile has been issued.
        const expected = this.expectedLoadPath;
        let stale = false;
        if (expected) {
            const current = this.mpvString("path") ?? this.loadedUrl;
            const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
            const base = (p: string) => p.split("/").pop() ?? "";
            stale = !current || !(norm(current) === norm(expected) || base(current) === base(expected));
        }
        if (stale) {
            writeLogs([{ type: "info", message: `FILE_LOADED ignored: stale load for "${expected}"` }]);
            return;
        }
        this.isLoadingFile = false;
        this.emit("loading", false);
        if (this.pendingSeek !== null) {
            // Recovery reload: seek back to where the interruption happened and
            // restore the previous play/pause state.
            const token = this.pendingSeekToken;
            const timePos = this.pendingSeek;
            const resume = this.pendingResume;
            this.clearPendingRecovery();
            // Only a FILE_LOADED from the current recovery generation may seek
            // and restore play state; a stale event falls through to the normal
            // load path without reusing the old position or resume flag.
            if (token !== null && token === this.recoveryToken && timePos !== null) {
                const savedVolume = getUserData("volume") ?? 50;
                this.setVolume(savedVolume);
                if (timePos > 0.5) this.command("seek", String(timePos), "absolute");
                this.symbols?.mpv_set_property_string(this.handle, S("pause"), S(resume ? "no" : "yes"));
                this.setPlaybackState(resume, { time: timePos, token: this.loadToken });
                this.lastTimePos = timePos;
                this.isFirstLoad = false;
                setTimeout(() => this.emitDuration(), 500);
                return;
            }
        }
        if (this.isFirstLoad) {
            this.isFirstLoad = false;
            if (this.isLiveStream) {
                const savedVolume = getUserData("volume") ?? 50;
                this.setVolume(savedVolume);
                this.command("set", "pause", "no");
            } else {
                const shouldPause = this.pendingPauseIntent;
                this.pendingPauseIntent = null;
                if (shouldPause !== null) {
                    this.command("set", "pause", shouldPause ? "yes" : "no");
                    this.setPlaybackState(!shouldPause, { token: this.loadToken, force: true });
                } else {
                    this.command("set", "pause", "yes");
                    this.command("seek", "0", "absolute");
                    const savedVolume = getUserData("volume") ?? 50;
                    this.setVolume(savedVolume);
                }
            }
        } else {
            const savedVolume = getUserData("volume") ?? 50;
            const shouldPause = this.pendingPauseIntent;
            this.pendingPauseIntent = null;
            this.symbols?.mpv_set_property_string(this.handle, S("volume"), S("0"));
            this.command("set", "pause", shouldPause ? "yes" : "no");
            this.setPlaybackState(!shouldPause, { token: this.loadToken, force: true });
            if (!shouldPause) {
                this.scheduleFade(0, savedVolume, 450, 50);
            }
        }
        setTimeout(() => this.emitDuration(), 500);
    }

    private emitDuration() {
        if (!this.symbols) return;
        try {
            const durPtr: Pointer = this.symbols.mpv_get_property_string(this.handle, S("duration"));
            const livePtr: Pointer = this.symbols.mpv_get_property_string(this.handle, S("stream-live"));
            let isLive = false;
            if (livePtr && livePtr !== 0) {
                isLive = new CString(livePtr).toString() === "yes";
                this.symbols.mpv_free(livePtr);
            }
            if (durPtr && durPtr !== 0) {
                const duration = parseFloat(new CString(durPtr).toString());
                this.symbols.mpv_free(durPtr);
                if (isLive || this.isLiveStream) {
                    this.emit("is-live", true);
                    return;
                }
                if (!isNaN(duration) && duration > 0.5) {
                    this.emit("duration-update", duration);
                    this.emit("is-live", false);
                    this.updateSMTC();
                }
            } else if (isLive || this.isLiveStream) {
                this.emit("is-live", true);
            }
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `Duration emit failed: ${message}` }]);
        }
    }

    private handleEndFile(data: Pointer) {
        let reason = -1;
        let errorCode = 0;
        if (data && data !== 0) {
            reason = read.i32(data, 0);
            errorCode = read.i32(data, 4);
        }
        writeLogs([{ type: "info", message: `mpv end-file: reason=${reason} errorCode=${errorCode}` }]);
        if (this.suppressEndFile) {
            // The file was killed by our own stop/replace in play() — not a
            // natural end. Ignore it so the queue never sees a fake "ended".
            this.suppressEndFile = false;
            return;
        }
        if (reason === 4) {
            const errorName = this.mpvError(errorCode);
            writeLogs([{ type: "error", message: `mpv file load error: ${errorName}` }]);
            const videoId = this.isYouTubeUrl(this.playlistUrls[this.playlistIndex] ?? "");
            if (videoId && videoId === this.previewLimitedVideo) {
                // The proxy already reported the preview cap; do not treat this
                // end-file as a transient network error and loop recovery.
                this.previewLimitedVideo = null;
                this.setPlaybackState(false, { token: this.loadToken });
                return;
            }
            if (videoId && this.isTransientPlaybackError(errorCode, errorName)) {
                // Network drop or an expired 403 stream URL mid-playback:
                // recover transparently instead of signalling "ended".
                reportNetworkFailure();
                const timePos = this.lastTimePos;
                const wasPlaying = this.isPlaying;
                writeLogs([{ type: "info", message: `mpv end-file: transient failure for ${videoId} at ${timePos.toFixed(1)}s — recovering` }]);
                void this.recoverPlayback(videoId, timePos, wasPlaying, errorName);
                return;
            }
            if (videoId) {
                // Permanent load failure — let the app skip and clean up.
                this.setPlaybackState(false, { token: this.loadToken });
                this.emit("track-error", { id: videoId, error: errorName, transient: false });
                return;
            }
        }
        if (!this.isRepeat) {
            this.playlistIndex = Math.min(this.playlistIndex + 1, this.playlistUrls.length - 1);
        }
        if (this.sleep === SleepMode.eot) {
            this.sleep = SleepMode.no;
            this.isRepeat = false;
            this.playlistUrls = [];
            this.playlistIndex = 0;
            this.suppressEndFile = true;
            this.command("stop");
            this.pendingPauseIntent = null;
            this.setPlaybackState(false, { time: 0, token: this.loadToken, force: true });
            return;
        }
        if (!this.isRepeat && this.playlistIndex >= this.playlistUrls.length - 1) {
            this.loadedUrl = "";
            this.pendingPauseIntent = null;
            this.setPlaybackState(false, { time: 0, token: this.loadToken, force: true });
            this.emit("ended");
        }
    }

    /**
     * Distinguish transient stream/network failures (worth recovering) from
     * permanent track unavailability.
     */
    private isTransientPlaybackError(errorCode: number, errorName: string): boolean {
        const text = errorName.toLowerCase();
        if (/network|timed? ?out|timeout|connection|reset|refused|unreachable|temporar|ssl|tls|dns|eof|403|404|410|5\d\d/.test(text)) {
            return true;
        }
        // mpv: -10 property unavailable, -13 loading failed, -16 nothing to play, -20 generic.
        return errorCode === -10 || errorCode === -13 || errorCode === -16 || errorCode === -20;
    }

    private clearPendingRecovery(): void {
        this.pendingSeek = null;
        this.pendingSeekToken = null;
        this.pendingResume = false;
    }

    private cancelFade(): void {
        this.fadeSeq++;
        if (this.fadeTimer) {
            clearTimeout(this.fadeTimer);
            this.fadeTimer = null;
        }
        if (this.fadeDelayTimer) {
            clearTimeout(this.fadeDelayTimer);
            this.fadeDelayTimer = null;
        }
        if (this.fadeResolve) {
            this.fadeResolve();
            this.fadeResolve = null;
        }
    }

    private scheduleFade(from: number, to: number, duration: number, delayMs: number): void {
        if (this.fadeDelayTimer) {
            clearTimeout(this.fadeDelayTimer);
            this.fadeDelayTimer = null;
        }
        if (delayMs <= 0) {
            void this.fadeVolume(from, to, duration);
            return;
        }
        this.fadeDelayTimer = setTimeout(() => {
            this.fadeDelayTimer = null;
            void this.fadeVolume(from, to, duration);
        }, delayMs);
    }

    private cancelRecovery(reason: string) {
        const hadWork =
            this.recoveryActive ||
            this.recoveryWake !== null ||
            this.recoveryTimer !== null ||
            this.pendingSeek !== null ||
            this.pendingSeekToken !== null;
        this.recoveryToken++;
        this.recoveryActive = false;
        this.clearPendingRecovery();
        const wake = this.recoveryWake;
        this.recoveryWake = null;
        if (this.recoveryTimer) {
            clearTimeout(this.recoveryTimer);
            this.recoveryTimer = null;
        }
        if (hadWork) {
            writeLogs([{ type: "info", message: `play: playback recovery cancelled (${reason})` }]);
        }
        wake?.();
    }

    private waitRecovery(ms: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const finish = () => {
                if (this.recoveryWake === finish) this.recoveryWake = null;
                if (this.recoveryTimer) {
                    clearTimeout(this.recoveryTimer);
                    this.recoveryTimer = null;
                }
                resolve();
            };
            this.recoveryWake = finish;
            this.recoveryTimer = setTimeout(finish, Math.max(0, ms));
        });
    }

    /**
     * Re-resolve a fresh stream URL, reload it, then let handleFileLoaded seek
     * back and restore the play state. Backs off exponentially and gives up
     * after RECOVERY_WINDOW_MS, emitting `track-error` with the transient flag.
     */
    private async recoverPlayback(videoId: string, startPos: number, wasPlaying: boolean, firstError: string) {
        this.cancelRecovery("restarted");
        const token = ++this.recoveryToken;
        // Capture a guard token so that a concurrent play() can invalidate this
        // recovery before it does any I/O.
        const guard = ++this.recoveryGuardToken;
        this.recoveryActive = true;
        const deadline = Date.now() + RECOVERY_WINDOW_MS;
        let attempt = 0;
        let lastError = firstError;

        while (this.recoveryToken === token && Date.now() < deadline) {
            const delayMs = RECOVERY_DELAYS[Math.min(attempt, RECOVERY_DELAYS.length - 1)];
            attempt++;
            if (attempt > RECOVERY_MAX_ATTEMPTS) break;

            const info = { id: videoId, attempt, error: lastError, time: startPos };
            this.emit("player-retrying", info);
            this.emit("network-retry", { ...info, delayMs });
            writeLogs([{ type: "info", message: `play: retry ${attempt}/${RECOVERY_MAX_ATTEMPTS} for ${videoId} in ${delayMs}ms (${lastError})` }]);

            if (getNetworkState() === "offline") {
                // Park until the network monitor says we are back, so attempts
                // are not wasted on guaranteed failures.
                const remaining = Math.max(0, deadline - Date.now());
                await waitForNetworkRestored({ timeoutMs: remaining });
                if (this.recoveryGuardToken !== guard) return;
            } else {
                await this.waitRecovery(delayMs);
                if (this.recoveryGuardToken !== guard) return;
            }
            if (this.recoveryToken !== token) return;

            let url: string | null = null;
            try {
                const result = await this.resolveYoutubeUrl?.(videoId);
                if (this.recoveryGuardToken !== guard) return;
                url = result?.url ?? null;
                if (!url) lastError = result?.error || "resolve returned no url";
            } catch (e) {
                lastError = e instanceof Error ? e.message : String(e);
            }
            if (this.recoveryToken !== token) return;

            if (!url) {
                if (isPermanentUnavailable(lastError)) {
                    break;
                }
                continue;
            }

            this.pendingSeek = startPos;
            this.pendingResume = wasPlaying;
            this.pendingSeekToken = token;
            this.suppressEndFile = true;
            this.command("stop");
            const loadUrl = this.proxyMediaUrl(url, videoId);
            const ret = this.symbols
                ? this.symbols.mpv_command_string(this.handle, S(`loadfile "${loadUrl.replace(/\\/g, "/")}" replace`))
                : -1;
            if (ret < 0) {
                lastError = this.symbols ? this.mpvError(ret) : "mpv unavailable";
                this.clearPendingRecovery();
                writeLogs([{ type: "error", message: `play: recovery loadfile failed: ${lastError}` }]);
                continue;
            }

            reportNetworkSuccess();
            this.recoveryActive = false;
            writeLogs([{ type: "info", message: `play: recovered ${videoId} after ${attempt} attempt(s) at ${startPos.toFixed(1)}s` }]);
            this.emit("network-restored", { id: videoId, attempt, time: startPos, recovered: true });
            void this.reappendRemaining(token);
            return;
        }

        if (this.recoveryToken !== token) return;
        this.recoveryActive = false;
        this.clearPendingRecovery();
        writeLogs([{ type: "error", message: `play: recovery exhausted for ${videoId}: ${lastError}` }]);
        this.emit("track-error", { id: videoId, error: lastError, transient: false });
    }

    /**
     * mpv's playlist was replaced by the recovery load, so re-append the
     * upcoming entries (resolved best-effort) to keep auto-advance working.
     */
    private async reappendRemaining(token: number) {
        if (!this.symbols || !this.handle) return;
        const remaining = this.playlistUrls.slice(this.playlistIndex + 1, this.playlistIndex + 11);
        for (const original of remaining) {
            if (this.recoveryToken !== token) return;
            const videoId = this.isYouTubeUrl(original);
            let url = original;
            if (videoId) {
                try {
                    const result = await this.resolveYoutubeUrl?.(videoId);
                    if (!result?.url) continue;
                    url = this.proxyMediaUrl(result.url, videoId);
                } catch {
                    continue;
                }
            }
            if (this.recoveryToken !== token) return;
            this.symbols?.mpv_command_string(this.handle, S(`loadfile "${url.replace(/\\/g, "/")}" append`));
        }
    }

    private command(...args: string[]) {
        if (!this.symbols) return;
        const cmd = args.join(" ");
        this.symbols.mpv_command_string(this.handle, S(cmd));
    }

    private mpvError(code: number): string {
        if (!this.symbols) return String(code);
        const strPtr: Pointer = this.symbols.mpv_error_string(code);
        if (strPtr && strPtr !== 0) {
            return new CString(strPtr).toString();
        }
        return String(code);
    }

    private isYouTubeUrl(url: string): string | null {
        try {
            const parsed = new URL(url);
            const isYT = parsed.hostname.includes("youtube.com") || parsed.hostname.includes("youtu.be");
            if (!isYT) return null;
            return parsed.searchParams.get("v") || parsed.pathname.split("/").pop() || null;
        } catch {
            return null;
        }
    }

    /**
     * Start the loopback media proxy lazily. It rewrites googlevideo "rqh=1"
     * URLs into bounded-range streams that libmpv can actually consume.
     */
    private async ensureMediaProxy(): Promise<void> {
        // Refresh the resolver on every call: `resolveYoutubeUrl` is assigned by
        // the Player after this class is constructed, so the first (ready-time)
        // call may observe it as undefined.
        this.mediaProxy.setResolver((videoId) => this.resolveYoutubeUrl?.(videoId) ?? Promise.resolve(null));
        this.mediaProxy.setRefreshHandler((videoId) => this.refreshYoutubeUrl?.(videoId) ?? Promise.resolve(null));
        this.mediaProxy.setEventHandler((event) => {
            if (event.kind === "preview-limit") {
                this.previewLimitedVideo = event.videoId;
                writeLogs([{ type: "error", message: `play: preview limit reached for ${event.videoId ?? "track"} — YouTube needs a PO token or signed-in cookies` }]);
                this.emit("track-error", {
                    id: event.videoId ?? (this.playlistUrls[this.playlistIndex] ?? "track"),
                    error: "YouTube only served a preview — paste your YouTube cookies in Settings to play the full track",
                    transient: false,
                });
                return;
            }
            writeLogs([{ type: "error", message: `media-proxy: ${event.message}${event.videoId ? ` (${event.videoId})` : ""}` }]);
        });
        if (this.mediaProxy.listening) return;
        try {
            const port = await this.mediaProxy.start();
            writeLogs([{ type: "info", message: `play: media proxy listening on 127.0.0.1:${port}` }]);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `play: media proxy failed to start: ${message}` }]);
        }
    }

    /** Wrap a resolved stream URL in the proxy when needed; passthrough otherwise. */
    private proxyMediaUrl(url: string, videoId: string | null): string {
        return this.mediaProxy.register(url, videoId, this.proxyGeneration);
    }

    async play(urlOrPath: string, _title?: string, _thumbnail?: string) {
        this.cancelRecovery("play");
        this.previewLimitedVideo = null;
        // Invalidate any in-flight recovery so it does not interfere with the
        // fresh load we are about to start.
        ++this.recoveryGuardToken;
        this.clearPendingRecovery();
        this.cancelFade();
        // Bump the proxy generation — stale proxy entries skip re-resolution on
        // mid-stream 403 when a new track is loading.
        const gen = ++this.proxyGeneration;
        this.mediaProxy.setActiveGeneration(gen);
        // Unregister the previous track's loopback entry before overwriting it.
        const prevLoaded = this.loadedUrl;
        this.mediaProxy.unregister(prevLoaded);
        if (!this.symbols || !this.handle) {
            writeLogs([{ type: "error", message: `play: mpv not initialized, cannot play ${urlOrPath}` }]);
            this.emit("track-error", { id: _title || urlOrPath, error: "mpv not initialized", transient: false });
            return;
        }
        this.playlistUrls = [urlOrPath];
        this.playlistIndex = 0;
        this.isLiveStream = false;
        const videoId = this.isYouTubeUrl(urlOrPath);
        if (videoId) {
            const result = await this.resolveYoutubeUrl?.(videoId);
            const directUrl = result?.url ?? null;
            if (directUrl) {
                await this.ensureMediaProxy();
                urlOrPath = this.proxyMediaUrl(directUrl, videoId);
                this.isLiveStream = directUrl.includes(".m3u8") || directUrl.includes("/manifest/");
                writeLogs([{ type: "info", message: `play: resolved ${videoId} to ${this.isLiveStream ? "HLS/manifest" : "audio"} URL` }]);
            } else {
                const reason = result?.error || "This video is unavailable";
                const botHint = /bot/i.test(reason) ? " - paste your YouTube cookies in Settings" : "";
                writeLogs([{ type: "error", message: `play: resolveUrl returned null for ${videoId}: ${reason}` }]);
                this.emit("track-error", { id: videoId, error: `${reason}${botHint}`, transient: false });
                this.emit("loading", false);
                return;
            }
        }
        writeLogs([{ type: "info", message: `play: urlOrPath = "${urlOrPath}"` }]);
        if (!videoId) {
            const exists = await Bun.file(urlOrPath).exists();
            if (!exists) {
                writeLogs([{ type: "error", message: `File not found: ${urlOrPath}` }]);
                this.emit("track-error", { id: _title || urlOrPath, error: "File not found", transient: false });
                return;
            }
        }
        this.suppressEndFile = true;
        const escaped = urlOrPath.replace(/\\/g, "/");
        // Begin a fresh load generation: any FILE_LOADED for a superseded file is ignored.
        this.loadToken++;
        const token = this.loadToken;
        this.isLoadingFile = true;
        this.expectedLoadPath = escaped;
        this.lastTimePos = 0;
        this.pendingPauseIntent = null;
        this.command("stop");
        writeLogs([{ type: "info", message: `play: loadfile "${escaped}" replace (loadToken ${token})` }]);
        const loadCmd = `loadfile "${escaped}" replace`;
        const ret = this.symbols!.mpv_command_string(this.handle, S(loadCmd));
        if (ret < 0) writeLogs([{ type: "error", message: `mpv loadfile failed: ${this.mpvError(ret)}` }]);
        const savedVolume = getUserData("volume") ?? 50;
        this.setVolume(savedVolume);
        this.updateSMTC();
    }

    getQueue() {
        this.emitQueue();
    }

    private emitQueue() {
        const result: { filename: string }[] = [];
        result.push({ filename: this.playlistUrls[this.playlistIndex] || "" });
        for (let i = this.playlistIndex + 1; i < this.playlistUrls.length; i++) {
            result.push({ filename: this.playlistUrls[i] });
        }
        this.emit("queue", result);
    }

    /** URLs currently queued after the playing entry (0 or 1 with the preload model). */
    preloadUrls(): string[] {
        return this.playlistUrls.slice(this.playlistIndex + 1);
    }

    /**
     * Drop every not-yet-played entry after the current one. `index 0` (the
     * playing file) is never touched, so `loadToken`/`expectedLoadPath` stay valid.
     */
    private clearTail() {
        const keep = Math.max(this.playlistIndex + 1, 0);
        if (this.playlistUrls.length > keep) {
            this.playlistUrls = this.playlistUrls.slice(0, keep);
        }
        if (!this.symbols || !this.handle) return;
        const count = this.mpvNumber("playlist-count");
        const pos = this.mpvNumber("playlist-pos");
        if (count === null || pos === null) return;
        for (let i = count - 1; i > pos; i--) {
            this.symbols.mpv_command_string(this.handle, S(`playlist-remove ${i}`));
        }
        this.updateSMTC();
    }

    /**
     * Replace the single preloaded next track. `null` keeps only the playing entry.
     * Resolves YouTube URLs lazily; a resolution failure leaves no preload and lets
     * the normal "ended" -> queue path refill instead of stalling playback.
     */
    async setPreloadNext(data: { url: string; title: string; thumbnail: string } | null) {
        if (!this.symbols || !this.handle) return;
        const current = this.playlistUrls[this.playlistIndex] ?? "";
        this.clearTail();
        if (!data || data.url === current) {
            this.updateSMTC();
            return;
        }
        const resolved = await this.resolveTracks([data]);
        const slot = resolved[0];
        if (!slot) {
            this.updateSMTC();
            return;
        }
        // A newer play() may have replaced the playlist while we resolved.
        if (this.playlistUrls[this.playlistIndex] !== current) return;
        this.playlistUrls.push(slot.original);
        const ret = this.symbols.mpv_command_string(this.handle, S(`loadfile "${slot.url.replace(/\\/g, "/")}" append`));
        if (ret < 0) {
            this.playlistUrls.pop();
            writeLogs([{ type: "error", message: `setPreloadNext: append failed: ${this.mpvError(ret)}` }]);
        }
        this.updateSMTC();
    }

    clearPreloadNext() {
        this.clearTail();
    }

    setRepeat(isRepeat: boolean) {
        this.isRepeat = isRepeat;
        this.symbols?.mpv_set_property_string(this.handle, S("loop-file"), S(isRepeat ? "inf" : "no"));
    }

    setAbLoop(a: number, b: number) {
        this.abLoopEnd = b;
        this.symbols?.mpv_set_property_string(this.handle, S("ab-loop-a"), S(String(a)));
        this.symbols?.mpv_set_property_string(this.handle, S("ab-loop-b"), S(String(b)));
    }

    clearAbLoop() {
        this.abLoopEnd = null;
        this.symbols?.mpv_set_property_string(this.handle, S("ab-loop-a"), S("no"));
        this.symbols?.mpv_set_property_string(this.handle, S("ab-loop-b"), S("no"));
    }

    async addTracks(datas: { url: string; title: string; thumbnail: string }[]) {
        const next = datas[0];
        if (!next) return;
        const resolved = await this.resolveTracks([next]);
        if (resolved.length === 0) return;
        this.clearTail();
        this.playlistUrls.push(resolved[0].original);
        const ret = this.symbols?.mpv_command_string(this.handle, S(`loadfile "${resolved[0].url.replace(/\\/g, "/")}" append`));
        if (ret !== undefined && ret < 0) writeLogs([{ type: "error", message: `mpv loadfile append failed: ${this.mpvError(ret)}` }]);
        this.updateSMTC();
    }

    /**
     * Put tracks directly after the current entry instead of at the end of the playlist.
     *
     * mpv's `playlist-move <index1> <index2>` moves entry index1 to the place of entry
     * index2, and when index1 sits after index2 the moved entry lands exactly on index2.
     * After the append the new entries are the tail of the playlist, so calling
     * "move last -> pos+1" once per entry walks them in reverse and leaves them in their
     * original order right after the current track.
     */
    async insertNext(datas: { url: string; title: string; thumbnail: string }[]) {
        const resolved = await this.resolveTracks(datas);
        if (resolved.length === 0) return;
        this.trimPlaylistHead(resolved.length);

        this.playlistUrls.splice(this.playlistIndex + 1, 0, ...resolved.map(r => r.original));

        const before = this.mpvNumber("playlist-count") ?? 0;
        for (const { url } of resolved) {
            const ret = this.symbols?.mpv_command_string(this.handle, S(`loadfile "${url.replace(/\\/g, "/")}" append`));
            if (ret !== undefined && ret < 0) writeLogs([{ type: "error", message: `mpv loadfile append failed: ${this.mpvError(ret)}` }]);
        }
        const count = this.mpvNumber("playlist-count");
        const pos = this.mpvNumber("playlist-pos");
        if (count !== null && pos !== null && pos >= 0) {
            const added = count - before;
            if (added !== resolved.length) {
                writeLogs([{ type: "error", message: `insertNext: mpv accepted ${added} of ${resolved.length} entries` }]);
            }
            for (let i = 0; i < added; i++) {
                const ret = this.symbols?.mpv_command_string(this.handle, S(`playlist-move ${count - 1} ${pos + 1}`));
                if (ret !== undefined && ret < 0) writeLogs([{ type: "error", message: `mpv playlist-move failed: ${this.mpvError(ret)}` }]);
            }
        }
        this.updateSMTC();
    }

    private async resolveTracks(datas: { url: string; title: string; thumbnail: string }[]): Promise<{ url: string; original: string }[]> {
        const resolved: { url: string; original: string }[] = [];
        await Promise.all(
            datas.map(async (data) => {
                const videoId = this.isYouTubeUrl(data.url);
                if (videoId) {
                    const result = await this.resolveYoutubeUrl?.(videoId);
                    if (result?.url) {
                        resolved.push({ url: this.proxyMediaUrl(result.url, videoId), original: data.url });
                        return;
                    }
                    const reason = result?.error || "unavailable";
                    writeLogs([{ type: "error", message: `resolveTracks: failed to resolve ${videoId} (${reason}), skipping` }]);
                    if (isPermanentUnavailable(reason)) markTracksDeleted([videoId]);
                    return;
                }
                resolved.push({ url: data.url, original: data.url });
            }),
        );
        return resolved;
    }

    private trimPlaylistHead(addCount: number) {
        const MAX_PLAYLIST_URLS = 100;
        if (this.playlistUrls.length + addCount > MAX_PLAYLIST_URLS) {
            // Drop only already-consumed entries (before the current index) so
            // the app-side queue keeps matching mpv's internal playlist position.
            const overflow = this.playlistUrls.length + addCount - MAX_PLAYLIST_URLS;
            const removable = Math.min(overflow, this.playlistIndex);
            if (removable > 0) {
                this.playlistUrls.splice(0, removable);
                this.playlistIndex -= removable;
            }
        }
    }

    private mpvNumber(prop: string): number | null {
        if (!this.symbols || !this.handle) return null;
        const ptr = this.symbols.mpv_get_property_string(this.handle, S(prop));
        if (!ptr) return null;
        const raw = new CString(ptr).toString();
        this.symbols.mpv_free(ptr);
        const value = Number(raw);
        return Number.isFinite(value) ? value : null;
    }

    private mpvString(prop: string): string | null {
        if (!this.symbols || !this.handle) return null;
        const ptr = this.symbols.mpv_get_property_string(this.handle, S(prop));
        if (!ptr) return null;
        const raw = new CString(ptr).toString();
        this.symbols.mpv_free(ptr);
        return raw;
    }

    async next() {
        this.cancelRecovery("next");
        this.clearPendingRecovery();
        this.cancelFade();
        if (this.isRepeat) {
            this.setRepeat(false);
            this.symbols?.mpv_set_property_string(this.handle, S("loop-file"), S("no"));
        }
        const strPtr = this.symbols?.mpv_get_property_string(this.handle, S("volume"));
        const currentVolume = strPtr ? parseInt(new CString(strPtr).toString()) || 0 : 0;
        if (strPtr) this.symbols?.mpv_free(strPtr);
        await this.fadeVolume(currentVolume, 0, 450);
        if (this.playlistIndex >= this.playlistUrls.length - 1) {
            // No preload slot left: the app decides what comes next (manual queue,
            // context refill, or Repeat.All). Do not wrap to playlistUrls[0].
            this.seekTo(0);
            const savedVolume = getUserData("volume") ?? 50;
            this.scheduleFade(0, savedVolume, 450, 50);
            this.emit("queue-exhausted");
            return;
        }
        // Clear the expected-load path so handleFileLoaded doesn't treat the
        // playlist advance as a stale loadfile (it would otherwise skip the
        // volume restore + play logic and leave the track silent at volume 0).
        this.expectedLoadPath = null;
        this.symbols?.mpv_command_string(this.handle, S("playlist-next"));
    }

    async previous() {
        this.cancelRecovery("previous");
        this.clearPendingRecovery();
        this.cancelFade();
        const strPtr = this.symbols?.mpv_get_property_string(this.handle, S("volume"));
        const currentVolume = strPtr ? parseInt(new CString(strPtr).toString()) || 0 : 0;
        if (strPtr) this.symbols?.mpv_free(strPtr);
        await this.fadeVolume(currentVolume, 0, 450);
        if (this.playlistIndex <= 0) {
            this.seekTo(0);
            const savedVolume = getUserData("volume") ?? 50;
            this.scheduleFade(0, savedVolume, 450, 50);
        } else {
            this.playlistIndex = this.playlistIndex - 2;
            // Clear the expected-load path so handleFileLoaded doesn't treat the
            // playlist advance as a stale loadfile (it would otherwise skip the
            // volume restore + play logic and leave the track silent at volume 0).
            this.expectedLoadPath = null;
            this.symbols?.mpv_command_string(this.handle, S("playlist-prev"));
        }
    }

    async togglePlayPause(isPlay: boolean) {
        this.cancelFade();
        if (this.isLoadingFile) {
            // true = the track should end up paused once FILE_LOADED arrives.
            this.pendingPauseIntent = !isPlay;
        }
        try {
            if (isPlay) {
                const savedVolume = getUserData("volume") ?? 50;
                this.symbols?.mpv_set_property_string(this.handle, S("volume"), S("0"));
                this.symbols?.mpv_set_property_string(this.handle, S("pause"), S("no"));
                this.setPlaybackState(true, { token: this.loadToken, force: true });
                await this.fadeVolume(0, savedVolume, 500);
            } else {
                const strPtr = this.symbols?.mpv_get_property_string(this.handle, S("volume"));
                const currentVolume = strPtr ? parseInt(new CString(strPtr).toString()) || 0 : 0;
                if (strPtr) this.symbols?.mpv_free(strPtr);
                this.symbols?.mpv_set_property_string(this.handle, S("pause"), S("yes"));
                this.setPlaybackState(false, { token: this.loadToken, force: true });
                await this.fadeVolume(currentVolume, 0, 500);
                const savedVolume = getUserData("volume") ?? 50;
                this.symbols?.mpv_set_property_string(this.handle, S("volume"), S(String(savedVolume)));
            }
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `togglePlayPause error: ${message}` }]);
            this.setPlaybackState(false, { token: this.loadToken, force: true });
        }
    }

    seekTo(seconds: number) {
        this.command("seek", String(seconds), "absolute");
    }

    private fadeVolume(from: number, to: number, duration: number): Promise<void> {
        return new Promise(resolve => {
            // Cancel any existing fade to prevent conflicts
            this.cancelFade();
            
            const seq = this.fadeSeq;
            this.fadeResolve = resolve;
            
            const start = performance.now();
            const step = () => {
                // If the fade sequence has changed, stop and resolve
                if (seq !== this.fadeSeq) {
                    resolve();
                    return;
                }
                
                const elapsed = performance.now() - start;
                const progress = Math.min(elapsed / duration, 1);
                const eased = 1 - Math.pow(1 - progress, 3);
                const current = Math.round(from + (to - from) * eased);
                this.symbols?.mpv_set_property_string(this.handle, S("volume"), S(String(current)));
                
                if (progress < 1) {
                    this.fadeTimer = setTimeout(step, 16);
                } else {
                    // Only clear fadeTimer if it's still the current generation
                    if (this.fadeTimer && seq === this.fadeSeq) {
                        this.fadeTimer = null;
                    }
                    if (seq === this.fadeSeq) {
                        this.fadeResolve = null;
                    }
                    resolve();
                }
            };
            
            this.fadeTimer = setTimeout(step, 16);
        });
    }

    setVolume(value: number) {
        this.cancelFade();
        this.symbols?.mpv_set_property_string(this.handle, S("volume"), S(String(value)));
    }

    setEqualizer(bands: { freq: number; gain: number }[]) {
        if (!this.symbols) {
            writeLogs([{ type: "error", message: "setEqualizer: symbols not ready" }]);
            return;
        }
        const valid = (bands ?? []).filter(b => Number.isFinite(b.freq) && Number.isFinite(b.gain));
        const val = valid.length === 0
            ? ""
            : `lavfi=[${valid.map(b => `equalizer=f=${b.freq}:t=q:w=1:g=${b.gain}`).join(",")}]`;
        const ret = this.symbols.mpv_set_property_string(this.handle, S("af"), S(val));
        writeLogs([{
            type: ret < 0 ? "error" : "info",
            message: `setEqualizer: rc=${ret} bands=${valid.length}${val ? ` val=${val.slice(0, 120)}` : ""}`,
        }]);
    }

    setSleep(sleep: SleepMode) {
        this.sleep = sleep;
        if (this.timer) clearTimeout(this.timer);
        if (sleep === SleepMode.no) {
        } else if (sleep === SleepMode.eot) {
        } else if (sleep === SleepMode.hour) {
            this.timer = setTimeout(() => {
                this.emit("exit");
            }, 1 * 60 * 60 * 1000);
        } else {
            const time = Number(sleep.split("after ")[1]?.split(" minutes")[0]);
            if (isNaN(time) || time <= 0) return;
            this.timer = setTimeout(() => {
                this.emit("exit");
            }, time * 60 * 1000);
        }
    }

    getSleep(): SleepMode {
        return this.sleep;
    }

    private setPlaybackState(next: boolean, opts: { time?: number; token?: number; force?: boolean } = {}): void {
        if (opts.token !== undefined && opts.token < this.lastAppliedLoadToken) return;
        if (!opts.force && opts.time === undefined && next === this.isPlaying) return;
        this.isPlaying = next;
        this.lastAppliedLoadToken = opts.token ?? this.loadToken;
        this.updateSMTC(next);
        this.emit("change-playState", { isPlaying: next, ...(opts.time !== undefined ? { time: opts.time } : {}), token: opts.token ?? this.loadToken });
    }

    /**
     * Enqueue a command to be executed in sequence with other commands.
     * This ensures that commands are processed one at a time to prevent race conditions.
     */
    async enqueueCommand<T>(fn: () => T): Promise<T> {
        // For now, just execute the function directly since we don't have a complex queue system
        // In a real implementation, this would handle queuing of commands
        return fn();
    }

    public updateSMTC(isPlaying?: boolean) {
        try {
            const current = getUserData("currentPlaying");
            if (!current?.title) return;
            let playing = isPlaying;
            if (playing === undefined) {
                const strPtr = this.symbols?.mpv_get_property_string(this.handle, S("pause"));
                if (strPtr && strPtr !== 0) {
                    const paused = new CString(strPtr).toString();
                    this.symbols?.mpv_free(strPtr);
                    playing = paused !== "yes";
                }
            }
            this.emit("smtc-update", {
                title: current.title,
                artist: current.artist,
                thumbnail: current.thumbnail,
                isList: this.playlistUrls.length > 1,
                isPlaying: playing ?? false,
            });
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `SMTC update failed: ${message}` }]);
        }
    }

    public async destroy() {
        this.cancelRecovery("destroy");
        this.isReady = false;
        if (this.eventTimer) clearTimeout(this.eventTimer);
        if (this.timePosTimer) clearInterval(this.timePosTimer);
        if (this.timer) clearTimeout(this.timer);
        if (this.fadeTimer) {
            clearTimeout(this.fadeTimer);
            this.fadeTimer = null;
        }
        if (this.handle) {
            this.symbols?.mpv_terminate_destroy(this.handle);
        }
        // Clean up any remaining proxy entry so stale URLs can't be served after
        // the player is destroyed.
        this.mediaProxy.unregister(this.loadedUrl);
        this.mediaProxy.stop();
    }
}
