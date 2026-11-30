namespace KuumoApp.Models;

/// <summary>
/// Single source of truth for millisecond-to-clock formatting, mirroring
/// <c>formatDuration</c> in <c>src/shared/time.ts</c>: <c>MM:SS</c> for
/// sub-hour values, <c>H:MM:SS</c> once the hour place is non-zero.
/// </summary>
public static class TimeFormat
{
    public static string FormatDuration(int ms)
    {
        var total = Math.Max(0, ms / 1000);
        var h = total / 3600;
        var m = total % 3600 / 60;
        var s = total % 60;
        return h > 0 ? $"{h}:{m:00}:{s:00}" : $"{m}:{s:00}";
    }
}
