import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { MusicSource, MusicType, Shuffle, Track } from "../../../../src/shared/types.ts";
import { writeUserData } from "../../../../src/bun/db/index.ts";
import { QueueManager } from "../../../../src/bun/queue/manager.ts";

let clock = 0;
const realNow = Date.now;

beforeEach(() => {
  writeUserData("currentPlaying", null as any);
  writeUserData("playQueue", []);
  writeUserData("manualQueue", []);
  writeUserData("nextfrom", "");
  writeUserData("shuffle", Shuffle.Disable);
  writeUserData("playedTrack", []);
  writeUserData("batchQueue", []);
  // Fixed per-test clock that jumps far ahead between tests.
  clock += 1_000_000;
  Date.now = () => clock;
});

afterAll(() => {
  Date.now = realNow;
});

const NEXTFROM = `${MusicSource.Youtube}:${MusicType.Playlist}:pl1`;
const ARTIST_FROM = `${MusicSource.Youtube}:${MusicType.Artist}:art99`;

function makeFakePlayer(): any {
  return {
    player: {
      isReady: true,
      next: async () => {},
      previous: async () => {},
      togglePlayPause: async () => {},
      seekTo: () => {},
      setRepeat: () => {},
      insertNext: () => {},
      getQueue: () => {},
      setPreloadNext: async () => null,
      recoveryToken: 0,
      pendingSeekToken: null,
      recoveryActive: false,
    },
    youtubeDataAPI: {
      fetchArtist: async (_id: string) => ({ tracks: [] as Track[] }),
      fetchPlaylist: async (_id: string) => ({ tracks: [] as Track[] }),
    },
    googleAuth: { init: async () => {}, authState: null, hasCredentials: false },
    status: null,
  };
}

function makeManager(): { qm: QueueManager; player: any } {
  const player = makeFakePlayer();
  return { qm: new QueueManager(player), player };
}

function stubTracks(player: any, tracks: Track[]) {
  player.youtubeDataAPI.fetchArtist = async (_id: string) => ({ tracks });
  player.youtubeDataAPI.fetchPlaylist = async (_id: string) => ({ tracks });
}

function makeTracks(count: number): Track[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `id${i}`,
    name: `Song ${i}`,
    duration: 180,
    thumbnail: `thumb-${i}`,
    source: MusicSource.Youtube,
    artist: [{ name: `Artist ${i}`, id: `art${i}` }],
    releasedDate: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
}

const entryFor = (id: string) => `${MusicSource.Youtube}:${MusicType.Track}:${id}`;

// ---------------------------------------------------------------------------
// ensureContext
// ---------------------------------------------------------------------------

describe("ensureContext (7.2)", () => {
  test("stores every fetched track in cache.orderedTracks", async () => {
    const { qm, player } = makeManager();
    const tracks = makeTracks(120);
    stubTracks(player, tracks);
    const cache = await qm.ensureContext(NEXTFROM, true);
    expect(cache).not.toBeNull();
    expect(cache!.orderedTracks.length).toBe(120);
    expect(cache!.hydratedCount).toBe(50);
    expect(cache!.nextPageToken).toBe("hydrate:50");
  });

  test("artist contexts are ordered by releasedDate DESC", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(10));
    const cache = await qm.ensureContext(ARTIST_FROM, true);
    expect(cache).not.toBeNull();
    // makeTracks dates ascend with index, so the newest (id9) comes first.
    expect(cache!.orderedTracks[0].id).toBe("id9");
    expect(cache!.orderedTracks[cache!.orderedTracks.length - 1].id).toBe("id0");
  });

  test("returns null when the fetch yields no tracks", async () => {
    const { qm } = makeManager();
    const cache = await qm.ensureContext(NEXTFROM, true);
    expect(cache).toBeNull();
  });

  test("returns null for a lone track nextfrom", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(10));
    const cache = await qm.ensureContext(`${MusicSource.Youtube}:${MusicType.Track}:vid1`, true);
    expect(cache).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// rebuildContext: non-shuffle keeps natural order after currentId
// ---------------------------------------------------------------------------

describe("rebuildContext non-shuffle order (7.2)", () => {
  test("orderedTracks after currentId are in natural order", async () => {
    const { qm, player } = makeManager();
    const tracks = makeTracks(10);
    stubTracks(player, tracks);
    const result = await qm.rebuildContext(NEXTFROM, "id3");
    expect(result).toEqual(tracks.slice(4).map((t) => entryFor(t.id)));
  });

  test("excludeLastId removes it from the rebuilt queue", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(10));
    const result = await qm.rebuildContext(NEXTFROM, "id0", { excludeLastId: "id5" });
    const ids = result.map((e) => e.split(":")[2]);
    expect(ids).not.toContain("id5");
    expect(ids).not.toContain("id0");
  });

  test("fetches when the cache is empty", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(10));
    qm.invalidateContextCache();
    const result = await qm.rebuildContext(NEXTFROM, "id0");
    expect(result.length).toBe(9); // 10 tracks minus currentId id0
  });
});

