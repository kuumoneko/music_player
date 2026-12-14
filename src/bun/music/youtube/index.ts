import { INNERTUBE_CLIENT_VERSION, INNERTUBE_USER_AGENT, ANDROID_CLIENT_VERSION, IOS_CLIENT_VERSION } from "../../../shared/constants.ts";
import { ytSession, type YtSessionData } from "./session.ts";
import { getPoTokenProvider } from "./po-token.ts";
import { MusicType, MusicSource, Track } from "../../../shared/types.ts";
import { extractSearchContents, ensureHttps, extractSearchContinuationToken, extractSearchContinuationContents, parseSearchItems } from "./InnerTube/parser.ts";
import { writeLogs } from "../../db/index.ts";
import { withRetry } from "../../lib/retry.ts";
import { isPermanentUnavailable } from "../../lib/unavailable.ts";
import type { PoTokenPair } from "./botguard.ts";
import { decipherFormat } from "./decipher.ts";

const INNERTUBE_BASE = "https://www.youtube.com/youtubei/v1";

/** YouTube Music web client (`WEB_REMIX`). Returns direct audio URLs with PO tokens. */
const YTMUSIC_CLIENT_VERSION = "1.20250219.01.00";

/** Player request completed but produced no usable URL (retryable). */
class ResolveRejected extends Error {
    constructor(message?: string) {
        super(message ?? "resolve rejected");
        this.name = "ResolveRejected";
    }
}

/** Video is permanently unavailable — retrying cannot help. */
class PermanentResolveError extends Error {
    constructor(message?: string) {
        super(message ?? "permanently unavailable");
        this.name = "PermanentResolveError";
    }
}

const SEARCH_PARAMS: Record<string, string> = {
    [MusicType.Track]: "EgIQAQ%3D%3D",
    [MusicType.Artist]: "EgIQAg%3D%3D",
    [MusicType.Playlist]: "EgIQAw%3D%3D",
};

export interface ResolveResult {
    url: string | null;
    error?: string;
}

interface YtFormat {
    url?: string;
    bitrate?: number;
    audioChannels?: number;
    width?: number;
    cipher?: string;
    signatureCipher?: string;
}

export default class Youtube {
    /**
     * Pick the InnerTube client for this attempt.
     *
     * The PO-token path uses YTMUSIC (`WEB_REMIX`) first: it returns direct,
     * deciphered audio URLs that honour the GVS PO token, so full-length
     * playback works. `WEB`/`MWEB` are kept as fallbacks (they need
     * signature deciphering), then IOS for a last-resort preview.
     *
     * Without a token but with cookies, MWEB→WEB→IOS is used. Anonymous
     * sessions fall back to ANDROID→IOS.
     */
    private buildPlayerClient(session: YtSessionData, attempt: number, poToken?: PoTokenPair | null): Record<string, unknown> {
        const base = { hl: "en", gl: "US", visitorData: session.visitorData };
        const ios = {
            clientName: "IOS",
            clientVersion: IOS_CLIENT_VERSION,
            deviceModel: "iPhone16,2",
            osName: "iPhone",
            osVersion: "18.5.0.0",
            ...base,
        };

        // --- Token path: YTMUSIC → WEB → IOS ---
        if (poToken) {
            if (attempt === 2) {
                return { clientName: "WEB", clientVersion: session.clientVersion, platform: "DESKTOP", ...base };
            }
            if (attempt >= 3) return ios;
            return {
                clientName: "WEB_REMIX",
                clientVersion: YTMUSIC_CLIENT_VERSION,
                platform: "DESKTOP",
                ...base,
            };
        }

        // --- Cookie path (no token): MWEB → WEB → IOS ---
        if (session.cookies) {
            if (attempt === 2) {
                return { clientName: "WEB", clientVersion: session.clientVersion, platform: "DESKTOP", ...base };
            }
            if (attempt >= 3) return ios;
            return { clientName: "MWEB", clientVersion: session.clientVersion, platform: "MOBILE", ...base };
        }

        // --- Anonymous fallback: ANDROID → IOS (unchanged) ---
        if (attempt === 2) return ios;
        return {
            clientName: "ANDROID",
            clientVersion: ANDROID_CLIENT_VERSION,
            androidSdkVersion: 34,
            ...base,
        };
    }

