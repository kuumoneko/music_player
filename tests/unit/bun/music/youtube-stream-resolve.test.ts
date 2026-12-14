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
type PlayerHandler = (client: string, body: any) => string;

let playerHandler: PlayerHandler | null = null;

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
        const client = (body.context?.client?.clientName as string) ?? "";
        const payload = playerHandler ? playerHandler(client, body) : makePlayerResponse();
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

beforeEach(() => {
    resetSession();
    playerHandler = null;
});

beforeAll(() => {
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
});

afterAll(() => {
    globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Youtube.resolveStreamUrl", () => {
    test("resolves the highest-bitrate audio-only adaptive format", async () => {
        playerHandler = () =>
            makePlayerResponse({
                adaptiveFormats: [
                    { url: "https://example.com/highest.m4a", bitrate: 128000, audioChannels: 2 },
                    { url: "https://example.com/mid.m4a", bitrate: 64000, audioChannels: 2 },
                    { url: "https://example.com/low.m4a", bitrate: 32000, audioChannels: 2 },
                ],
            });

        const result = await new Youtube().resolveStreamUrl("dQw4w9WgXcQ");
        expect(result.url).toBe("https://example.com/highest.m4a");
        expect(result.error).toBeUndefined();
    });

    test("returns the first muxed format when it has a direct URL", async () => {
        playerHandler = () =>
            makePlayerResponse({
                formats: [
                    { url: "https://example.com/muxed.mp4", bitrate: 500000, audioChannels: 2, width: 1280, height: 720 },
                ],
            });

        const result = await new Youtube().resolveStreamUrl("abc123");
        expect(result.url).toBe("https://example.com/muxed.mp4");
    });

    test("falls over to the IOS direct URL when the first client has no usable format", async () => {
        playerHandler = (client) => {
            // ANDROID yields no playable format here, so resolution must retry.
            if (client === "ANDROID") {
                return makePlayerResponse({ adaptiveFormats: [] });
            }
            return makePlayerResponse({
                adaptiveFormats: [
                    { url: "https://example.com/ios-stream.m4a", bitrate: 128000, audioChannels: 2 },
                ],
            });
        };

        const result = await new Youtube().resolveStreamUrl("fallbackTest");
        expect(result.url).toBe("https://example.com/ios-stream.m4a");
        expect(result.url).not.toContain("signature=");
    });

    test("falls back to the HLS manifest for live streams", async () => {
        playerHandler = () =>
            makePlayerResponse({
                adaptiveFormats: [],
                hlsManifestUrl: "https://manifest.googlevideo.com/hls/live.m3u8",
                videoDetails: { isLive: true, isLiveContent: true },
            });

        const result = await new Youtube().resolveStreamUrl("liveVideo");
        expect(result.url).toBe("https://manifest.googlevideo.com/hls/live.m3u8");
    });

    test("returns null and the reason on a permanent playability failure", async () => {
        playerHandler = () => JSON.stringify({ playabilityStatus: { reason: "Video unavailable" } });

        const result = await new Youtube().resolveStreamUrl("unavailableVideo");
        expect(result.url).toBeNull();
        expect(result.error).toBe("Video unavailable");
    });

    test("returns a permanent error for policy-unavailable videos", async () => {
        playerHandler = () =>
            JSON.stringify({
                playabilityStatus: { reason: "This video is no longer available because of YouTube policy." },
            });

        const result = await new Youtube().resolveStreamUrl("permanentlyUnavailable");
        expect(result.url).toBeNull();
        expect(result.error).toContain("YouTube policy");
    });

    test("returns no playable format when every attempt yields nothing usable", async () => {
        playerHandler = () => makePlayerResponse({ formats: [], adaptiveFormats: [] });

        const result = await new Youtube().resolveStreamUrl("emptyFormats");
        expect(result.url).toBeNull();
        expect(result.error).toBe("No playable format found");
    });
});