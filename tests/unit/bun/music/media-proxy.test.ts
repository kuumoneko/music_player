import { afterAll, beforeEach, beforeAll, describe, expect, test } from "bun:test";
import { MediaProxy } from "../../../../src/bun/music/media-proxy.ts";

const originalFetch = globalThis.fetch;

const TOTAL = 1_200_000;
const CHUNK = 500_000;

const proxy = new MediaProxy(CHUNK);
let base = "";

let upstreamCalls: { url: string; range: string | null }[] = [];
let expiredMode = false;
let previewCap = false;
let recoveryMode = false;
let resolverCalls = 0;
let freshUrl = "";

function byteAt(i: number): number {
    return i % 251;
}

beforeAll(async () => {
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
    const port = await proxy.start();
    base = `http://127.0.0.1:${port}`;
    proxy.setResolver(async () => {
        resolverCalls++;
        return { url: freshUrl };
    });
});

afterAll(() => {
    proxy.stop();
    globalThis.fetch = originalFetch;
});

beforeEach(() => {
    upstreamCalls = [];
    expiredMode = false;
    previewCap = false;
    recoveryMode = false;
    resolverCalls = 0;
    freshUrl = "";
});

const mockFetch = (async (input: Parameters<typeof originalFetch>[0], init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    // Loopback requests from the proxy client must hit the real server.
    if (raw.startsWith("http://127.0.0.1:")) return originalFetch(input, init);

    const range = new Headers(init?.headers as HeadersInit).get("range");
    upstreamCalls.push({ url: raw, range });

    if (expiredMode && raw.includes("expired")) {
        return new Response("forbidden", { status: 403 });
    }
    if (!range) return new Response("range required", { status: 403 });

    const m = /bytes=(\d+)-(\d+)/.exec(range);
    if (!m) return new Response("bad range", { status: 416 });
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (recoveryMode && start > 0) return new Response("forbidden", { status: 403 });
    if (previewCap && start > 0) return new Response("preview only", { status: 403 });
    if (end - start + 1 > CHUNK) return new Response("range too large", { status: 403 });

    const body = new Uint8Array(end - start + 1);
    for (let i = 0; i < body.length; i++) body[i] = byteAt(start + i);

    return new Response(body, {
        status: 206,
        headers: {
            "content-range": `bytes ${start}-${end}/${TOTAL}`,
            "content-length": String(body.length),
            "content-type": "audio/webm",
        },
    });
}) as unknown as typeof globalThis.fetch;

function googlevideoUrl(query = "", domain = "rr1---sn-test.googlevideo.com"): string {
    return `https://${domain}/videoplayback?clen=${TOTAL}&rqh=1${query}`;
}

