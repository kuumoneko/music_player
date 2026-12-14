import { createHash } from "node:crypto";
import { INNERTUBE_CLIENT_VERSION, INNERTUBE_USER_AGENT } from "../../../shared/constants.ts";
import { getUserData, writeLogs, writeUserData } from "../../db/index.ts";

const YT_HOME = "https://www.youtube.com";
const YT_API_BASE = "https://www.youtube.com/youtubei/v1";

export interface YtSessionData {
    apiKey: string;
    clientVersion: string;
    visitorData: string;
    signatureTimestamp: number;
    cookies: string;
}

class YtSessionManager {
    private apiKey = "";
    private clientVersion = INNERTUBE_CLIENT_VERSION;
    private visitorData = "";
    private signatureTimestamp: number;
    private ready = false;
    private inflight: Promise<YtSessionData> | null = null;
    private resetHooks = new Set<() => void>();

    constructor() {
        this.signatureTimestamp = getUserData("ytSignatureTimestamp") ?? 20584;
    }

    /** Cookie header for authenticated requests (empty when none are saved). */
    private cookieHeader(): Record<string, string> {
        const cookies = getUserData("ytCookies") ?? "";
        return cookies ? { cookie: cookies } : {};
    }

    /**
     * SAPISIDHASH authorization header used by the YouTube web client.
     *
     * Since the signed-in player calls now run through WEB/MWEB, YouTube
     * rejects them with "The page needs to be reloaded." unless the request is
     * authenticated with the SAPISID cookie. Anonymous sessions return nothing.
     */
    authorizationHeader(origin = YT_HOME): Record<string, string> {
        const cookies = getUserData("ytCookies") ?? "";
        if (!cookies) return {};
        const sapisid =
            /(?:^|;\s*)SAPISID=([^;]+)/.exec(cookies)?.[1] ??
            /(?:^|;\s*)__Secure-3PAPISID=([^;]+)/.exec(cookies)?.[1];
        if (!sapisid) return {};
        const ts = Math.floor(Date.now() / 1000);
        const hash = createHash("sha1").update(`${ts} ${sapisid} ${origin}`).digest("hex");
        return { authorization: `SAPISIDHASH ${ts}_${hash}` };
    }

