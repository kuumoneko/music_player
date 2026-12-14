import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Youtube from "../../../../src/bun/music/youtube/index.ts";
import { ytSession } from "../../../../src/bun/music/youtube/session.ts";

// ---------------------------------------------------------------------------
// Fixtures — synthetic InnerTube responses
// ---------------------------------------------------------------------------

const YOUTUBE_HOME_HTML = `
<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<script>ytcfg.set({"INNERTUBE_API_KEY":"AIzaTestKey123","INNERTUBE_CLIENT_VERSION":"2.20260515.01.00"});</script>
</head></html>`;

interface FormatFixture {
    url?: string;
    bitrate?: number;
    audioChannels?: number;
    width?: number;
    height?: number;
    cipher?: string;
    signatureCipher?: string;
    mimeType?: string;
}

interface PlayerOptions {
    formats?: FormatFixture[];
    adaptiveFormats?: FormatFixture[];
    hlsManifestUrl?: string;
    dashManifestUrl?: string;
    playabilityStatus?: { reason?: string; status?: string };
    videoDetails?: { title?: string; author?: string; isLive?: boolean; isLiveContent?: boolean };
}

function makePlayerResponse(opts: PlayerOptions = {}): string {
    return JSON.stringify({
        streamingData: {
            formats: opts.formats ?? [],
            adaptiveFormats: opts.adaptiveFormats ?? [],
            hlsManifestUrl: opts.hlsManifestUrl,
            dashManifestUrl: opts.dashManifestUrl,
        },
        playabilityStatus: opts.playabilityStatus ?? { status: "OK" },
        videoDetails: {
            title: opts.videoDetails?.title ?? "Test Video",
            author: opts.videoDetails?.author ?? "Test Channel",
            lengthSeconds: "300",
            isLive: opts.videoDetails?.isLive ?? false,
            isLiveContent: opts.videoDetails?.isLiveContent ?? false,
        },
    });
}

// ---------------------------------------------------------------------------
// Fetch mock — intercepts session bootstrap + InnerTube, no real network
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;
type PlayerHandler = (client: string, body: any, headers: Record<string, string>) => string;

let playerHandler: PlayerHandler | null = null;
let lastRequest: { url: string; body: any; headers: Record<string, string> } | null = null;

const mockFetch = async (input: Parameters<typeof originalFetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const host = url.hostname;

    if (host === "www.youtube.com" && url.pathname === "/") {
        return new Response(YOUTUBE_HOME_HTML, { status: 200 });
    }

    if (host.includes("youtube.com") && url.pathname === "/youtubei/v1/config") {
        return new Response(
            JSON.stringify({ responseContext: { visitorData: "CjQ2OTk3NjY3NjY3NjY3", signatureTimestamp: 20584 } }),
            { status: 200, headers: { "content-type": "application/json" } },
        );
    }

    if (host.includes("youtube.com") && url.pathname === "/youtubei/v1/player") {
        const body = JSON.parse((init?.body as string) ?? "{}");
        const headers: Record<string, string> = {};
        if (init?.headers) {
            for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
                headers[key.toLowerCase()] = value;
            }
        }
        const clientName = (body.context?.client?.clientName as string) ?? "";
        lastRequest = { url: url.toString(), body, headers };
        const payload = playerHandler ? playerHandler(clientName, body, headers) : makePlayerResponse();
        return new Response(payload, { status: 200, headers: { "content-type": "application/json" } });
    }

    return originalFetch(input, init);
};

function resetSession(): void {
    const s = ytSession as unknown as Record<string, unknown>;
    s["ready"] = false;
    s["apiKey"] = "";
    s["visitorData"] = "";
    s["clientVersion"] = "";
    s["signatureTimestamp"] = 20584;
    s["inflight"] = null;
    s["persisted"] = false;
}

// ---------------------------------------------------------------------------
// Testable subclass — exposes private methods for direct testing
// ---------------------------------------------------------------------------

class TestableYoutube extends Youtube {
    /** Expose the internal token-retry loop so we can pass a fake PO-token pair. */
    async retryWithToken(videoId: string, maxAttempts: number, poToken: { playerToken: string; gvsToken: string }): Promise<{ url: string | null; error?: string }> {
        return await this._retryWithToken(videoId, maxAttempts, poToken);
    }
}

beforeEach(() => {
    resetSession();
    playerHandler = null;
    lastRequest = null;
});

beforeAll(() => {
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
});