    /**
     * Appends the GVS PO token to googlevideo URLs. Only web clients honour it;
     * native clients (IOS/ANDROID) reject the parameter.
     */
    private appendGvs(url: string, poToken: PoTokenPair | null | undefined, clientName: string): string {
        if (!poToken || !url || (clientName !== "WEB" && clientName !== "MWEB" && clientName !== "WEB_REMIX")) return url;
        if (!url.includes("googlevideo.com")) return url;
        try {
            const parsed = new URL(url);
            parsed.searchParams.set("pot", poToken.gvsToken);
            return parsed.toString();
        } catch {
            return url;
        }
    }

    private async fetchStream(videoId: string, attempt: number, poToken?: PoTokenPair | null): Promise<ResolveResult> {
        const session = await ytSession.ensure();

        const client = this.buildPlayerClient(session, attempt, poToken);
        const clientName = String((client as Record<string, unknown>)["clientName"] ?? "");

        const body: Record<string, unknown> = {
            videoId,
            context: { client },
            playbackContext: {
                contentPlaybackContext: {
                    signatureTimestamp: session.signatureTimestamp,
                    html5Preference: "HTML5_PREF_WANTS",
                },
            },
            contentCheckOk: true,
            racyCheckOk: true,
        };

        // Inject PO-token when present (token path).
        if (poToken) {
            (body["context"] as Record<string, unknown>)["serviceIntegrityDimensions"] = {
                poToken: poToken.playerToken,
            };
        }

        const url = new URL(`${INNERTUBE_BASE}/player`);
        url.searchParams.set("prettyPrint", "false");
        if (session.apiKey) url.searchParams.set("key", session.apiKey);

        const headers: Record<string, string> = {
            "content-type": "application/json",
            "accept": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "user-agent": INNERTUBE_USER_AGENT,
            "origin": "https://www.youtube.com",
            "x-youtube-client-version": String(client["clientVersion"] ?? ""),
            "x-youtube-client-name": clientName === "WEB_REMIX" ? "67" : clientName === "MWEB" ? "2" : "1",
        };
        if (session.cookies) {
            headers["cookie"] = session.cookies;
            // Signed-in web clients need SAPISIDHASH; without it YouTube replies
            // "The page needs to be reloaded." instead of streaming data.
            Object.assign(headers, ytSession.authorizationHeader("https://www.youtube.com"));
            headers["x-origin"] = "https://www.youtube.com";
            headers["x-goog-authuser"] = "0";
        }
        // Token-path header: bind the request to the visitor the token was minted for.
        if (poToken) {
            headers["x-goog-visitor-id"] = session.visitorData;
        }

        const res = await fetch(url.toString(), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            return { url: null, error: `HTTP ${res.status}` };
        }
        const data = await res.json();

        const ps = data?.playabilityStatus;
        if (ps?.reason) {
            // Permanent playability failure (removed/unavailable video) —
            // retrying cannot help, fail fast.
            return { url: null, error: ps.reason };
        }

        if (!data?.streamingData) {
            return { url: null, error: ps?.reason || ps?.status || "No streaming data" };
        }
        const sd = data.streamingData;

        const all = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
        const playable = all.filter((f: YtFormat) => f.url || f.signatureCipher || f.cipher);

        // Prefer audio-only formats: they are smaller and higher quality for music.
        const best = playable
            .filter((f: YtFormat) => (f.audioChannels ?? 0) > 0 && !f.width)
            .sort((a: YtFormat, b: YtFormat) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]
            ?? playable
                .filter((f: YtFormat) => !f.width || (f.audioChannels ?? 0) > 0)
                .sort((a: YtFormat, b: YtFormat) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]
            ?? playable[0];

        if (best) {
            // Web clients return `signatureCipher` formats; decrypt them with the
            // current player.js so WEB/MWEB can serve full-length streams.
            let resultUrl = best.url ?? null;
            if (!resultUrl && (best.signatureCipher || best.cipher)) {
                resultUrl = await decipherFormat(best.url, best.signatureCipher, best.cipher);
            }
            if (resultUrl) {
                return { url: this.appendGvs(resultUrl, poToken, clientName) };
            }
        }

        if (data.videoDetails?.isLive || data.videoDetails?.isLiveContent) {
            const manifest = sd.hlsManifestUrl ?? sd.dashManifestUrl ?? null;
            if (manifest) return { url: manifest };
        }

        return { url: null, error: "No playable format found" };
    }

