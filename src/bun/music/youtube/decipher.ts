/**
 * Signature deciphering for ciphered YouTube stream URLs.
 *
 * Web clients (`WEB`/`MWEB`) return many formats as `signatureCipher` strings
 * whose `s` parameter must be transformed by the current `player.js` before
 * the URL becomes playable. Re-implementing that parser is brittle, so we reuse
 * the battle-tested implementation shipped with `youtubei.js`.
 *
 * The library is loaded lazily: playback without ciphered formats never pays
 * the import cost.
 */

interface YtPlayer {
    decipher(url?: string, signatureCipher?: string, cipher?: string): Promise<string>;
}

let playerPromise: Promise<YtPlayer> | null = null;

async function getPlayer(): Promise<YtPlayer> {
    if (!playerPromise) {
        playerPromise = (async () => {
            const { Innertube, Platform } = await import("youtubei.js");
            // youtubei.js refuses to decipher without a JS evaluator; player.js
            // itself is plain JavaScript, so `new Function` is enough.
            Platform.shim.eval = async (data: { output: string }) =>
                new Function(data.output)();
            const yt = await Innertube.create({ retrieve_player: true });
            return yt.session.player as unknown as YtPlayer;
        })().catch((err) => {
            playerPromise = null;
            throw err;
        });
    }
    return playerPromise;
}

/**
 * Deciphers a format URL. Returns null when deciphering fails so the caller can
 * fall through to the next client.
 */
export async function decipherFormat(
    url?: string,
    signatureCipher?: string,
    cipher?: string
): Promise<string | null> {
    try {
        const player = await getPlayer();
        const result = await player.decipher(url, signatureCipher, cipher);
        return result && result.length > 0 ? result : null;
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[decipher] ${message}`);
        return null;
    }
}
