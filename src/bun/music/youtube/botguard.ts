/**
 * BotGuard + WAA attestation flow used to mint WebPO tokens.
 *
 * The heavy lifting (interpreter loading, VM setup, integrity token exchange,
 * local token minting) is delegated to `bgutils-js`. This module only:
 *  1. Fetches a BotGuard challenge (`getChallenge`, WAA `Create`).
 *  2. Runs the interpreter in a jsdom-backed global scope and takes a snapshot
 *     to get the BotGuard response plus the `webPoSignalOutput` functions.
 *  3. Exchanges the BotGuard response for an integrity token at the WAA
 *     `GenerateIT` endpoint.
 *  4. Mints content-bound PO tokens locally with `WebPoMinter`.
 */

import { JSDOM } from "jsdom";
import { BotGuardClient, getChallenge } from "bgutils-js/botguard";
import { WebPoMinter } from "bgutils-js/webpo";
import type { WebPoSignalOutput } from "bgutils-js/shared-types";

const WAA_ENDPOINT =
    "https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT";
const WAA_API_KEY = "AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw";

/**
 * BotGuard request key used by the YouTube web client. This is a public
 * constant embedded in youtube.com pages, not a secret.
 */
const REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";

const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

/** Integrity tokens are long-lived; refresh a little before they expire. */
const MAX_INTEGRITY_TTL_MS = 6 * 60 * 60 * 1000;

export interface PoTokenPair {
    playerToken: string;
    gvsToken: string;
}

export interface IntegritySession {
    integrityToken: string;
    estimatedTtlSecs: number;
    mintRefreshThreshold: number;
    websafeFallbackToken?: string;
    webPoSignalOutput: WebPoSignalOutput;
}

let cachedSession:
    | { visitorData: string; session: IntegritySession; expiresAt: number }
    | null = null;

function writeLog(msg: string) {
    try {
        console.error(`[PoToken] ${msg}`);
    } catch {
        /* no-op */
    }
}

/**
 * Prepares a browser-like global scope for the interpreter and its VM.
 * Runs once per process; subsequent attestations reuse the same environment.
 */
let envReady = false;
function ensureBrowserEnv(): void {
    if (envReady) return;
    envReady = true;

    const dom = new JSDOM(
        "<!DOCTYPE html><html lang=\"en\"><head><title></title></head><body></body></html>",
        {
            url: "https://www.youtube.com/",
            referrer: "https://www.youtube.com/",
            pretendToBeVisual: true,
        }
    );

    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        location: dom.window.location,
        origin: dom.window.origin,
    });
    try {
        Object.defineProperty(dom.window.navigator, "userAgent", {
            value: USER_AGENT,
            configurable: true,
        });
    } catch {
        /* non-fatal */
    }
    if (!Reflect.has(globalThis, "navigator")) {
        Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
    }

    // jsdom has no canvas backend; the VM only probes it during attestation.
    const mockCtx = new Proxy({}, {
        get(_target, prop) {
            if (prop === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
            if (prop === "measureText") return () => ({ width: 100 });
            return () => {};
        },
    });
    try {
        dom.window.HTMLCanvasElement.prototype.getContext = () => mockCtx as never;
    } catch {
        /* non-fatal */
    }
}

interface VmSnapshot {
    botguardResponse: string;
    webPoSignalOutput: WebPoSignalOutput;
}

/**
 * Loads the BotGuard interpreter and takes a snapshot.
 */
