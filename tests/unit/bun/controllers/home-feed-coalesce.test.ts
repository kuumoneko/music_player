import { beforeEach, describe, expect, test } from "bun:test";
import Player from "../../../../src/bun/music/index.ts";
import { getHomeFeedSections, notifyHomeChanged } from "../../../../src/bun/controllers/home.ts";

/**
 * Minimal mock player — only exposes the properties read by getHomeFeedSections
 * for the "recently_played" key (which reads local DB + YouTube API).
 */
class MockPlayer {
    youtubeDataAPI = {
        fetchTrack: async (_ids: string[]) => [],
        getNewTracks: async (_ids: string[]) => [],
    } as any;
    local = undefined;
}

describe("getHomeFeedSections concurrent coalescing", () => {
    beforeEach(() => {
        notifyHomeChanged();
    });

    test("two callers for the same key share the in-flight job and both receive the update", async () => {
        const player = new MockPlayer() as unknown as typeof Player.prototype;
        const pin = ["youtube:artist:abc123"];

        const [result1, result2] = await Promise.all([
            getHomeFeedSections(["recently_played"], player, pin),
            getHomeFeedSections(["recently_played"], player, pin),
        ]);

        // Both results should have exactly one update (the coalesced one).
        expect(result1.updates).toHaveLength(1);
        expect(result2.updates).toHaveLength(1);
        // Both updates should be identical.
        expect(result1.updates[0]).toEqual(result2.updates[0]);
        expect(result1.updates[0].key).toBe("recently_played");
    });

    test("notifyHomeChanged increments generation and invalidates in-flight jobs", async () => {
        const player = new MockPlayer() as unknown as typeof Player.prototype;
        const pin = ["youtube:artist:def456"];

        // Start a job and immediately invalidate it.
        const jobPromise = getHomeFeedSections(["recently_played"], player, pin);
        notifyHomeChanged();
        const result = await jobPromise;

        // After invalidation, the in-flight job should be skipped and no
        // update should be emitted (generation mismatch).
        expect(result.updates).toHaveLength(0);
    });

    test("concurrent callers for different keys each get their own update", async () => {
        const player = new MockPlayer() as unknown as typeof Player.prototype;
        const pin = ["youtube:artist:xyz789"];

        const [result1, result2] = await Promise.all([
            getHomeFeedSections(["recently_played"], player, pin),
            getHomeFeedSections(["browse"], player, pin),
        ]);

        expect(result1.updates).toHaveLength(1);
        expect(result2.updates).toHaveLength(1);
        expect(result1.updates[0].key).toBe("recently_played");
        expect(result2.updates[0].key).toBe("browse");
    });
});
