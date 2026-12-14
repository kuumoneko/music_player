import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Youtube from "../../../../src/bun/music/youtube/index.ts";
import { ytSession } from "../../../../src/bun/music/youtube/session.ts";

// ---------------------------------------------------------------------------
// Fixtures — synthetic InnerTube responses
// ---------------------------------------------------------------------------

interface PlayerOptions {
  formats?: FormatFixture[];
  adaptiveFormats?: FormatFixture[];
  hlsManifestUrl?: string;
  dashManifestUrl?: string;
  playabilityStatus?: { reason?: string; status?: string };
  videoDetails?: { title?: string; author?: string; isLive?: boolean; isLiveContent?: boolean };
  serviceIntegrityDimensions?: { poToken?: string };
  visitorData?: string;
  clientName?: string;
  clientVersion?: string;
  hl?: string;
  gl?: string;
  platform?: string;
  deviceModel?: string;
  osName?: string;
  osVersion?: string;
  androidSdkVersion?: number;
  sessionToken?: string;
  consentedPartners?: string[];
  playbackContext?: Record<string, unknown>;
  watchLaterButtonInfo?: Record<string, unknown>;
  watchNextInfo?: Record<string, unknown>;
  showOverlayAutoplay?: Record<string, unknown>;
  overlayModifiedStructure?: Record<string, unknown>;
  playerAdsConfig?: Record<string, unknown>;
  thumbnailUrls?: Record<string, string> | string[];
  captions?: unknown;
  storyboardSpec?: string;
  slideshowSpec?: string;
  hasRelatedMusic?: boolean;
  relatedVideoId?: string;
  hasMutedRelatedVideo?: boolean;
  hasTranscodedCaptionTracks?: boolean;
  hasPremiumContent?: boolean;
  hasPremiumContentReason?: string;
  hasMembershipIncentives?: boolean;
  hasPaidContent?: boolean;
  hasPaidContentReason?: string;
  hasMembershipContent?: boolean;
  hasMembershipContentReason?: string;
  hasAdFreeContent?: boolean;
  hasAdFreeContentReason?: string;
  hasAdBreakContent?: boolean;
  hasAdBreakContentReason?: string;
  hasAdBreakContentMessage?: string;
  hasAdBreakContentMessageUrl?: string;
  hasAdBreakContentMessageUrlParams?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV2?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV3?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV4?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV5?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV6?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV7?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV8?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV9?: Record<string, unknown>;
  hasAdBreakContentMessageUrlParamsV10?: Record<string, unknown>;
}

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

function makePlayerResponse(opts: PlayerOptions = {}): string {
  return JSON.stringify({
    streamingData: {
      formats: opts.formats || [],
      adaptiveFormats: opts.adaptiveFormats || [],
      hlsManifestUrl: opts.hlsManifestUrl,
      dashManifestUrl: opts.dashManifestUrl,
    },
    playabilityStatus: opts.playabilityStatus || { status: "OK" },
    videoDetails: {
      title: opts.videoDetails?.title || "Test Video",
      author: opts.videoDetails?.author || "Test Channel",
      lengthSeconds: "300",
      isLive: opts.videoDetails?.isLive || false,
      isLiveContent: opts.videoDetails?.isLiveContent || false,
    },
  });
}

// ---------------------------------------------------------------------------
// Fetch mock — intercepts session bootstrap + InnerTube, no real network
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch as typeof globalThis.fetch;
type PlayerHandler = (client: string, body: any, headers: Record<string, string>) => string;

let playerHandler: PlayerHandler | null = null;
let lastRequest: { url: string; body: any; headers: Record<string, string> } | null = null;

