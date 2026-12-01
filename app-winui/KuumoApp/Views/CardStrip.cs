using KuumoApp.Controls;
using KuumoApp.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace KuumoApp.Views;

public sealed record CardStripContent(IReadOnlyList<MediaCard> Cards, bool Trimmable, Func<MediaCard, Task> OnOpen);

public static class CardStrip
{
    public static HorizontalStrip Build(IEnumerable<MediaCard> items, Func<MediaCard, Task> onOpen, int? visibleCount = null, bool trimmable = true)
    {
        var strip = new HorizontalStrip
        {
            Height = 200,
            Margin = new Thickness(0, 0, 0, 8),
        };
        var allCards = items as IReadOnlyList<MediaCard> ?? items.ToList();
        strip.Tag = new CardStripContent(allCards, trimmable, onOpen);
        var count = visibleCount.HasValue ? Math.Min(visibleCount.Value, allCards.Count) : allCards.Count;
        for (var i = 0; i < count; i++)
        {
            strip.AddCard(CreateCard(allCards[i], onOpen, () => strip.IsDragging));
        }
        return strip;
    }

    /// <summary>
    /// Adjusts the number of visible cards in a strip built with <see cref="Build"/>.
    /// Only works when the strip's <see cref="CardStripContent"/> has <c>Trimmable == true</c>.
    /// </summary>
    public static void SetVisibleCards(HorizontalStrip strip, int visibleCount)
    {
        if (strip.Tag is not CardStripContent { Trimmable: true, Cards: var allCards, OnOpen: var onOpen }) return;
        var panel = strip.CardPanel;
        var targetCount = Math.Min(visibleCount, allCards.Count);
        var currentCount = panel.Children.Count;
        if (currentCount == targetCount) return;

        if (currentCount > targetCount)
        {
            for (var i = panel.Children.Count - 1; i >= targetCount; i--)
            {
                panel.Children.RemoveAt(i);
            }
        }
        else
        {
            for (var i = currentCount; i < targetCount; i++)
            {
                if (i >= allCards.Count) break;
                panel.Children.Add(CreateCard(allCards[i], onOpen, () => strip.IsDragging));
            }
        }
    }

    /// <summary>
    /// Creates a card Grid with all event handlers wired.
    /// </summary>
    public static Grid CreateCard(MediaCard card, Func<MediaCard, Task> onOpen, Func<bool>? isDragging = null)
    {
        var template = (DataTemplate)App.Current.Resources["CardTemplate"];
        var cardRoot = template.LoadContent() as Grid;
        if (cardRoot is null) return new Grid();
        cardRoot.DataContext = card;
        cardRoot.IsTabStop = true;
        var target = card;
        cardRoot.Tapped += (_, _) =>
        {
            if (isDragging?.Invoke() == true) return;
            _ = onOpen(target);
        };
        cardRoot.KeyDown += (_, e) =>
        {
            if (e.Key == Windows.System.VirtualKey.Enter || e.Key == Windows.System.VirtualKey.Space)
            {
                _ = onOpen(target);
                e.Handled = true;
            }
        };
        cardRoot.RightTapped += async (_, args) =>
        {
            if (isDragging?.Invoke() == true) return;
            var flyout = await ItemMenu.BuildAsync(target);
            ItemMenu.Show(flyout, cardRoot, args.GetPosition(cardRoot));
        };
        WireHover(cardRoot, b => cardRoot.Background = b, isDragging);
        return cardRoot;
    }

    public static void WireHover(Grid overlayHost, Action<Brush> setBackground, Func<bool>? suppress = null)
    {
        Brush BaseBrush() => Glass.Resolve("GlassCardFillBrush", overlayHost);
        Brush HoverBrush() => Glass.Resolve("GlassCardHoverBrush", overlayHost);
        var overlay = new Border
        {
            CornerRadius = new CornerRadius(8),
            Background = new SolidColorBrush(Microsoft.UI.Colors.Black),
            Opacity = 0,
            IsHitTestVisible = false,
        };
        overlayHost.Children.Add(overlay);
        overlayHost.PointerEntered += (_, _) =>
        {
            if (suppress?.Invoke() == true) return;
            setBackground(HoverBrush());
        };
        overlayHost.PointerExited += (_, _) =>
        {
            setBackground(BaseBrush());
            overlay.Opacity = 0;
        };
        overlayHost.PointerPressed += (_, _) => overlay.Opacity = 0.35;
        overlayHost.PointerReleased += (_, _) => overlay.Opacity = 0;
        overlayHost.PointerCaptureLost += (_, _) =>
        {
            setBackground(BaseBrush());
            overlay.Opacity = 0;
        };
    }
}