afterAll(() => {
    globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Tests — Token path behavior
// ---------------------------------------------------------------------------

describe("Token path — YTMUSIC (WEB_REMIX) client and serviceIntegrityDimensions", () => {
    test("first attempt uses WEB_REMIX client when no cookies + poToken provided", async () => {
        const poToken = { playerToken: "fake.player.token", gvsToken: "fake.gvs.token" };

        // Return a valid adaptive format response on the first request.
        playerHandler = (_client, _body) =>
            makePlayerResponse({
                adaptiveFormats: [
                    { url: "https://example.com/stream.m4a", bitrate: 128000, audioChannels: 2 },
                ],
            });

        const result = await new TestableYoutube().retryWithToken("testVideo", 3, poToken);

        expect(result.url).toBe("https://example.com/stream.m4a");
        expect(lastRequest).not.toBeNull();

        // Verify WEB_REMIX client is used for the first (and only) attempt.
        const body = lastRequest!.body;
        const clientName = body.context?.client?.clientName as string;
        expect(clientName).toBe("WEB_REMIX");
    });

    test("request body includes serviceIntegrityDimensions.poToken", async () => {
        const poToken = { playerToken: "sid.token.value", gvsToken: "gvs.token.value" };

        playerHandler = () =>
            makePlayerResponse({
                adaptiveFormats: [
                    { url: "https://example.com/audio.m4a", bitrate: 96000, audioChannels: 2 },
                ],
            });

        await new TestableYoutube().retryWithToken("videoId123", 3, poToken);

        expect(lastRequest).not.toBeNull();
        const sid = lastRequest!.body.context?.serviceIntegrityDimensions;
        expect(sid).toBeDefined();
        expect((sid as any)?.poToken).toBe("sid.token.value");
    });

    test("token-path headers include x-goog-visitor-id and client metadata", async () => {
        const poToken = { playerToken: "t", gvsToken: "g" };

        playerHandler = () =>
            makePlayerResponse({
                adaptiveFormats: [{ url: "https://example.com/t.m4a", bitrate: 64000, audioChannels: 2 }],
            });

        await new TestableYoutube().retryWithToken("hdrTest", 3, poToken);

        const headers = lastRequest!.headers;
        // Token path sends these headers (no cookie header present).
        expect(headers["x-goog-visitor-id"]).toBeDefined();
        expect(headers["x-youtube-client-name"]).toBe("67");
        expect(headers["x-youtube-client-version"]).toBeDefined();
        // Cookie header should NOT be sent on the token path.
        expect(headers["cookie"]).toBeUndefined();
    });
});

describe("URL modification — googlevideo pot= param", () => {
    const poToken = { playerToken: "pt", gvsToken: "gpv1234567890" };

    test("googlevideo URL gets pot= parameter appended", async () => {
        const googlevideoUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?clen=1000000&ratebypass=yes";

        playerHandler = (_client, _body) =>
            makePlayerResponse({
                adaptiveFormats: [
                    { url: googlevideoUrl, bitrate: 1280000, audioChannels: 2 },
                ],
            });

        const result = await new TestableYoutube().retryWithToken("potTest", 3, poToken);

        expect(result.url).not.toBeNull();
        expect(result.url).toContain("pot=");
        expect(result.url).toContain("gpv1234567890");
        // The original query params should still be present.
        expect(result.url).toContain("clen=1000000");
    });

    test("HLS manifest URL is returned raw without pot= param", async () => {
        const hlsUrl = "https://manifest.googlevideo.com/hls/live/abc123/master.m3u8";

        playerHandler = (_client, _body) =>
            makePlayerResponse({
                hlsManifestUrl: hlsUrl,
                videoDetails: { isLive: true, isLiveContent: true },
            });

        const result = await new TestableYoutube().retryWithToken("hlsTest", 3, poToken);

        expect(result.url).toBe(hlsUrl);
        expect(result.url).not.toContain("pot=");
    });

    test("DASH manifest URL is returned raw without pot= param", async () => {
        const dashUrl = "https://dash.googlevideo.com/dash/vod/xyz456/manifest.mpd";

        // DASH is only returned for live streams in the source code path.
        playerHandler = (_client, _body) =>
            makePlayerResponse({
                dashManifestUrl: dashUrl,
                videoDetails: { isLive: true },
            });

        const result = await new TestableYoutube().retryWithToken("dashTest", 3, poToken);

        expect(result.url).toBe(dashUrl);
        expect(result.url).not.toContain("pot=");
    });
});

describe("Token path vs anonymous fallback", () => {
    test("no cookies forces token path (WEB_REMIX) over anonymous (ANDROID)", async () => {
        const poToken = { playerToken: "x", gvsToken: "y" };

        playerHandler = () =>
            makePlayerResponse({
                adaptiveFormats: [
                    { url: "https://example.com/final.m4a", bitrate: 96000, audioChannels: 2 },
                ],
            });

        // Call the token-retry method which exercises the full flow.
        await new TestableYoutube().retryWithToken("noCookieTest", 3, poToken);

        // The first request MUST be WEB_REMIX, not ANDROID.
        const clientName = lastRequest!.body.context?.client?.clientName as string;
        expect(clientName).toBe("WEB_REMIX");

        // Token-path headers must be present.
        expect(lastRequest!.headers["x-goog-visitor-id"]).toBeDefined();
        expect(lastRequest!.headers["cookie"]).toBeUndefined();
    });
});
