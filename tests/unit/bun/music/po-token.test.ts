import { describe, expect, test } from "bun:test";
import { PoTokenProvider } from "../../../../src/bun/music/youtube/po-token.ts";
import type { PoTokenPair } from "../../../../src/bun/music/youtube/botguard.ts";

interface ProviderOptions {
  ttlMs?: number;
  maxCacheSize?: number;
  _createIntegrityToken?: () => string | null;
  _mintPoToken?: () => PoTokenPair | null;
}

interface StubPair {
  _createIntegrityToken: () => string | null;
  _mintPoToken: () => PoTokenPair | null;
}

/** Shared stub pair used by most tests. */
function makeStubPair(
  mintCalls: { value: number },
  _delayMs?: number,
): StubPair {
  return {
    _createIntegrityToken: () => "integrity-token",
    _mintPoToken: () => {
      ++mintCalls.value;
      return { playerToken: `player-${mintCalls.value}`, gvsToken: `gvs-${mintCalls.value}` };
    },
  };
}

function setVisitorData(provider: PoTokenProvider, vd: string): void {
  // visitorData is a TypeScript-private field but not an ES2023 #field —
  // it lives on the instance and can be written at runtime.
  (provider as unknown as Record<string, unknown>)["visitorData"] = vd;
}

function buildProvider(
  opts: ProviderOptions,
  visitorData = "test-visitor-data",
): PoTokenProvider {
  const provider = new PoTokenProvider(opts);
  setVisitorData(provider, visitorData);
  return provider;
}

describe("PoTokenProvider – cache hit / TTL expiry / bounded eviction / invalidate", () => {
  test("first call mints tokens, second call returns cached copy (same StubPair returned)", () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls);
    const provider = buildProvider({ ...stubs, ttlMs: 600000 });

    const result1 = provider.get("v1");
    expect(result1).toBeDefined();
    return Promise.all([result1]).then(([res]) => {
      expect(res).not.toBeNull();
      expect(mintCalls.value).toBe(1);

      return provider.get("v1").then((res2) => {
        expect(res2).toEqual(res);
        expect(mintCalls.value).toBe(1); // no extra mint
      });
    });
  });

  test("TTL expiry causes re-mint", async () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls);
    const provider = buildProvider({ ...stubs, ttlMs: 500 });

    await provider.get("v2");
    expect(mintCalls.value).toBe(1);

    // Wait past the TTL.
    await new Promise((r) => setTimeout(r, 600));

    const res2 = await provider.get("v2");
    expect(res2).not.toBeNull();
    expect(mintCalls.value).toBe(2);
  });

  test("bounded eviction at capacity", async () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls);
    const provider = buildProvider({ ...stubs, maxCacheSize: 3 });

    await provider.get("a");
    await provider.get("b");
    await provider.get("c");
    expect(mintCalls.value).toBe(3);
    expect(provider.getCachedEntries().length).toBe(3);

    // Fourth insert triggers eviction of the oldest entry ("a").
    await provider.get("d");
    expect(mintCalls.value).toBe(4);
    expect(provider.getCachedEntries().length).toBe(3);

    const entries = provider.getCachedEntries();
    const ids = entries.map((e) => e.videoId);
    expect(ids).toContain("b");
    expect(ids).toContain("c");
    expect(ids).toContain("d");
    expect(ids).not.toContain("a");
  });

  test("invalidate removes entry so next get() re-mints", async () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls);
    const provider = buildProvider({ ...stubs });

    await provider.get("v3");
    expect(mintCalls.value).toBe(1);

    // Second call should be a cache hit.
    await provider.get("v3");
    expect(mintCalls.value).toBe(1);

    // Invalidate and verify re-mint.
    provider.invalidate("v3");
    await provider.get("v3");
    expect(mintCalls.value).toBe(2);
  });
});

describe("PoTokenProvider – single-flight", () => {
  test('10 concurrent requests for the same videoId trigger exactly ONE mint', async () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls, 500); // slow mint
    const provider = buildProvider({ ...stubs });

    const promises = Array.from({ length: 10 }, () => provider.get("sameVid"));
    const results = await Promise.all(promises);

    // All resolve successfully.
    for (const r of results) {
      expect(r).not.toBeNull();
    }
    // Exactly one underlying mint happened thanks to single-flight deduplication.
    expect(mintCalls.value).toBe(1);
  });
});

describe("PoTokenProvider – failure handling", () => {
  function makeInlineOpts(overrides: Record<string, unknown>) {
    return overrides;
  }

  test("mint returning null doesn't throw", async () => {
    const opts = makeInlineOpts({
      _createIntegrityToken: () => "token",
      _mintPoToken: () => null,
    });
    const provider = new PoTokenProvider(opts as any);
    setVisitorData(provider, "vd");

    const result = await provider.get("fail");
    expect(result).toBeNull();
  });

  test("integrity token creation failing results in null", async () => {
    const opts = makeInlineOpts({
      _createIntegrityToken: () => null,
      _mintPoToken: () => ({ playerToken: "x", gvsToken: "y" }),
    });
    const provider = new PoTokenProvider(opts as any);
    setVisitorData(provider, "vd");

    const result = await provider.get("fail");
    expect(result).toBeNull();
  });

  test("error thrown inside try/catch results in null", async () => {
    const opts = makeInlineOpts({
      _createIntegrityToken: () => "token",
      _mintPoToken: () => { throw new Error("boom"); },
    });
    const provider = new PoTokenProvider(opts as any);
    setVisitorData(provider, "vd");

    const result = await provider.get("fail");
    expect(result).toBeNull();
  });

  test("botguardEnabled=false returns null immediately", async () => {
    const mintCalls = { value: 0 };
    const stubs = makeStubPair(mintCalls);
    const provider = buildProvider({ ...stubs });
    provider.setBotguardEnabled(false);

    const result = await provider.get("any");
    expect(result).toBeNull();
    // Stubs should not be called.
    expect(mintCalls.value).toBe(0);
  });
});
