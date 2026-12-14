import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { writeLogs } from "../db/index.ts";

/**
 * googlevideo "rqh=1" URLs reject plain GET and open-ended range requests with
 * 403 and only answer bounded ranges of roughly <= 1 MiB. libmpv/FFmpeg open
 * such URLs with a plain GET, so playback fails even though the URL is valid.
 *
 * MediaProxy sits on loopback between mpv and googlevideo: it turns every mpv
 * request into a sequence of bounded upstream ranges and streams them back as a
 * normal HTTP response. If an upstream URL expires mid-stream it re-resolves the
 * video once and continues.
 */

const DEFAULT_CHUNK_SIZE = 1_000_000; // upstream max accepted bounded range (~1 MiB)
const MIN_CHUNK_SIZE = 100_000;
const MAX_CHUNK_SIZE = 1_000_000;
const MAX_ENTRIES = 64;

export interface MediaEntry {
    url: string;
    videoId: string | null;
    generation: number;
}

type Resolver = (videoId: string) => Promise<{ url: string | null; error?: string } | null>;
type RefreshHandler = (videoId: string) => Promise<{ url: string | null; error?: string } | null>;

/**
 * Emitted when the upstream stream cannot be served. `preview-limit` means
 * YouTube only allowed the ~1 MiB cold-start window (StreamProtectionStatus 2),
 * i.e. the request needs a PO token or a signed-in cookie jar.
 */
export type MediaProxyEvent =
    | { kind: "preview-limit"; videoId: string | null }
    | { kind: "stream-error"; videoId: string | null; message: string };

function contentLengthFromUrl(url: string): number | null {
    try {
        const clen = new URL(url).searchParams.get("clen");
        if (!clen) return null;
        const n = Number(clen);
        return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
        return null;
    }
}

