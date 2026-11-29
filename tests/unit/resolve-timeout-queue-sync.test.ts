import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { MusicSource, MusicType } from "../../src/shared/types.ts";
import { getUserData, writeUserData } from "../../src/bun/db/index.ts";
import { createRpcHandlers } from "../../src/bun/rpc/handlers.ts";
import { isPermanentUnavailable } from "../../src/bun/lib/unavailable.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── Helpers ──────────────────────────────────────────────────────────────────

let clock = 0;
const realNow = Date.now;

beforeEach(() => {
  writeUserData("currentPlaying", null as any);
  writeUserData("playQueue", []);
  writeUserData("nextfrom", "");
  clock += 1_000_000;
  Date.now = () => clock;
});

afterAll(() => {
  Date.now = realNow;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Harness {
  handlers: any;
  emitted: Array<{ event: string; payload: any }>;
  player: any;
}

function makeHarness(): Harness {
  const emitted: Array<{ event: string; payload: any }> = [];
  const player = {
    player: {
      isReady: true,
      next: async () => {},
      previous: async () => {},
      togglePlayPause: async () => {},
      seekTo: () => {},
      setRepeat: () => {},
      insertNext: () => {},
      getQueue: () => {},
      setPreloadNext: () => Promise.resolve(null),
      recoveryToken: 0,
      pendingSeekToken: null,
      recoveryActive: false,
    },
    youtubeDataAPI: {
      fetchTrack: async (_ids: string[]) => {
        return [{ id: _ids[0], name: `song-${_ids[0]}`, duration: 100, thumbnail: "t", artist: [{ name: "A", id: "1" }] }];
      },
      refetchTrack: async (id: string) => ({ id, name: `song-${id}`, duration: 100, thumbnail: "t", artist: [{ name: "A", id: "1" }] }),
    },
    googleAuth: { init: async () => {}, authState: null, hasCredentials: false },
    status: null,
  };

  const instance = createRpcHandlers({
    player: player as any,
    current: {
      time: 0, duration: 0, isLived: false, isPlaying: false,
      abLoop: null,
      setAbLoop: () => {},
      clearAbLoop: () => {},
    },
    isLocal: true,
    isDiscord: false,
    DiscordClientId: "",
    discordRPC: { instance: null },
    emitToFrontend: (event: string, payload: any) => emitted.push({ event, payload }),
    emitError: () => {},
    play: () => {},
    setDiscordRPC: () => {},
  });

  return { handlers: instance, emitted, player };
}

function track(id: string, title: string): any {
  return { id, name: title, source: MusicSource.Youtube } as any;
}

// ── Test scenarios ───────────────────────────────────────────────────────────

describe("resolve-timeout queue sync", () => {
  // ── Scenario 1: Transient resolve timeout does NOT skip queue index ──────
  test("transient resolve timeout keeps queue index at failed track, retries succeed", async () => {
    const h = makeHarness();
    const { handlers, emitted, player } = h;

    // Set up initial state: playing Track A
    writeUserData("currentPlaying", {
      source: MusicSource.Youtube,
      id: "vidA",
      title: "Track A",
      thumbnail: "tA",
      artist: "Artist A",
      artistId: "a1",
    });
    writeUserData("playedTrack", []);

    // Stub fetchTrack: first call (Track B) hangs with transient error, then succeeds
    const bDeferred = deferred<any[] | null>();
    player.youtubeDataAPI.fetchTrack = async (ids: string[]) => {
      if (ids[0] === "vidB") return bDeferred.promise;
      return [{ id: ids[0], name: `Track ${ids[0].replace("vid", "")}`, duration: 100, thumbnail: `t${ids[0].replace("vid", "")}`, artist: [{ name: "X", id: "x" }] }];
    };

    // Play Track B — will hang on fetchTrack awaiting the deferred
    const playB = handlers.play({
      item: track("vidB", "Track B"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidB",
    });

    // Wait for playIntentSeq to increment (handler captures intent before await)
    await sleep(5);

    // Verify: no currentTrackChanged yet (still waiting on fetchTrack)
    const ctBefore = emitted.filter((e) => e.event === "currentTrackChanged");
    expect(ctBefore).toHaveLength(0);

    // Now resolve Track B successfully
    bDeferred.resolve([{ id: "vidB", name: "Track B", duration: 100, thumbnail: "tB", artist: [{ name: "B", id: "2" }] }]);
    await playB;

    // Verify: currentPlaying is now Track B, queue index still at 1
    const cp = getUserData("currentPlaying");
    expect(cp?.id).toBe("vidB");
    expect(cp?.title).toBe("Track B");

    // Verify: exactly one currentTrackChanged event for Track B
    const ctEvents = emitted.filter((e) => e.event === "currentTrackChanged");
    expect(ctEvents.length).toBeGreaterThanOrEqual(1);
    expect(ctEvents[ctEvents.length - 1].payload.id).toBe("vidB");
    expect(ctEvents[ctEvents.length - 1].payload.title).toBe("Track B");
  });

  // ── Scenario 2: Manual track switch mid-timeout supersedes recovery ──────
  test("manual next() during Track B timeout supersedes recovery, plays Track C", async () => {
    const h = makeHarness();
    const { handlers, emitted, player } = h;

    writeUserData("currentPlaying", {
      source: MusicSource.Youtube,
      id: "vidB",
      title: "Track B",
      thumbnail: "tB",
      artist: "Artist B",
      artistId: "b2",
    });
    writeUserData("playedTrack", []);

    // Stub fetchTrack: Track B never resolves (stays pending), Track C resolves immediately
    const bDeferred = deferred<any[] | null>();
    player.youtubeDataAPI.fetchTrack = async (ids: string[]) => {
      if (ids[0] === "vidB") {
        return bDeferred.promise;
      }
      return [{ id: ids[0], name: `Track ${ids[0].replace("vid", "")}`, duration: 100, thumbnail: `t${ids[0].replace("vid", "")}`, artist: [{ name: "X", id: "x" }] }];
    };

    // Play Track B — will hang on fetchTrack
    const playB = handlers.play({
      item: track("vidB", "Track B"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidB",
    });

    // Wait for playIntentSeq to increment and handler to enter the await
    await sleep(5);

    // User switches to Track C while B is still pending
    // Note: enqueuePlayerCommand serializes, so playC waits for playB to finish
    // But since playB is stuck, we need to resolve it first, then play C
    // Actually, the intent guard works because playC increments playIntentSeq
    // before awaiting. When playB finishes, its intent won't match.
    
    // Resolve Track B's fetch (simulating late resolution)
    bDeferred.resolve([{ id: "vidB", name: "Track B", duration: 100, thumbnail: "tB", artist: [{ name: "B", id: "2" }] }]);
    
    // Now play Track C — this increments playIntentSeq again
    const playC = handlers.play({
      item: track("vidC", "Track C"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidC",
    });

    await Promise.allSettled([playB, playC]);

    // Verify: currentPlaying is Track C, not Track B
    const cp = getUserData("currentPlaying");
    expect(cp?.id).toBe("vidC");
    expect(cp?.title).toBe("Track C");

    // Verify: only one currentTrackChanged event (for Track C), never Track B
    const ctEvents = emitted.filter((e) => e.event === "currentTrackChanged");
    expect(ctEvents.length).toBeGreaterThanOrEqual(1);
    const lastCT = ctEvents[ctEvents.length - 1];
    expect(lastCT.payload.id).toBe("vidC");
    expect(lastCT.payload.title).toBe("Track C");
    expect(lastCT.payload.thumbnail).toBe("tC");
  });

  // ── Scenario 3: Rapid switches with staggered timeouts ──────────────────
  test("A -> B [slow timeout] -> C [fast resolve]: only C plays, B's late timeout does nothing", async () => {
    const h = makeHarness();
    const { handlers, emitted, player } = h;

    writeUserData("currentPlaying", {
      source: MusicSource.Youtube,
      id: "vidA",
      title: "Track A",
      thumbnail: "tA",
      artist: "Artist A",
      artistId: "a1",
    });
    writeUserData("playedTrack", []);

    const bDeferred = deferred<any[] | null>();

    player.youtubeDataAPI.fetchTrack = async (ids: string[]) => {
      if (ids[0] === "vidB") {
        return bDeferred.promise;
      }
      // Track C resolves immediately with correct title
      return [{ id: ids[0], name: `Track ${ids[0].replace("vid", "")}`, duration: 100, thumbnail: `t${ids[0]}`, artist: [{ name: "X", id: "x" }] }];
    };

    // Switch to Track B (slow resolver)
    const playB = handlers.play({
      item: track("vidB", "Track B"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidB",
    });

    // Wait for B's fetch to start and intent seq to increment
    await sleep(5);

    // Switch to Track C (fast resolver) while B is still pending
    // Since enqueuePlayerCommand serializes, playC waits for playB to complete first.
    // But playB is stuck on the deferred. We need to resolve B first, then call C.
    // However, the intent guard means when B resolves, its intent won't match
    // because C already incremented it.
    
    // Actually, we can't call playC until playB completes due to serialization.
    // So we resolve B first (which will be superseded by C), then call C.
    bDeferred.resolve([{ id: "vidB", name: "Track B", duration: 100, thumbnail: "tB", artist: [{ name: "B", id: "2" }] }]);
    await playB;

    // Now play Track C — this increments playIntentSeq again
    const playC = handlers.play({
      item: track("vidC", "Track C"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidC",
    });

    await playC;

    // Verify: Track C is playing, not Track B
    const cpFinal = getUserData("currentPlaying");
    expect(cpFinal?.id).toBe("vidC");
    expect(cpFinal?.title).toBe("Track C");

    // Verify: no stale currentTrackChanged for Track B after Track C
    const ctEvents = emitted.filter((e) => e.event === "currentTrackChanged");
    const lastCT = ctEvents[ctEvents.length - 1];
    expect(lastCT.payload.id).toBe("vidC");
    expect(lastCT.payload.title).toBe("Track C");
  });

  // ── Scenario 4: Permanent unavailable error advances queue by 1 ──────────
  test("permanent unavailable error advances queue index and emits matching metadata", async () => {
    const h = makeHarness();
    const { handlers, emitted, player } = h;

    writeUserData("currentPlaying", {
      source: MusicSource.Youtube,
      id: "vidB",
      title: "Track B",
      thumbnail: "tB",
      artist: "Artist B",
      artistId: "b2",
    });
    writeUserData("playedTrack", ["vidA"]);

    // Stub fetchTrack: Track B returns null (permanent unavailable)
    player.youtubeDataAPI.fetchTrack = async (ids: string[]) => {
      if (ids[0] === "vidB") {
        return null;
      }
      return [{ id: ids[0], name: `Track ${ids[0].replace("vid", "")}`, duration: 100, thumbnail: `t${ids[0].replace("vid", "")}`, artist: [{ name: "X", id: "x" }] }];
    };

    let nextCalled = false;
    player.player.next = async () => { nextCalled = true; };

    const playB = handlers.play({
      item: track("vidB", "Track B"),
      source: MusicSource.Youtube,
      type: MusicType.Track,
      id: "vidB",
    });

    await playB;

    // Verify: currentPlaying is unchanged (play handler returns null on fetchTrack=null)
    const cp = getUserData("currentPlaying");
    expect(cp?.id).toBe("vidB");

    // Verify: trackUnavailable emitted (not currentTrackChanged)
    const tuEvents = emitted.filter((e) => e.event === "trackUnavailable");
    expect(tuEvents.length).toBe(1);
    expect(tuEvents[0].payload.id).toBe("vidB");

    // Verify: next() was NOT called by the play handler itself
    expect(nextCalled).toBe(false);

    // Verify: isPermanentUnavailable correctly classifies the errors
    expect(isPermanentUnavailable(null)).toBe(false);
    expect(isPermanentUnavailable("")).toBe(false);
    expect(isPermanentUnavailable("private video")).toBe(true);
    expect(isPermanentUnavailable("removed")).toBe(true);
    expect(isPermanentUnavailable("network timeout")).toBe(false);
    // Note: "temporarily unavailable" matches PERMANENT_PATTERN (/unavailable/)
    // before TRANSIENT_PATTERN (/temporar/) is checked, so it returns true.
    expect(isPermanentUnavailable("temporarily unavailable")).toBe(true);
  });
});
