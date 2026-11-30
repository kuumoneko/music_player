export default function iso8601DurationToMilliseconds(durationString: string): number {
    const pattern = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
    const match = durationString.match(pattern);

    if (!match) {
        throw new Error("Invalid duration string format")
    }

    const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
    const ms =
        (parseInt(days, 10) * 24 * 60 * 60 * 1000) +
        (parseInt(hours, 10) * 60 * 60 * 1000) +
        (parseInt(minutes, 10) * 60 * 1000) +
        (parseInt(seconds, 10) * 1000);
    return ms;
}

/**
 * Format milliseconds as `MM:SS` or `H:MM:SS` when hours > 0.
 * Matches the C# FormatDuration / FormatTime contract used in the WinUI3 frontend.
 */
export function formatDuration(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