// ---------------------------------------------------------------------------
// rebuildContext: shuffle excludes currentId and excludeLastId
// ---------------------------------------------------------------------------

describe("rebuildContext shuffle excludes IDs (7.2)", () => {
  test("currentId is excluded from the shuffled result", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    writeUserData("shuffle", Shuffle.Enable);
    const result = await qm.rebuildContext(NEXTFROM, "id10");
    const ids = result.map((e) => e.split(":")[2]);
    expect(ids).not.toContain("id10");
    expect(result.length).toBe(19);
  });

  test("excludeLastId is also excluded from the shuffled result", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    writeUserData("shuffle", Shuffle.Enable);
    const result = await qm.rebuildContext(NEXTFROM, "id10", { excludeLastId: "id15" });
    const ids = result.map((e) => e.split(":")[2]);
    expect(ids).not.toContain("id10");
    expect(ids).not.toContain("id15");
    expect(result.length).toBe(18);
  });

  test("shuffled result is not in natural order", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    writeUserData("shuffle", Shuffle.Enable);
    const result = await qm.rebuildContext(NEXTFROM, "id0", { excludeLastId: "id1" });
    const natural = makeTracks(20)
      .map((t) => t.id)
      .filter((id) => id !== "id0" && id !== "id1");
    const resultIds = result.map((e) => e.split(":")[2]);
    expect(resultIds.join(",")).not.toBe(natural.join(","));
  });
});

// ---------------------------------------------------------------------------
// refillContext
// ---------------------------------------------------------------------------

describe("refillContext (7.2)", () => {
  test("is a no-op while manualQueue is non-empty", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(100));
    await qm.rebuildContext(NEXTFROM, "id0");
    qm.playNext(entryFor("manual1"));
    const before = qm.getContextQueue();
    let emitted = false;
    await qm.refillContext(() => { emitted = true; });
    expect(qm.getContextQueue()).toEqual(before);
    expect(emitted).toBe(false);
  });

  test("hydrates the next page when the window runs thin", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(100));
    writeUserData("shuffle", Shuffle.Disable);
    await qm.rebuildContext(NEXTFROM, "id0");
    const cache = (qm as any).contextCache;
    (qm as any).contextQueue = [];
    cache.hydratedCount = 50;
    cache.nextPageToken = "hydrate:50";
    await qm.refillContext(() => {});
    expect(qm.getContextQueue().length).toBe(50); // second page
  });
});

// ---------------------------------------------------------------------------
// invalidateContextCache
// ---------------------------------------------------------------------------

describe("invalidateContextCache (7.2)", () => {
  test("clears cache and contextQueue for a matching nextfrom", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    await qm.rebuildContext(NEXTFROM, "id0");
    expect((qm as any).contextCache).not.toBeNull();
    qm.invalidateContextCache(NEXTFROM);
    expect((qm as any).contextCache).toBeNull();
    expect(qm.getContextQueue()).toEqual([]);
  });

  test("leaves the cache intact for a different nextfrom", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    await qm.rebuildContext(NEXTFROM, "id0");
    qm.invalidateContextCache(`${MusicSource.Youtube}:${MusicType.Artist}:other`);
    expect((qm as any).contextCache).not.toBeNull();
  });

  test("without arguments always clears", async () => {
    const { qm, player } = makeManager();
    stubTracks(player, makeTracks(20));
    await qm.rebuildContext(NEXTFROM, "id0");
    qm.invalidateContextCache();
    expect((qm as any).contextCache).toBeNull();
    expect(qm.getContextQueue()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ensureContext TTL caching
// ---------------------------------------------------------------------------

describe("ensureContext TTL caching (7.2)", () => {
  test("returns the cached object without re-fetching within TTL", async () => {
    const { qm, player } = makeManager();
    let fetchCount = 0;
    const tracks = makeTracks(10);
    player.youtubeDataAPI.fetchArtist = async (_id: string) => ({ tracks });
    player.youtubeDataAPI.fetchPlaylist = async (_id: string) => {
      fetchCount++;
      return ({ tracks });
    };
    const cache1 = await qm.ensureContext(NEXTFROM);
    const cache2 = await qm.ensureContext(NEXTFROM);
    expect(fetchCount).toBe(1);
    expect(cache2).toBe(cache1);
  });

  test("force refresh bypasses the cache", async () => {
    const { qm, player } = makeManager();
    let fetchCount = 0;
    const tracks = makeTracks(10);
    player.youtubeDataAPI.fetchArtist = async (_id: string) => ({ tracks });
    player.youtubeDataAPI.fetchPlaylist = async (_id: string) => {
      fetchCount++;
      return ({ tracks });
    };
    await qm.ensureContext(NEXTFROM);
    await qm.ensureContext(NEXTFROM, true);
    expect(fetchCount).toBe(2);
  });
});
