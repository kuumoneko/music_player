import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Shuffle, Track } from "../../../../src/shared/types.ts";
import { getUserData, writeUserData } from "../../../../src/bun/db/index.ts";
import db from "../../../../src/bun/db/setup.ts";
import { QueueManager } from "../../../../src/bun/queue/manager.ts";


// The test preload redirects the sqlite data directory to a throwaway folder,
// so this file never touches the real app database or the network.

let clock = 0;
const realNow = Date.now;

beforeEach(() => {
  writeUserData("currentPlaying", null as any);
  writeUserData("playQueue", []);
  writeUserData("manualQueue", []);
  writeUserData("nextfrom", "");
  writeUserData("shuffle", Shuffle.Disable);
  // Fixed per-test clock that jumps far ahead between tests, keeping the
  // module-level rate-limit map deterministic without disabling rate limits.
  clock += 1_000_000;
  Date.now = () => clock;
});

afterAll(() => {
  Date.now = realNow;
});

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
      fetchTrack: async (ids: string[]) => {
        return ids.map((id) => ({
          id,
          name: `song-${id}`,
          duration: 100,
          thumbnail: "t",
          artist: [{ name: "A", id: "1" }],
        }));
      },
      refetchTrack: async (id: string) => ({
        id,
        name: `song-${id}`,
        duration: 100,
        thumbnail: "t",
        artist: [{ name: "A", id: "1" }],
      }),
      fetchArtist: async (_id: string) => ({ tracks: [] as Track[] }),
      fetchPlaylist: async (_id: string) => ({ tracks: [] as Track[] }),
    },
    googleAuth: { init: async () => {}, authState: null, hasCredentials: false },
    status: null,
  };
}

function makeManager(): QueueManager {
  const player = makeFakePlayer();
  return new QueueManager(player);
}

describe("addToQueue / playNext (7.1)", () => {
  test("addToQueue appends and de-duplicates", () => {
    const qm = makeManager();
    qm.loadManualQueue();
    const entry = "youtube:track:abc123";
    qm.addToQueue(entry);
    expect(qm.getManualQueue()).toEqual([entry]);
    // Adding the same entry again should not duplicate
    qm.addToQueue(entry);
    expect(qm.getManualQueue()).toEqual([entry]);
  });

  test("playNext prepends and de-duplicates existing entries", () => {
    const qm = makeManager();
    qm.loadManualQueue();
    const existing = "youtube:track:aaa";
    const newEntry = "youtube:track:zzz";
    qm.addToQueue(existing);
    qm.playNext(newEntry);
    const queue = qm.getManualQueue();
    expect(queue[0]).toBe(newEntry);
    expect(queue[1]).toBe(existing);
    // playNext on an already-queued entry moves it to front
    qm.playNext(existing);
    const queue2 = qm.getManualQueue();
    expect(queue2[0]).toBe(existing);
    expect(queue2[1]).toBe(newEntry);
  });
});

describe("setManualQueue persistence (7.1)", () => {
  test("writes both manualQueue and playQueue keys", () => {
    const qm = makeManager();
    const entries = ["youtube:track:a", "youtube:track:b"];
    qm.setManualQueue(entries);
    expect(getUserData("manualQueue")).toEqual(entries);
    expect(getUserData("playQueue")).toEqual(entries);
  });

  test("de-duplicates on setManualQueue", () => {
    const qm = makeManager();
    const entries = ["youtube:track:a", "youtube:track:a", "youtube:track:b"];
    qm.setManualQueue(entries);
    expect(qm.getManualQueue()).toEqual(["youtube:track:a", "youtube:track:b"]);
  });
});

describe("loadManualQueue fallback (7.1)", () => {
  test("uses manualQueue when present", () => {
    writeUserData("manualQueue", ["youtube:track:x"]);
    const qm = makeManager();
    qm.loadManualQueue();
    expect(qm.getManualQueue()).toEqual(["youtube:track:x"]);
  });

  test("falls back to legacy playQueue when manualQueue is absent", () => {
    // Delete manualQueue so getUserData returns null (not []), triggering fallback.
    db.run("DELETE FROM user_data WHERE key = 'manualQueue';");
    writeUserData("playQueue", ["youtube:track:y"]);
    const qm = makeManager();
    qm.loadManualQueue();
    expect(qm.getManualQueue()).toEqual(["youtube:track:y"]);
  });

  test("filters out invalid entries on load", () => {
    writeUserData("manualQueue", ["valid:entry:ok", "badstring", "too:many:cols:extra"]);
    const qm = makeManager();
    qm.loadManualQueue();
    expect(qm.getManualQueue()).toEqual(["valid:entry:ok"]);
  });
});

describe("consumeManual (7.1)", () => {
  test("shifts only when head matches the given id", () => {
    const qm = makeManager();
    qm.loadManualQueue();
    qm.addToQueue("youtube:track:aaa");
    qm.addToQueue("youtube:track:bbb");
    // Should not shift — head is aaa, not bbb
    const shifted1 = qm.consumeManual("bbb");
    expect(shifted1).toBe(false);
    expect(qm.getManualQueue()).toEqual(["youtube:track:aaa", "youtube:track:bbb"]);
    // Should shift — head matches
    const shifted2 = qm.consumeManual("aaa");
    expect(shifted2).toBe(true);
    expect(qm.getManualQueue()).toEqual(["youtube:track:bbb"]);
  });

  test("returns false on empty queue", () => {
    const qm = makeManager();
    qm.loadManualQueue();
    expect(qm.consumeManual("any")).toBe(false);
  });
});

describe("toggleShuffle does not mutate manualQueue (7.1)", () => {
  test("getManualQueue is byte-identical after toggleShuffle", async () => {
    const qm = makeManager();
    qm.loadManualQueue();
    qm.addToQueue("youtube:track:a");
    qm.addToQueue("youtube:track:b");
    writeUserData("nextfrom", "artist:artist:art1");
    await qm.toggleShuffle(true, "a");
    const afterShuffle = qm.getManualQueue();
    await qm.toggleShuffle(false, "a");
    const afterUnshuffle = qm.getManualQueue();
    expect(afterShuffle).toEqual(["youtube:track:a", "youtube:track:b"]);
    expect(afterUnshuffle).toEqual(["youtube:track:a", "youtube:track:b"]);
  });
});
