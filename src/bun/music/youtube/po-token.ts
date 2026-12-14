import {
  createIntegrityToken,
  mintPoToken,
  resetIntegritySession,
  type PoTokenPair,
} from "./botguard.ts";
import { writeLogs } from "../../db/index.ts";

interface CachedToken {
  playerToken: string;
  gvsToken: string;
  expiresAt: number;
  lastAccessed: number;
}

const DEFAULT_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours
const MAX_CACHE_SIZE = 128;

/**
 * Caches PO tokens per videoId with single-flight deduplication, TTL expiry,
 * bounded eviction (LRU), and global mutex for challenge creation.
 *
 * All failures return null — callers should treat a null result as "try again".
 * No token values are ever exposed outside this module.
 */
export class PoTokenProvider {
  private cache = new Map<string, CachedToken>();
  private pending = new Map<string, Promise<PoTokenPair | null>>();
  private ttlMs: number;
  private maxCacheSize: number;
  private busy = false;
  private _botguardEnabled = true;

  /** Lazy reference to the YouTube session — used to get visitorData on-demand. */
  private _session: { getVisitorData?(): string } | undefined;

  /** Direct visitorData setter (for backward compat / testing). */
  private visitorData: string | undefined;

  constructor(
    opts?: { ttlMs?: number; maxCacheSize?: number } & Partial<PoTokenProvider>,
  ) {
    this.ttlMs = opts?.ttlMs || DEFAULT_TTL_MS;
    this.maxCacheSize = opts?.maxCacheSize || MAX_CACHE_SIZE;
    if (opts) {
      // Allow injection for testing.
      if ("_createIntegrityToken" in opts)
        (this as unknown as Record<string, unknown>)["_createIntegrityToken"] =
          (opts as any)["_createIntegrityToken"];
      if ("_mintPoToken" in opts)
        (this as unknown as Record<string, unknown>)["_mintPoToken"] =
          (opts as any)["_mintPoToken"];
    }
  }

  private _createIntegrityToken = createIntegrityToken;
  private _mintPoToken = mintPoToken;

  initSession(session: { getVisitorData?(): string; onReset(cb: () => void): () => void }): void {
    if (session.getVisitorData) {
      this._session = session;
    }
    // When the session resets (e.g., after invalidateAndEnsure), clear all cached tokens.
    session.onReset(() => this.reset());
  }

  setBotguardEnabled(enabled: boolean): void {
    this._botguardEnabled = enabled;
  }

  getBotguardEnabled(): boolean {
    return this._botguardEnabled;
  }

  private getVisitorData(): string | undefined {
    // Direct field takes priority (for backward compat / testing).
    if (this.visitorData) return this.visitorData;
    const s = this._session;
    if (!s || !s.getVisitorData) return undefined;
    const vd = s.getVisitorData();
    return vd && vd.length > 0 ? vd : undefined;
  }

  /**
   * Get a PO-token pair for the given videoId. Returns cached value if valid,
   * or mints a fresh one via single-flight deduplication.
   *
   * Never throws — returns null on failure.
   */
  async get(videoId: string): Promise<PoTokenPair | null> {
    if (!this._botguardEnabled) return null;
    const cached = this.peek(videoId);
    if (cached) return cached;

    // Single-flight: if someone else is already minting for this videoId,
    // share their promise.
    const existing = this.pending.get(videoId);
    if (existing) return existing;

    // Guard against concurrent challenge-creation (BotGuard VM is not reentrant).
    if (this.busy) {
      // Wait briefly and retry once.
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const retry = this.peek(videoId);
      if (retry) return retry;
      // Fall through to wait for the pending call.
    }

    const promise = (async () => {
      // Get visitorData right before minting — always up-to-date from the session.
      const visitorData = this.getVisitorData();
      if (!visitorData) {
        writeLogs([
          { type: "error", message: `PoTokenProvider: no visitorData` },
        ]);
        return null;
      }

      try {
        this.busy = true;

        // Step 1: Create integrity token (BotGuard flow).
        const integrityToken = await this._createIntegrityToken(visitorData);
        if (!integrityToken) {
          writeLogs([
            { type: "info", message: `PoTokenProvider: failed to create integrity token` },
          ]);
          return null;
        }

        // Step 2: Mint PO tokens using the integrity token.
        const pair = await this._mintPoToken(integrityToken, visitorData, videoId);

        if (pair) {
          this.insert(videoId, {
            ...pair,
            expiresAt: Date.now() + this.ttlMs,
            lastAccessed: Date.now(),
          });
        } else {
          writeLogs([
            { type: "info", message: `PoTokenProvider: failed to mint PO tokens` },
          ]);
        }

        return pair;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        writeLogs([
          { type: "error", message: `PoTokenProvider: ${message}` },
        ]);
        return null;
      } finally {
        this.busy = false;
        this.pending.delete(videoId);
      }
    })();

    this.pending.set(videoId, promise);
    return promise.finally(() => {
      this.pending.delete(videoId);
    });
  }

  private peek(videoId: string): PoTokenPair | null {
    const entry = this.cache.get(videoId);
    if (!entry) return null;

    // Check TTL.
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(videoId);
      return null;
    }

    // Update access time for LRU tracking.
    entry.lastAccessed = Date.now();
    return { playerToken: entry.playerToken, gvsToken: entry.gvsToken };
  }

  /** Insert a new token into the cache, evicting oldest entries if needed. */
  private insert(videoId: string, entry: CachedToken): void {
    // Evict if at capacity.
    if (this.cache.size >= this.maxCacheSize) {
      // Find the least-recently-accessed entry and remove it.
      let minKey: string | undefined;
      let minTs = Infinity;
      for (const [k, v] of this.cache) {
        if (v.lastAccessed < minTs) {
          minTs = v.lastAccessed;
          minKey = k;
        }
      }
      if (minKey) this.cache.delete(minKey);
    }

    this.cache.set(videoId, entry);
  }

  /** Invalidate a single video's cached tokens. */
  invalidate(videoId: string): void {
    this.cache.delete(videoId);
    this.pending.delete(videoId);
  }

  /** Reset all cached state — call when visitorData changes. */
  reset(): void {
    this.cache.clear();
    this.pending.clear();
    resetIntegritySession();
  }

  /** Return all cache entries as an array (for status reporting). */
  getCachedEntries(): Array<{ videoId: string; lastAccessed: number }> {
    const result: Array<{ videoId: string; lastAccessed: number }> = [];
    for (const [videoId, entry] of this.cache) {
      result.push({ videoId, lastAccessed: entry.lastAccessed });
    }
    return result;
  }
}

// Default singleton instance — register a reset hook so the cache is cleared
// whenever the shared YouTube session rotates (visitorData changes).
const _poTokenSingleton = new PoTokenProvider();

export function initPoTokenSessionHook(
  session: { getVisitorData?(): string; onReset(cb: () => void): () => void },
) {
  if (!(getPoTokenProvider() as any)._initialized) {
    (getPoTokenProvider() as any)._initialized = true;
    getPoTokenProvider().initSession(session);
  }
}

export function getPoTokenProvider(): PoTokenProvider {
  return _poTokenSingleton;
}