async function runVm(): Promise<VmSnapshot> {
    ensureBrowserEnv();

    const challenge = await getChallenge({
        fetchFunction: fetch,
        requestKey: REQUEST_KEY,
        useYouTubeAPI: true,
    });

    const interpreterJs =
        challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!interpreterJs) throw new Error("Interpreter javascript not available");
    if (!challenge.program) throw new Error("BotGuard program not available");
    if (!challenge.globalName) throw new Error("BotGuard global name not available");

    // Registers the VM on the global scope (documented bgutils-js flow).
    try {
        new Function(interpreterJs)();
    } catch {
        /* the VM may still have been registered before the throw */
    }

    const client = await BotGuardClient.create({
        program: challenge.program,
        globalName: challenge.globalName,
        globalObject: globalThis,
    });

    const webPoSignalOutput: WebPoSignalOutput = [];
    const botguardResponse = await client.snapshot({ webPoSignalOutput });
    if (!botguardResponse) throw new Error("BotGuard snapshot returned no response");
    if (!webPoSignalOutput[0]) throw new Error("BotGuard returned no WebPO minter");

    // The VM must stay alive: `webPoSignalOutput` functions are invoked later
    // when minting tokens, so we deliberately do not shut it down.
    return { botguardResponse, webPoSignalOutput };
}

/**
 * Exchanges a BotGuard response for an integrity token via WAA `GenerateIT`.
 */
async function getIntegrityToken(
    visitorData: string,
    botguardResponse: string
): Promise<Omit<IntegritySession, "webPoSignalOutput">> {
    // WAA expects [requestKey, botguardResponse]; the visitor is already bound
    // to the BotGuard response itself.
    void visitorData;
    const payload = JSON.stringify([REQUEST_KEY, botguardResponse]);

    const res = await fetch(WAA_ENDPOINT, {
        method: "POST",
        headers: {
            "Content-Type": "application/json+protobuf",
            "x-goog-api-key": WAA_API_KEY,
            "x-user-agent": "grpc-web-javascript/0.1",
        },
        body: payload,
        signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) throw new Error(`WAA returned ${res.status}`);

    const data = (await res.json()) as [string?, number?, number?, string?];
    const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = data;

    if (typeof integrityToken !== "string" || !integrityToken) {
        throw new Error("WAA did not return a valid integrity token");
    }

    return {
        integrityToken,
        estimatedTtlSecs: typeof estimatedTtlSecs === "number" ? estimatedTtlSecs : 3600,
        mintRefreshThreshold: typeof mintRefreshThreshold === "number" ? mintRefreshThreshold : 1800,
        websafeFallbackToken: typeof websafeFallbackToken === "string" ? websafeFallbackToken : undefined,
    };
}

// --- Public API ---

/**
 * Create (or reuse) a BotGuard integrity session for the given visitorData.
 * Returns null on any failure without throwing.
 */
export async function createIntegrityToken(
    visitorData: string
): Promise<IntegritySession | null> {
    if (cachedSession && cachedSession.visitorData === visitorData && Date.now() < cachedSession.expiresAt) {
        return cachedSession.session;
    }

    try {
        const { botguardResponse, webPoSignalOutput } = await runVm();
        const integrity = await getIntegrityToken(visitorData, botguardResponse);

        const session: IntegritySession = { ...integrity, webPoSignalOutput };
        const ttlMs = Math.min(
            MAX_INTEGRITY_TTL_MS,
            Math.max(60_000, integrity.estimatedTtlSecs * 1000)
        );
        cachedSession = { visitorData, session, expiresAt: Date.now() + ttlMs };

        return session;
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLog(`createIntegrityToken: ${message}`);
        return null;
    }
}

/**
 * Mint a PO-token pair for the given video using an integrity session.
 * Returns null on any failure without throwing. Never logs token bodies.
 *
 * The playerToken is placed in `context.serviceIntegrityDimensions.poToken`
 * and the gvsToken is appended to the googlevideo URL as `pot=<token>`.
 */
export async function mintPoToken(
    integrity: IntegritySession,
    visitorData: string,
    videoId: string
): Promise<PoTokenPair | null> {
    try {
        const minter = await WebPoMinter.create(
            integrity as never,
            integrity.webPoSignalOutput
        );

        const playerToken = await minter.mintAsWebsafeString(visitorData);
        const gvsToken = await minter.mintAsWebsafeString(videoId);

        if (!playerToken || !gvsToken) return null;

        return { playerToken, gvsToken };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLog(`mintPoToken: ${message}`);
        return null;
    }
}

/** Drop the cached integrity session (e.g. when the visitorData rotates). */
export function resetIntegritySession(): void {
    cachedSession = null;
}
