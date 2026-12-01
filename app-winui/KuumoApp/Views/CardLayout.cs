namespace KuumoApp.Views;

/// <summary>
/// Pure math for how many 120 px cards fit in a given content width.
/// Mirrors CardTemplate (Width=120, right margin=10) + HorizontalStrip panel spacing=4.
/// </summary>
public static class CardLayout
{
    public const double CardWidth = 120.0;
    public const double CardRightMargin = 10.0;
    public const double CardGap = 4.0;
    public const double Pitch = CardWidth + CardRightMargin + CardGap; // 134
    public const double ContentPadding = 48.0; // Root padding left+right
    public const int MaxCardsPerRow = 24;

    /// <summary>
    /// How many cards fit in the given content width (excluding padding).
    /// </summary>
    public static int Fit(double contentWidth)
    {
        if (contentWidth <= 0) return MaxCardsPerRow;
        var n = (int)Math.Floor((contentWidth + CardGap) / Pitch);
        return Math.Clamp(n, 1, MaxCardsPerRow);
    }
}