function isProtectedGooglevideo(url: string): boolean {
    // Exclude HLS/DASH manifest URLs so they pass straight to mpv.
    if (/\.m3u?8|\/manifest\//.test(url)) return false;
    if (!/googlevideo\.com/.test(url)) return false;
    // A URL that carries a PO-token (pot=) is already protected and does not need
    // bounded-range proxying. All other googlevideo URLs may hit YouTube's ~1 MiB
    // preview cap and must be served through the loopback proxy.
    const params = new URL(url).searchParams;
    return params.has("rqh") || !params.has("pot");
}

/** Parse `bytes=<start>-<end?>` into a start offset (end is resolved later). */
function parseStart(range: string | undefined): number {
    if (!range) return 0;
    const m = /^bytes=(\d+)-/.exec(range);
    if (!m) return 0;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

export class MediaProxy {
    private server: Server | null = null;
    private entries = new Map<string, MediaEntry>();
    private counter = 0;
    private port = 0;
    private starting: Promise<number> | null = null;
    private resolver: Resolver | null = null;
    private refreshHandler: RefreshHandler | null = null;
    private eventHandler: ((event: MediaProxyEvent) => void) | null = null;
    private currentGeneration = 0;
    private readonly chunkSize: number;

    public constructor(chunkSize: number = DEFAULT_CHUNK_SIZE) {
        this.chunkSize = Math.min(MAX_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.floor(chunkSize)));
    }

    public setResolver(fn: Resolver | null): void {
        this.resolver = fn;
    }

    /** Called when a mid-stream 403/401 occurs — forces a fresh token mint + re-resolve. */
    public setRefreshHandler(fn: RefreshHandler | null): void {
        this.refreshHandler = fn;
    }

    /** Notified when the upstream can no longer be streamed (e.g. preview cap). */
    public setEventHandler(fn: ((event: MediaProxyEvent) => void) | null): void {
        this.eventHandler = fn;
    }

    private emitEvent(event: MediaProxyEvent): void {
        try {
            this.eventHandler?.(event);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            writeLogs([{ type: "error", message: `media-proxy: event handler failed: ${message}` }]);
        }
    }

    /** Start the loopback server once; resolves with its port. */
    public start(): Promise<number> {
        if (this.server) return Promise.resolve(this.port);
        if (this.starting) return this.starting;
        this.starting = new Promise<number>((resolve, reject) => {
            const server = createServer((req, res) => {
                void this.handle(req, res);
            });
            server.once("error", (err) => {
                this.starting = null;
                reject(err);
            });
            server.listen(0, "127.0.0.1", () => {
                this.port = (server.address() as AddressInfo).port;
                this.server = server;
                this.starting = null;
                resolve(this.port);
            });
        });
        return this.starting;
    }

    public stop(): void {
        const server = this.server;
        this.server = null;
        this.entries.clear();
        this.currentGeneration = 0;
        this.port = 0;
        if (server) server.close();
    }

    /** Called by Play when a new track is loading — invalidates stale proxy entries. */
    public setActiveGeneration(gen: number): void {
        this.currentGeneration = gen;
    }

    /**
     * Register an upstream URL and return the loopback URL mpv should load.
     * Non-rqh URLs (including HLS/DASH manifests) pass through untouched.
     */
    public register(url: string, videoId: string | null, generation = 0): string {
        if (!this.server || !isProtectedGooglevideo(url)) return url;
        // Keep the registry bounded; entries are long-lived for the whole track
        // (mpv never tells us when it is done with a URL), so evict the oldest.
        while (this.entries.size >= MAX_ENTRIES) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
        }
        const key = `${++this.counter}-${Math.random().toString(36).slice(2, 10)}`;
        this.entries.set(key, { url, videoId, generation });
        return `http://127.0.0.1:${this.port}/m/${key}`;
    }

    public unregister(proxiedUrl: string | null): void {
        if (!proxiedUrl) return;
        const m = /\/m\/([^/]+)$/.exec(proxiedUrl);
        if (m) this.entries.delete(m[1]);
    }

    public get listening(): boolean {
        return this.server !== null;
    }

    public get listenPort(): number {
        return this.port;
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const match = /^\/m\/([^/?]+)(?:\?.*)?$/.exec(req.url ?? "");
        if (!match) {
            res.writeHead(404).end("not found");
            return;
        }
        const entry = this.entries.get(match[1]);
        if (!entry) {
            res.writeHead(404).end("not found");
            return;
        }

        if (req.method === "HEAD") {
            const total = contentLengthFromUrl(entry.url);
            const headers: Record<string, string> = { "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" };
            if (total !== null) headers["Content-Length"] = String(total);
            res.writeHead(200, headers).end();
            return;
        }

        const start = parseStart(req.headers.range as string | undefined);
        let pos = start;
        let total = contentLengthFromUrl(entry.url);
        let statusSent = false;
        let reResolved = false;
        let closed = false;
        res.on("close", () => {
            closed = true;
        });

        try {
            while (!closed) {
                if (total !== null && pos >= total) break;
                const end = total !== null ? Math.min(pos + this.chunkSize - 1, total - 1) : pos + this.chunkSize - 1;
                const upstream = await fetch(entry.url, {
                    method: "GET",
                    headers: {
                        Range: `bytes=${pos}-${end}`,
                        Referer: "https://www.youtube.com/",
                        Origin: "https://www.youtube.com",
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36",
                        Accept: "*/*",
                        "Accept-Encoding": "identity",
                    },
                    signal: AbortSignal.timeout(30_000),
                });

                if (!upstream.ok) {
                    // Skip re-resolution if a newer play-session has superseded this entry.
                    if (!reResolved
                        && entry.videoId
                        && (this.resolver || this.refreshHandler)
                        && entry.generation === this.currentGeneration
                    ) {
                        reResolved = true;
                        let fresh: { url: string | null; error?: string } | null = null;

                        // Try refresh first — invalidates PO-token cache and mints a fresh one.
                        if (this.refreshHandler) {
                            try {
                                const result = await this.refreshHandler(entry.videoId);
                                if (result?.url) {
                                    fresh = { url: result.url };
                                }
                            } catch {
                                /* will fall through to resolver */
                            }
                        }

                        // Fallback to regular resolver (uses cached token).
                        if (!fresh?.url && this.resolver) {
                            const r = await this.resolver(entry.videoId);
                            if (r?.url) fresh = { url: r.url };
                        }

                        if (fresh?.url) {
                            entry.url = fresh.url;
                            total = contentLengthFromUrl(fresh.url) ?? total;
                            writeLogs([{ type: "info", message: `media-proxy: refreshed URL for ${entry.videoId}` }]);
                            continue;
                        }
                    }
                    // A 403/401 after we already consumed the first chunk is the
                    // ~1 MiB cold-start window: YouTube wants a PO token or a
                    // signed-in session. Everything else is a generic failure.
                    if ((upstream.status === 403 || upstream.status === 401) && pos > 0) {
                        this.emitEvent({ kind: "preview-limit", videoId: entry.videoId });
                    } else {
                        this.emitEvent({ kind: "stream-error", videoId: entry.videoId, message: `HTTP ${upstream.status}` });
                    }
                    if (!statusSent) {
                        res.writeHead(upstream.status, { "Access-Control-Allow-Origin": "*" }).end();
                    } else {
                        res.destroy();
                    }
                    return;
                }

                if (total === null) {
                    const range = upstream.headers.get("content-range");
                    const m = range && /\/(\d+)\s*$/.exec(range);
                    if (m) total = Number(m[1]);
                }

                if (!statusSent) {
                    const headers: Record<string, string> = { "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" };
                    const contentType = upstream.headers.get("content-type");
                    if (contentType) headers["Content-Type"] = contentType;
                    if (total !== null) {
                        const last = total - 1;
                        headers["Content-Length"] = String(Math.max(0, total - start));
                        headers["Content-Range"] = `bytes ${start}-${last}/${total}`;
                    }
                    res.writeHead(total !== null ? 206 : 200, headers);
                    statusSent = true;
                }

                const buf = new Uint8Array(await upstream.arrayBuffer());
                if (buf.byteLength === 0) break;
                if (!res.write(buf)) {
                    await new Promise<void>((resolve) => res.once("drain", () => resolve()));
                }
                const got = buf.byteLength;
                const wanted = end - pos + 1;
                pos += got;
                if (got < wanted) break;
            }
            if (!statusSent) {
                res.writeHead(200, { "Access-Control-Allow-Origin": "*", "Content-Length": "0" });
            }
            res.end();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            writeLogs([{ type: "error", message: `media-proxy: stream failed: ${message}` }]);
            if (!statusSent) {
                res.writeHead(502).end("proxy error");
            } else {
                res.destroy();
            }
        }
    }
}