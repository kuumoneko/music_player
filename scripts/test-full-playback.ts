/**
 * Manual full-playback verification.
 *
 * Resolves real YouTube stream URLs through the production pipeline (session +
 * PO-token/BotGuard) and checks that googlevideo accepts deep byte-range reads.
 * A response of 403 for a range past the ~1 MiB mark means YouTube is still
 * serving the preview cap; 206 means full-length playback is unlocked.
 *
 * Usage:
 *   bun run test:playback
 *   bun run test:playback -- wBrgVkgeHSY dQw4w9WgXcQ
 *
 * Uses the shared app database (%APPDATA%\KuumoApp) so saved cookies are picked
 * up. Override with KUUMO_DATA_DIR=<dir>.
 *
 * Exit codes: 0 = all videos playable, 1 = at least one check failed.
 */

import { join } from "node:path";

const DATA_DIR = process.env["KUUMO_DATA_DIR"] ?? join(process.env["APPDATA"] ?? "", "KuumoApp");
if (!DATA_DIR) {
    console.error("APPDATA is not set; pass KUUMO_DATA_DIR=<dir> instead.");
    process.exit(1);
}

// Must be set before anything imports the DB setup module.
process.argv.push("--data-dir", DATA_DIR);

const DEFAULT_VIDEOS = ["wBrgVkgeHSY", "dQw4w9WgXcQ"];
const DEEP_RANGES = [1_200_000, 2_000_000];
const CHUNK = 2048;

interface Probe {
    start: number;
    status: number;
    total?: number;
}

function parseVideoIds(): string[] {
    const ids = process.argv
        .slice(2)
        .filter((arg) => !arg.startsWith("--") && /^[A-Za-z0-9_-]{6,}$/.test(arg) && arg !== DATA_DIR);
    return ids.length > 0 ? ids : DEFAULT_VIDEOS;
}

async function probe(url: string, start: number): Promise<Probe> {
    const res = await fetch(url, {
        headers: { Range: `bytes=${start}-${start + CHUNK - 1}` },
    });
    await res.arrayBuffer();

    const contentRange = res.headers.get("content-range") ?? "";
    const total = /\/(\d+)$/.exec(contentRange)?.[1];
    return { start, status: res.status, total: total ? Number(total) : undefined };
}

async function main(): Promise<number> {
    const { ytSession } = await import("../src/bun/music/youtube/session.ts");
    const { initPoTokenSessionHook } = await import("../src/bun/music/youtube/po-token.ts");
    const { default: Youtube } = await import("../src/bun/music/youtube/index.ts");

    initPoTokenSessionHook(ytSession);

    const session = await ytSession.ensure().catch((e: unknown) => {
        console.error(`Session bootstrap failed: ${e instanceof Error ? e.message : String(e)}`);
        return null;
    });
    if (!session) return 1;
    console.log(`data-dir: ${DATA_DIR}`);
    console.log(
        `session: visitorData=${session.visitorData ? "yes" : "no"} ` +
        `cookies=${session.cookies ? "yes" : "no"} ` +
        `signatureTimestamp=${session.signatureTimestamp}`
    );

    const yt = new Youtube();
    const failures: string[] = [];

    for (const videoId of parseVideoIds()) {
        console.log(`\n[${videoId}]`);
        let result: { url: string | null; error?: string };
        try {
            result = await yt.resolveStreamUrl(videoId);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            console.error(`  resolve threw: ${message}`);
            failures.push(videoId);
            continue;
        }

        if (!result.url) {
            console.error(`  resolve failed: ${result.error ?? "no URL"}`);
            failures.push(videoId);
            continue;
        }

        const parsed = new URL(result.url);
        console.log(
            `  resolved: client=${parsed.searchParams.get("c") ?? "?"} ` +
            `itag=${parsed.searchParams.get("itag") ?? "?"} ` +
            `pot=${parsed.searchParams.has("pot") ? "yes" : "no"}`
        );

        const probes: Probe[] = [];
        for (const start of DEEP_RANGES) {
            const p = await probe(result.url, start);
            probes.push(p);
            const label = p.status === 416 ? "past end of file (ok)" : `HTTP ${p.status}`;
            console.log(`  range ${start.toString().padStart(9)} -> ${label}`);
        }

        const total = probes.find((p) => p.total)?.total;
        if (total) console.log(`  file size: ${total} bytes`);

        const capped = probes.some((p) => p.status === 403);
        const reachable = probes.every((p) => p.status === 206 || p.status === 416);
        if (capped || !reachable) {
            console.error("  VERDICT: preview cap / unavailable (full playback broken)");
            failures.push(videoId);
        } else {
            console.log("  VERDICT: full-length playback OK");
        }
    }

    if (failures.length > 0) {
        console.error(`\nFAILED: ${failures.join(", ")}`);
        return 1;
    }
    console.log("\nAll videos passed full-playback checks.");
    return 0;
}

process.exit(await main());
