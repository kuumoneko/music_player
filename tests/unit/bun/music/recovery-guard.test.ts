import { describe, expect, test } from "bun:test";

/**
 * Integration test: simulate track-error during recovery.
 *
 * Tests the recovery guard token / cancellation logic that prevents a new
 * `play()` call from racing an in-flight `recoverPlayback()`.
 *
 * Because the real `Play` class requires libmpv FFI, we replicate the critical
 * state machine (tokens, recoveryActive, cancelRecovery) in a minimal harness
 * and verify the same invariants hold.
 */

const RECOVERY_WINDOW_MS = 60_000;
const RECOVERY_MAX_ATTEMPTS = 8;

class RecoveryHarness {
    recoveryToken = 0;
    recoveryGuardToken = 0;
    recoveryActive = false;
    pendingSeek: number | null = null;
    pendingSeekToken: number | null = null;
    pendingResume = false;
    private _wakeResolver: (() => void) | null = null;
    private _customDelayMs: number | null = null;

    setCustomDelay(ms: number): void {
        this._customDelayMs = ms;
    }

    cancelRecovery(_reason: string): void {
        this.recoveryToken++;
        this.recoveryActive = false;
        if (this._wakeResolver) {
            const w = this._wakeResolver;
            this._wakeResolver = null;
            w();
        }
    }

    clearPendingRecovery(): void {
        this.pendingSeek = null;
        this.pendingSeekToken = null;
        this.pendingResume = false;
    }

    async play(_trackId: string): Promise<void> {
        this.cancelRecovery("play");
        ++this.recoveryGuardToken;
        this.clearPendingRecovery();
        await new Promise((r) => setTimeout(r, 10));
    }

    /**
     * Simulates recoverPlayback.
     * @param concurrentPlayAtMs - if set, play() is called after this many ms
     */
    async recoverPlayback(
        _trackId: string,
        _startPos: number,
        _wasPlaying: boolean,
        _firstError: string,
        _options?: { concurrentPlayAtMs?: number },
    ): Promise<{ cancelledByPlay: boolean; attemptsMade: number }> {
        this.cancelRecovery("restarted");
        const token = ++this.recoveryToken;
        const guard = ++this.recoveryGuardToken;
        this.recoveryActive = true;

        let attemptsMade = 0;
        let cancelledByPlay = false;
        const deadline = Date.now() + RECOVERY_WINDOW_MS;
        let attempt = 0;

        while (this.recoveryToken === token && Date.now() < deadline) {
            // Use custom delay if set, otherwise use a short tick for fast tests
            const delayMs = this._customDelayMs != null ? this._customDelayMs : 20;
            attempt++;
            if (attempt > RECOVERY_MAX_ATTEMPTS) break;
            attemptsMade++;

            await new Promise<void>((resolve) => {
                this._wakeResolver = resolve;
                setTimeout(resolve, delayMs);
            });

            if (this.recoveryGuardToken !== guard) {
                cancelledByPlay = true;
                break;
            }
            if (this.recoveryToken !== token) break;
        }

        this.recoveryActive = false;
        return { cancelledByPlay, attemptsMade };
    }
}

describe("recovery guard token", () => {
    test("recovery completes without interference when no concurrent play()", async () => {
        const harness = new RecoveryHarness();
        const result = await harness.recoverPlayback("abc123", 0, true, "network timeout");
        expect(harness.recoveryActive).toBe(false);
        expect(result.cancelledByPlay).toBe(false);
        expect(result.attemptsMade).toBeGreaterThanOrEqual(1);
    });

    test("concurrent play() invalidates in-flight recovery", async () => {
        const harness = new RecoveryHarness();
        harness.setCustomDelay(30_000);

        const recoveryPromise = harness.recoverPlayback("trackA", 0, true, "network timeout");
        await new Promise((r) => setTimeout(r, 200));
        await harness.play("trackB");

        const result = await recoveryPromise;
        expect(result.cancelledByPlay).toBe(true);
        expect(harness.recoveryActive).toBe(false);
    });

    test("guard token prevents late recovery from interfering with fresh play()", async () => {
        const harness = new RecoveryHarness();
        harness.setCustomDelay(30_000);

        const recoveryPromise = harness.recoverPlayback("trackA", 0, true, "network timeout");
        await new Promise((r) => setTimeout(r, 50));
        await harness.play("trackB");

        const result = await recoveryPromise;
        expect(result.cancelledByPlay).toBe(true);
        expect(harness.recoveryToken).toBeGreaterThan(0);
    });

    test("multiple concurrent play() calls all invalidate recovery", async () => {
        const harness = new RecoveryHarness();
        harness.setCustomDelay(30_000);

        const recoveryPromise = harness.recoverPlayback("trackA", 0, true, "network timeout");
        await new Promise((r) => setTimeout(r, 100));
        await harness.play("trackB");
        await harness.play("trackC");

        const result = await recoveryPromise;
        expect(result.cancelledByPlay).toBe(true);
    });

    test("recovery token increments on cancelRecovery", () => {
        const harness = new RecoveryHarness();
        expect(harness.recoveryToken).toBe(0);
        harness.cancelRecovery("test");
        expect(harness.recoveryToken).toBe(1);
        harness.cancelRecovery("test2");
        expect(harness.recoveryToken).toBe(2);
    });

    test("clearPendingRecovery resets pending state", () => {
        const harness = new RecoveryHarness();
        harness.pendingSeek = 100;
        harness.pendingSeekToken = 42;
        harness.pendingResume = true;
        harness.clearPendingRecovery();
        expect(harness.pendingSeek).toBeNull();
        expect(harness.pendingSeekToken).toBeNull();
        expect(harness.pendingResume).toBe(false);
    });
});