    private async resolveApiKey(): Promise<void> {
        if (this.apiKey) return;
        const res = await fetch(YT_HOME, {
            headers: {
                "accept-language": "en-US,en;q=0.9",
                "user-agent": INNERTUBE_USER_AGENT,
                ...this.cookieHeader(),
            },
            signal: AbortSignal.timeout(10_000),
        });
        const html = await res.text();

        const keyMatch = html.match(/INNERTUBE_API_KEY["']?\s*:\s*["']([^"']+)["']/);
        if (keyMatch) {
            this.apiKey = keyMatch[1];
        } else {
            const cfgMatch = html.match(/ytcfg\.set\s*\(\s*({.+?})\s*\)/s);
            if (cfgMatch) {
                try {
                    const cfg = JSON.parse(cfgMatch[1]);
                    if (typeof cfg.INNERTUBE_API_KEY === "string") this.apiKey = cfg.INNERTUBE_API_KEY;
                } catch {
                    // keep scraping next time
                }
            }
        }

        const versionMatch = html.match(/INNERTUBE_CLIENT_VERSION["']?\s*:\s*["']([^"']+)["']/);
        if (versionMatch) {
            this.clientVersion = versionMatch[1];
        }

        await this.refreshSignatureTimestamp(html);

        if (!this.apiKey) {
            throw new Error("Could not resolve InnerTube API key from youtube.com");
        }
    }

    /**
     * Resolve the current player.js signature timestamp.
     *
     * The `/youtubei/v1/config` response may omit it and the page `STS` value is
     * not the one player.js expects, so read it from the standard player bundle.
     * A stale timestamp makes YouTube answer stream URLs with 403 even when the
     * PO token is valid. Non-fatal: on failure we keep the last known value.
     */
    private async refreshSignatureTimestamp(html: string): Promise<void> {
        const playerId = /\/s\/player\/([0-9a-zA-Z_-]+)\//.exec(html)?.[1];
        if (!playerId) return;
        if (getUserData("ytPlayerId") === playerId) return;
        try {
            const res = await fetch(`https://www.youtube.com/s/player/${playerId}/player_ias.vflset/en_US/base.js`, {
                headers: {
                    "user-agent": INNERTUBE_USER_AGENT,
                    ...this.cookieHeader(),
                },
                signal: AbortSignal.timeout(15_000),
            });
            if (!res.ok) return;
            const js = await res.text();
            const ts = js.match(/signatureTimestamp\s*[:=]\s*(\d+)/)?.[1];
            if (ts) this.updateSignatureTimestamp(Number(ts));
            writeUserData("ytPlayerId", playerId);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "info", message: `YtSession player.js timestamp fetch failed: ${message}` }]);
        }
    }

    private async fetchConfig(): Promise<void> {
        const res = await fetch(`${YT_API_BASE}/config?prettyPrint=false`, {
            method: "POST",
            body: JSON.stringify({
                context: { client: { clientName: "WEB", clientVersion: this.clientVersion, hl: "en", gl: "US" } },
            }),
            headers: { "Content-Type": "application/json", ...this.cookieHeader() },
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            throw new Error(`config endpoint returned ${res.status}`);
        }
        const text = await res.text();
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            throw new Error(`config endpoint returned invalid JSON: ${text.substring(0, 200)}`);
        }
        this.visitorData = data?.responseContext?.visitorData || "";
    }

    /**
     * Store the player.js signature timestamp. The value comes straight from the
     * current player bundle, so it always replaces the cached one.
     */
    private updateSignatureTimestamp(value: number): void {
        if (!Number.isFinite(value) || value <= 0) return;
        this.signatureTimestamp = value;
        writeUserData("ytSignatureTimestamp", value);
    }

    async ensure(): Promise<YtSessionData> {
        if (this.ready) {
            return this.snapshot();
        }
        if (!this.inflight) {
            this.inflight = (async () => {
                await this.resolveApiKey();
                try {
                    await this.fetchConfig();
                } catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    writeLogs([{ type: "error", message: `YtSession config fetch failed: ${message}` }]);
                }
                this.ready = true;
                return this.snapshot();
            })().finally(() => {
                this.inflight = null;
            });
        }
        return this.inflight;
    }

    invalidate() {
        this.ready = false;
        this.visitorData = "";
        // Drop the API key so the next `ensure()` re-scrapes youtube.com and can
        // pick up a newer player.js signature timestamp after a 403 storm.
        this.apiKey = "";
    }

    /**
     * Register a callback that must reset its own cached session state whenever
     * the shared session is invalidated (e.g. the resolver's `ready` flag).
     */
    onReset(cb: () => void): () => void {
        this.resetHooks.add(cb);
        return () => {
            this.resetHooks.delete(cb);
        };
    }

    /**
     * Single entry point for session refresh: invalidate, reset every dependent
     * cache, then re-acquire the session before the caller retries.
     */
    async invalidateAndEnsure(): Promise<YtSessionData | null> {
        this.invalidate();
        for (const hook of [...this.resetHooks]) {
            try {
                hook();
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                writeLogs([{ type: "error", message: `YtSession reset hook failed: ${message}` }]);
            }
        }
        try {
            return await this.ensure();
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `YtSession refresh failed: ${message}` }]);
            return null;
        }
    }

    private snapshot(): YtSessionData {
        return {
            apiKey: this.apiKey,
            clientVersion: this.clientVersion,
            visitorData: this.visitorData,
            signatureTimestamp: this.signatureTimestamp,
            cookies: getUserData("ytCookies") ?? "",
        };
    }

    /** Public accessor for the current visitorData (may be empty string if not yet resolved). */
    getVisitorData(): string {
        return this.visitorData;
    }
}

export const ytSession = new YtSessionManager();
