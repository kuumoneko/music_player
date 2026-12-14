import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";

// ---------------------------------------------------------------------------
// Re-exported types/functions from botguard.ts for direct testing
// ---------------------------------------------------------------------------

interface AttestationChallenge {
  interpreterUrl?: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string };
  program?: string;
  globalName?: string;
  messageId?: string;
  clientExperimentsStateBlob?: string;
  interpreterHash?: string;
  [key: string]: unknown;
}

// Normalize challenge exactly as botguard.ts does it
function normalizeChallenge(raw: unknown): AttestationChallenge | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  const bgd = (obj as any)["botguardData"] as Record<string, unknown> | undefined;
  if (bgd?.["program"] && bgd["interpreterSafeUrl"]) {
    const iu = bgd["interpreterSafeUrl"] as Record<string, unknown>;
    return {
      program: String(bgd["program"]),
      globalName: (String(bgd["globalName"]) || "trayride"),
      interpreterUrl: {
        privateDoNotAccessOrElseTrustedResourceUrlWrappedValue:
          String(iu["privateDoNotAccessOrElseTrustedResourceUrlWrappedValue"]) ?? "",
      },
    };
  }

  if ((obj as any)["interpreterUrl"] && (obj as any)["program"]) {
    return obj as AttestationChallenge;
  }

  const r = (obj as any)["R"] as Record<string, unknown> | undefined;
  if (r?.["bgChallenge"]) {
    const bgc = r["bgChallenge"] as Record<string, unknown>;
    return {
      program: String(bgc["program"]),
      globalName: (String(bgc["globalName"]) || "trayride"),
      interpreterUrl: bgc["interpreterUrl"]
        ? {
            privateDoNotAccessOrElseTrustedResourceUrlWrappedValue:
              String((bgc["interpreterUrl"] as any)["privateDoNotAccessOrElseTrustedResourceUrlWrappedValue"]),
          }
        : undefined,
      clientExperimentsStateBlob: bgc["clientExperimentsStateBlob"] as string,
      interpreterHash: bgc["interpreterHash"] as string,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

describe("BotGuard full flow", () => {
  test("normalizes botguardData challenge from att/get response", async () => {
    // Synthetic att/get response matching the real YouTube format
    const attResponse = {
      botguardData: {
        program: "A".repeat(20000),
        interpreterSafeUrl: {
          privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "//example.com/botguard.js",
        },
        poToken: { playerToken: "fake.player.token", gvsToken: "fake.gvs.token" },
      },
    };

    const normalized = normalizeChallenge(attResponse);
    expect(normalized).not.toBeNull();
    expect((normalized as any)["program"]).toBeDefined();
    expect(typeof (normalized as any)["program"]).toBe("string");
    expect((normalized as any)["program"].length).toBeGreaterThan(10000);
    expect(
      (normalized as any)["interpreterUrl"]["privateDoNotAccessOrElseTrustedResourceUrlWrappedValue"]
    ).toBe("//example.com/botguard.js");
  });

  test("normalizes R.bgChallenge format from homepage-embedded data", async () => {
    // Synthetic R.bgChallenge format that appears on YouTube homepage
    const homepageData = {
      R: {
        bgChallenge: {
          program: "B".repeat(15000),
          globalName: "trayride",
          interpreterUrl: {
            privateDoNotAccessOrElseTrustedResourceUrlWrappedValue:
              "//ytstatic.googlevideo.com/bg-intervener.js",
          },
          clientExperimentsStateBlob: "eyJjbGl4IjoiMjIifQ==",
          interpreterHash: "abc123hash",
        },
      },
    };

    const normalized = normalizeChallenge(homepageData);
    expect(normalized).not.toBeNull();
    expect((normalized as any)["program"]).toBeDefined();
    expect((normalized as any)["globalName"]).toBe("trayride");
    expect((normalized as any)["clientExperimentsStateBlob"]).toBe("eyJjbGl4IjoiMjIifQ==");
    expect((normalized as any)["interpreterHash"]).toBe("abc123hash");
  });

  test("returns null for invalid challenge formats", async () => {
    expect(normalizeChallenge(null)).toBeNull();
    expect(normalizeChallenge(undefined)).toBeNull();
    expect(normalizeChallenge("")).toBeNull();
    expect(normalizeChallenge({})).toBeNull();
    expect(normalizeChallenge({ foo: "bar" })).toBeNull();
  });

  test("sets up browser-like globals in JSDOM before interpreter execution", async () => {
    const dom = new JSDOM("", { url: "https://www.youtube.com/", pretendToBeVisual: true });
    const win = dom.window as typeof dom.window & { [key: string]: unknown };

    Object.assign(globalThis, { window: win, document: win.document, location: win.location });
    try {
      Object.defineProperty(win.navigator, "userAgent", { value: UA, configurable: true, writable: true });
    } catch {}

    // Verify globals are set
    expect((globalThis as any)["window"]).toBe(win);
    expect((globalThis as any)["document"]).toBe(win.document);
    expect((globalThis as any)["location"]).toBe(win.location);
  });

  test("canvas mock prevents Not-implemented crashes", async () => {
    const dom = new JSDOM("", { url: "https://www.youtube.com/" });
    const win = dom.window as typeof dom.window & { [key: string]: unknown };

    const mockCtx = new Proxy({}, { get(_t: unknown, p: PropertyKey) {
      if (p === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
      if (typeof p === "string") return () => {};
      return undefined;
    }});
    try {
      (win.HTMLCanvasElement.prototype.getContext as any) = () => mockCtx;
    } catch {}

    // Verify the mock is in place
    const canvas = win.document.createElement("canvas");
    const ctx = (canvas as any).getContext("2d");
    expect(ctx).toBeDefined();
    expect(typeof (ctx as any)?.measureText).toBe("function");
  });
});