    async resolveStreamUrl(videoId: string, opts?: { forceToken?: boolean }): Promise<ResolveResult> {
        const MAX_ATTEMPTS = 3;
        void opts;
        const session = await ytSession.ensure();
        const hasCookies = typeof session.cookies === "string" && session.cookies.length > 0;

        // --- Path A: PO-token path — always tried first, with or without cookies.
        // YouTube only serves full-length streams when a content-bound token is
        // present; the cookie jar alone no longer unlocks playback.
        const poToken = await getPoTokenProvider().get(videoId);
        if (poToken) {
            const result = await this._retryWithToken(videoId, MAX_ATTEMPTS, poToken);
            if (result.url) return result;
        } else {
            writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] PO-token mint failed` }]);
        }

        // --- Path B: Signed-in cookie path (fallback when tokens are unavailable) ---
        if (hasCookies) {
            return await this._retryWithCookies(videoId, MAX_ATTEMPTS);
        }

        // --- Path C: Preview path (anonymous ANDROID→IOS fallback) ---
        return await this._retryAnonymous(videoId, MAX_ATTEMPTS);
    }

    /**
     * Force-refresh the stream URL for a video by invalidating the PO-token cache,
     * minting a fresh token, and resolving with the new token. Falls back to the
     * anonymous preview path if the token mint fails.
     *
     * Used by the media-proxy on mid-stream 403 to recover with a freshly minted
     * PO-token pair instead of re-using a stale one from the cache.
     */
    async refreshStreamUrl(videoId: string): Promise<ResolveResult> {
        const poTokenProvider = getPoTokenProvider();
        // Invalidate cached token so the next get() does a full cold mint.
        poTokenProvider.invalidate(videoId);

        const poToken = await poTokenProvider.get(videoId);
        if (!poToken) {
            writeLogs([{ type: "info", message: `refreshStreamUrl [${videoId}] PO-token mint failed after invalidation` }]);
            return { url: null, error: "Failed to mint PO-token" };
        }

        const result = await this._retryWithToken(videoId, 3, poToken);
        if (result.url) return result;

        // Fall back to anonymous path if token resolution failed.
        return await this._retryAnonymous(videoId, 3);
    }

    private async _retryWithCookies(videoId: string, maxAttempts: number): Promise<ResolveResult> {
        let lastError: string | undefined;
        try {
            return await withRetry<ResolveResult>(async (attempt) => {
                const result = await this.fetchStream(videoId, attempt);
                if (result.url) return result;
                lastError = result.error;
                if (result.error && isPermanentUnavailable(result.error)) {
                    throw new PermanentResolveError(result.error);
                }
                writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] cookie attempt ${attempt} failed, retrying...` }]);
                throw new ResolveRejected(result.error);
            }, {
                attempts: maxAttempts,
                baseDelayMs: 1000,
                factor: 1,
                jitter: 0,
                isRetryable: (e) => !(e instanceof PermanentResolveError),
                onRetry: async ({ attempt }) => {
                    writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] cookie retrying attempt ${attempt + 1}...` }]);
                    if (attempt >= 2) {
                        await ytSession.invalidateAndEnsure();
                    }
                },
            });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `resolveStreamUrl [${videoId}] cookie path all ${maxAttempts} attempts failed` }]);
            return { url: null, error: lastError ?? msg };
        }
    }

    protected async _retryWithToken(videoId: string, maxAttempts: number, poToken: PoTokenPair): Promise<ResolveResult> {
        let lastError: string | undefined;
        try {
            return await withRetry<ResolveResult>(async (attempt) => {
                const result = await this.fetchStream(videoId, attempt, poToken);
                if (result.url) return result;
                lastError = result.error;
                if (result.error && isPermanentUnavailable(result.error)) {
                    throw new PermanentResolveError(result.error);
                }
                writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] token attempt ${attempt} failed, retrying...` }]);
                throw new ResolveRejected(result.error);
            }, {
                attempts: maxAttempts,
                baseDelayMs: 1000,
                factor: 1,
                jitter: 0,
                isRetryable: (e) => !(e instanceof PermanentResolveError),
                onRetry: async ({ attempt }) => {
                    writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] token retrying attempt ${attempt + 1}...` }]);
                    if (attempt >= 2) {
                        await ytSession.invalidateAndEnsure();
                    }
                },
            });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `resolveStreamUrl [${videoId}] token path all ${maxAttempts} attempts failed` }]);
            return { url: null, error: lastError ?? msg };
        }
    }

    private async _retryAnonymous(videoId: string, maxAttempts: number): Promise<ResolveResult> {
        let lastError: string | undefined;
        try {
            return await withRetry<ResolveResult>(async (attempt) => {
                const result = await this.fetchStream(videoId, attempt);
                if (result.url) return result;
                lastError = result.error;
                if (result.error && isPermanentUnavailable(result.error)) {
                    throw new PermanentResolveError(result.error);
                }
                writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] preview attempt ${attempt} failed, retrying...` }]);
                throw new ResolveRejected(result.error);
            }, {
                attempts: maxAttempts,
                baseDelayMs: 1000,
                factor: 1,
                jitter: 0,
                isRetryable: (e) => !(e instanceof PermanentResolveError),
                onRetry: async ({ attempt }) => {
                    writeLogs([{ type: "info", message: `resolveStreamUrl [${videoId}] preview retrying attempt ${attempt + 1}...` }]);
                    if (attempt >= 2) {
                        await ytSession.invalidateAndEnsure();
                    }
                },
            });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `resolveStreamUrl [${videoId}] preview path all ${maxAttempts} attempts failed` }]);
            return { url: null, error: lastError ?? msg };
        }
    }

    async browse(browseId: string): Promise<any> {
        const url = new URL(`${INNERTUBE_BASE}/browse`);
        url.searchParams.set("prettyPrint", "false");

        const body = JSON.stringify({
            browseId,
            context: {
                client: {
                    clientName: "WEB",
                    clientVersion: INNERTUBE_CLIENT_VERSION,
                    hl: "en",
                    gl: "US",
                },
            },
        });

        const res = await fetch(url.toString(), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "accept": "application/json",
                "user-agent": INNERTUBE_USER_AGENT,
            },
            body,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            console.error(`browse [${browseId}]: HTTP ${res.status}`);
            return null;
        }
        return res.json();
    }

    async searchAll(query: string, type: MusicType): Promise<{ tracks: Track[]; playlists: any[]; artists: any[]; continuation?: string }> {
        const session = await ytSession.ensure().catch(() => null);

        const client: Record<string, unknown> = {
            clientName: "WEB",
            clientVersion: INNERTUBE_CLIENT_VERSION,
            hl: "en",
            gl: "US",
            ...(session?.visitorData ? { visitorData: session.visitorData } : {}),
        };

        const body: Record<string, unknown> = {
            query,
            context: { client },
            params: SEARCH_PARAMS[type] ?? "",
        };

        const url = new URL(`${INNERTUBE_BASE}/search`);
        url.searchParams.set("prettyPrint", "false");
        if (session?.apiKey) url.searchParams.set("key", session.apiKey);

        const headers: Record<string, string> = {
            "content-type": "application/json",
            "accept": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "user-agent": INNERTUBE_USER_AGENT,
            "origin": "https://www.youtube.com",
        };
        if (session?.cookies) {
            headers["cookie"] = session.cookies;
        }

        const res = await fetch(url.toString(), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            return { tracks: [], playlists: [], artists: [] };
        }
        const data = await res.json();
        const items = extractSearchContents(data);

        return { ...this.mapSearchItems(items), continuation: extractSearchContinuationToken(data) ?? undefined };
    }

    // Pagination for search results: InnerTube /next with the token from the previous page.
    async searchMore(continuation: string): Promise<{ tracks: Track[]; playlists: any[]; artists: any[]; continuation?: string }> {
        const session = await ytSession.ensure().catch(() => null);

        const client: Record<string, unknown> = {
            clientName: "WEB",
            clientVersion: INNERTUBE_CLIENT_VERSION,
            hl: "en",
            gl: "US",
            ...(session?.visitorData ? { visitorData: session.visitorData } : {}),
        };

        const body: Record<string, unknown> = {
            continuation,
            context: { client },
        };

        const url = new URL(`${INNERTUBE_BASE}/next`);
        url.searchParams.set("prettyPrint", "false");
        if (session?.apiKey) url.searchParams.set("key", session.apiKey);

        const headers: Record<string, string> = {
            "content-type": "application/json",
            "accept": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "user-agent": INNERTUBE_USER_AGENT,
            "origin": "https://www.youtube.com",
        };
        if (session?.cookies) {
            headers["cookie"] = session.cookies;
        }

        try {
            const res = await fetch(url.toString(), {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) {
                return { tracks: [], playlists: [], artists: [] };
            }
            const data = await res.json();
            return {
                ...this.mapSearchItems(parseSearchItems(extractSearchContinuationContents(data))),
                continuation: extractSearchContinuationToken(data) ?? undefined,
            };
        } catch {
            return { tracks: [], playlists: [], artists: [] };
        }
    }

    private mapSearchItems(items: any[]): { tracks: Track[]; playlists: any[]; artists: any[] } {
        const tracks: Track[] = [];
        const playlists: any[] = [];
        const artists: any[] = [];

        for (const item of items) {
            if (item.type === "video") {
                tracks.push({
                    source: MusicSource.Youtube,
                    id: item.id,
                    name: item.title,
                    artist: item.artist ? [{ id: "", name: item.artist }] : [],
                    thumbnail: ensureHttps(item.thumbnails?.[0]?.url ?? `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg`),
                    duration: (item.duration ?? 0) * 1000,
                    releasedDate: "",
                });
            } else if (item.type === "playlist") {
                playlists.push({
                    source: MusicSource.Youtube,
                    id: item.id,
                    name: item.title,
                    thumbnail: ensureHttps(item.thumbnails?.[0]?.url ?? ""),
                    duration: 0,
                });
            } else if (item.type === "channel") {
                artists.push({
                    source: MusicSource.Youtube,
                    id: item.id,
                    name: item.title ?? item.name ?? "",
                    thumbnail: ensureHttps(item.thumbnails?.[0]?.url ?? ""),
                    tracks: [],
                    playlistId: item.id ? "UU" + item.id.slice(2) : "",
                });
            }
        }

        return { tracks, playlists, artists };
    }

    async getVideoDetails(videoId: string): Promise<any | null> {
        const session = await ytSession.ensure();

        const body: Record<string, unknown> = {
            videoId,
            context: {
                client: {
                    clientName: "ANDROID",
                    clientVersion: ANDROID_CLIENT_VERSION,
                    androidSdkVersion: 34,
                    hl: "en",
                    gl: "US",
                    visitorData: session.visitorData,
                },
            },
            contentCheckOk: true,
            racyCheckOk: true,
        };

        const url = new URL(`${INNERTUBE_BASE}/player`);
        url.searchParams.set("prettyPrint", "false");
        if (session.apiKey) url.searchParams.set("key", session.apiKey);

        const headers: Record<string, string> = {
            "content-type": "application/json",
            "accept": "application/json",
            "user-agent": INNERTUBE_USER_AGENT,
            "origin": "https://www.youtube.com",
        };
        if (session.cookies) {
            headers["cookie"] = session.cookies;
        }

        const res = await fetch(url.toString(), { method: "POST", headers, body: JSON.stringify(body) });
        if (!res.ok) return null;
        return res.json();
    }

    async browsePlaylist(playlistId: string): Promise<any | null> {
        return this.browse(`VL${playlistId}`);
    }

    async browseContinuation(continuationToken: string): Promise<any | null> {
        const url = new URL(`${INNERTUBE_BASE}/browse`);
        url.searchParams.set("prettyPrint", "false");

        const body = JSON.stringify({
            continuation: continuationToken,
            context: {
                client: {
                    clientName: "WEB",
                    clientVersion: INNERTUBE_CLIENT_VERSION,
                    hl: "en",
                    gl: "US",
                },
            },
        });

        const res = await fetch(url.toString(), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "accept": "application/json",
                "user-agent": INNERTUBE_USER_AGENT,
            },
            body,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            console.error(`browseContinuation: HTTP ${res.status}`);
            return null;
        }
        return res.json();
    }

    async getChannelInfo(channelId: string): Promise<{ name: string; thumbnail: string } | null> {
        const data = await this.browse(channelId);
        if (!data) return null;

        try {
            const header = data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.title?.dynamicTextViewModel?.text?.content
                ?? data?.header?.c4TabbedHeaderRenderer?.title
                ?? data?.metadata?.channelMetadataRenderer?.title
                ?? "";
            const avatar = data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources?.[0]?.url
                ?? data?.header?.c4TabbedHeaderRenderer?.avatar?.thumbnails?.[0]?.url
                ?? data?.metadata?.channelMetadataRenderer?.avatar?.thumbnails?.[0]?.url
                ?? "";
            if (header || avatar) {
                return { name: header, thumbnail: ensureHttps(avatar) };
            }
        } catch {
            // fall through
        }
        return null;
    }
}