describe("MediaProxy", () => {
    test("passes through URLs that do not need bounded-range handling", () => {
        // A URL carrying a PO-token is already protected and does not need proxying.
        const protected_ = `https://rr1---sn-test.googlevideo.com/videoplayback?clen=${TOTAL}&pot=abc`;
        expect(proxy.register(protected_, "vid")).toBe(protected_);
        // HLS/DASH manifests always pass straight to mpv.
        expect(proxy.register("https://manifest.googlevideo.com/api/manifest/hls_variant/x.m3u8", "vid"))
            .toBe("https://manifest.googlevideo.com/api/manifest/hls_variant/x.m3u8");
    });

    test("proxies googlevideo URLs that lack a PO-token", () => {
        // A video stream without pot= needs bounded-range handling.
        const plain = `https://rr1---sn-test.googlevideo.com/videoplayback?clen=${TOTAL}`;
        const proxied = proxy.register(plain, "vid");
        expect(proxied).toStartWith(base);
    });

    test("streams a full rqh URL by stitching bounded upstream ranges", async () => {
        const proxied = proxy.register(googlevideoUrl(), "vid");
        expect(proxied).toStartWith(base);

        const res = await fetch(proxied);
        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe(`bytes 0-${TOTAL - 1}/${TOTAL}`);
        expect(res.headers.get("content-length")).toBe(String(TOTAL));
        expect(res.headers.get("content-type")).toBe("audio/webm");

        const body = new Uint8Array(await res.arrayBuffer());
        expect(body.length).toBe(TOTAL);
        expect(body[0]).toBe(byteAt(0));
        expect(body[CHUNK]).toBe(byteAt(CHUNK));
        expect(body[TOTAL - 1]).toBe(byteAt(TOTAL - 1));

        // Every upstream request was bounded to the proxy chunk size.
        expect(upstreamCalls.length).toBe(3);
        for (const call of upstreamCalls) {
            const m = /bytes=(\d+)-(\d+)/.exec(call.range ?? "");
            expect(m).not.toBeNull();
            expect(Number(m![2]) - Number(m![1]) + 1).toBeLessThanOrEqual(CHUNK);
        }
    });

    test("honours a client seek by offsetting both the body and Content-Range", async () => {
        const proxied = proxy.register(googlevideoUrl("&seek=1"), "vid");
        const start = 600_000;
        const res = await fetch(proxied, { headers: { Range: `bytes=${start}-` } });

        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe(`bytes ${start}-${TOTAL - 1}/${TOTAL}`);
        expect(res.headers.get("content-length")).toBe(String(TOTAL - start));

        const body = new Uint8Array(await res.arrayBuffer());
        expect(body.length).toBe(TOTAL - start);
        expect(body[0]).toBe(byteAt(start));
        expect(body[body.length - 1]).toBe(byteAt(TOTAL - 1));
    });

    test("re-resolves the video once when the upstream URL expires", async () => {
        const expired = `https://rr1---sn-expired.googlevideo.com/videoplayback?clen=${TOTAL}&rqh=1`;
        const fresh = googlevideoUrl("&fresh=1");
        freshUrl = fresh;
        expiredMode = true;

        const proxied = proxy.register(expired, "vid");
        const res = await fetch(proxied);

        expect(res.status).toBe(206);
        expect(resolverCalls).toBe(1);
        const body = new Uint8Array(await res.arrayBuffer());
        expect(body.length).toBe(TOTAL);
        expect(body[0]).toBe(byteAt(0));
    });

    test("returns 404 after the entry is unregistered", async () => {
        const proxied = proxy.register(googlevideoUrl("&gone=1"), "vid");
        proxy.unregister(proxied);

        const res = await fetch(proxied);
        expect(res.status).toBe(404);
    });

    test("reports a preview cap when YouTube rejects ranges past the first chunk", async () => {
        previewCap = true;
        const events: { kind: string; videoId: string | null }[] = [];
        proxy.setEventHandler((event) => events.push({ kind: event.kind, videoId: event.videoId }));

        try {
            // Seeking past the free window (or exhausting the first chunk) is
            // rejected upstream as 403; the proxy must classify it as a cap.
            const proxied = proxy.register(googlevideoUrl("&cap=1"), "vid");
            const res = await fetch(proxied, { headers: { Range: `bytes=${CHUNK}-` } });
            expect(res.status).toBe(403);
            await res.body?.cancel();

            // One re-resolve is attempted, but the fresh URL is capped too.
            expect(resolverCalls).toBe(1);
            expect(events).toEqual([{ kind: "preview-limit", videoId: "vid" }]);
        } finally {
            proxy.setEventHandler(null);
        }
    });

    test("first-403 triggers refreshHandler once; second-403 emits preview-limit", async () => {
        // recoveryMode makes the mock return 403 for any non-zero-range request.
        // Flow: pos=0 chunk succeeds → pos=CHUNK gets 403 → refreshHandler returns new URL →
        // retry at same position gets another 403 → reResolved blocks recovery again → preview-limit fires.
        recoveryMode = true;
        let handlerCalls = 0;
        proxy.setRefreshHandler(async (_videoId: string) => {
            handlerCalls++;
            return { url: googlevideoUrl("&fresh=refresh") };
        });
        const events: { kind: string; videoId: string | null }[] = [];
        proxy.setEventHandler((event) => events.push({ kind: event.kind, videoId: event.videoId }));

        try {
            const proxied = proxy.register(googlevideoUrl("&recovery"), "vid");
            // Stream from pos=0 (no Range header) — first chunk works fine.
            const res = await fetch(proxied);
            // First chunk succeeded so headers were sent as 206; the server then destroys the connection.
            expect(res.status).toBe(206);
            await res.body?.cancel();

            // The refreshHandler was called exactly once (on the first 403).
            expect(handlerCalls).toBe(1);
            // A second 403 could not trigger it again because reResolved=true blocked the recovery block.
            expect(events).toEqual([{ kind: "preview-limit", videoId: "vid" }]);
        } finally {
            proxy.setRefreshHandler(null);
            proxy.setEventHandler(null);
        }
    });
});