const mockFetch = async (input: Parameters<typeof originalFetch>[0], init?: RequestInit): Promise<Response> => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as any).url);

  // Loopback requests from the proxy client must hit the real server.
  if (raw.startsWith("http://127.0.0.1:")) return originalFetch(input, init);

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return originalFetch(input, init);
  }
  const host = url.hostname;

  // --- YouTube homepage — needed for resolveApiKey() ---
  if (host.includes("youtube.com") && url.pathname === "/") {
    return new Response(
      "<html><head><script>ytcfg.set({\"INNERTUBE_API_KEY\":\"AIzatest1234567890\",\"INNERTUBE_CLIENT_VERSION\":\"20260515.01.00\"});</script></head></html>",
      { status: 200, headers: { "content-type": "text/html" } }
    );
  }

  // --- YouTube API endpoints ---
  if (host.includes("youtube.com") && url.pathname === "/youtubei/v1/config") {
    return new Response(
      JSON.stringify({ responseContext: { visitorData: "CjQ2OTk3NjY3NjY3NjY3", signatureTimestamp: 20584 } }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  if (host.includes("youtube.com") && url.pathname.startsWith("/youtubei/v1/")) {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[key.toLowerCase()] = String(value);
      }
    }
    const clientName = (body.context?.client?.clientName as string) || "";
    lastRequest = { url: url.toString(), body, headers };

    // Handle att/get endpoint — return a synthetic PO token
    if (url.pathname.includes("/att/get")) {
      return new Response(JSON.stringify({
        botguardData: {
          program: "fake-program-" + Date.now(),
          interpreterSafeUrl: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "//example.com/fake.js" },
          poToken: { playerToken: "fake.player.token", gvsToken: "fake.gvs.token" },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    // Handle player endpoint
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
// Testable subclass — exposes private methods
// ---------------------------------------------------------------------------

class TestableYoutube extends Youtube {
  async retryWithToken(videoId: string, maxAttempts: number, poToken: { playerToken: string; gvsToken: string }): Promise<{ url: string | null; error?: string }> {
    return await this._retryWithToken(videoId, maxAttempts, poToken);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MediaProxy + YouTube resolver integration", () => {
  beforeAll(() => {
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    resetSession();
    playerHandler = null;
    lastRequest = null;
  });

  test("full flow: session -> PO token -> stream resolution with pot= param appended", async () => {
    const googlevideoUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?clen=5000000&rqh=1";
    playerHandler = (_client, _body) =>
      makePlayerResponse({
        adaptiveFormats: [
          { url: googlevideoUrl, bitrate: 1280000, audioChannels: 2 },
        ],
      });

    const result = await new TestableYoutube().retryWithToken("testVideo", 3, { playerToken: "test.player.token", gvsToken: "test.gvs.token" });
    expect(result.url).not.toBeNull();
    expect(result.error).toBeUndefined();

    // The resolved URL should contain the pot= param from the PO token
    if (result.url) {
      expect(result.url).toContain("pot=test.gvs.token");
    }
  });

  test("token path sends correct client name and serviceIntegrityDimensions", async () => {
    const googlevideoUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?clen=5000000&rqh=1";

    playerHandler = (_client, _body) =>
      makePlayerResponse({
        adaptiveFormats: [
          { url: googlevideoUrl, bitrate: 1280000, audioChannels: 2 },
        ],
      });

    await new TestableYoutube().retryWithToken("testVid", 3, { playerToken: "sid.token", gvsToken: "gvs.token" });

    expect(lastRequest).not.toBeNull();
    const body = lastRequest!.body;
    const clientName = (body.context?.client?.clientName as string) || "";
    expect(clientName).toBe("WEB_REMIX");

    // Verify serviceIntegrityDimensions is included
    const sid = (body.context as any)?.serviceIntegrityDimensions;
    expect(sid).toBeDefined();
    expect((sid as any)?.poToken).toBe("sid.token");

    // Verify token-path headers are sent.
    const headers = lastRequest!.headers;
    expect(headers["x-goog-visitor-id"] || "").toBeDefined();
    expect(headers["cookie"]).toBeUndefined();
  });

  test("HLS/DASH manifests pass through without pot= modification", async () => {
    const hlsUrl = "https://manifest.googlevideo.com/hls/live/master.m3u8";

    playerHandler = (_client, _body) =>
      makePlayerResponse({
        hlsManifestUrl: hlsUrl,
        videoDetails: { isLive: true, isLiveContent: true },
      });

    const result = await new TestableYoutube().retryWithToken("liveVid", 3, { playerToken: "t", gvsToken: "g" });
    expect(result.url).toBe(hlsUrl);
    expect(result.url).not.toContain("pot=");
  });
});
