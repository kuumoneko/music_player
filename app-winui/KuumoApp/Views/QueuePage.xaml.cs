using System.Text.Json;
using KuumoApp.Models;
using KuumoApp.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Navigation;

namespace KuumoApp.Views;

public sealed partial class QueuePage : Page
{
    private string[] _manualQueue = [];
    private string[] _upcoming = [];
    private string _nextfrom = "";

    public QueuePage()
    {
        InitializeComponent();
        ItemMenu.AttachMoreButton(QueueList, () => RemoveFromQueue, context: NextfromContext);
        // Upcoming rows are a view of the "next from" context, not the play queue, so they get
        // no remove action — the header's "Clear next from" is the real control there.
        ItemMenu.AttachMoreButton(UpcomingList, context: NextfromContext);
    }

    protected override void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        App.Services.Rpc.Connected += OnRpcConnected;
        App.Services.Events.QueueChanged += OnQueueChanged;
        NowPlaying.Watch(QueueList);
        NowPlaying.Watch(UpcomingList);
        if (App.Services.Rpc.IsConnected)
        {
            _ = LoadAsync();
        }
    }

    protected override void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        App.Services.Rpc.Connected -= OnRpcConnected;
        App.Services.Events.QueueChanged -= OnQueueChanged;
        NowPlaying.Unwatch(QueueList);
        NowPlaying.Unwatch(UpcomingList);
    }

    private void OnRpcConnected() => DispatcherQueue.TryEnqueue(() => _ = LoadAsync());

    private void OnQueueChanged(QueueChangedDto data)
    {
        _manualQueue = data.ManualQueue ?? data.PlayQueue ?? [];
        _upcoming = data.Upcoming ?? [];
        _nextfrom = data.Nextfrom ?? "";
        _ = LoadAsync();
    }

    private async Task<List<TrackRow>> ResolveRowsAsync(string[] entries)
    {
        var rows = new List<TrackRow>();
        if (entries.Length == 0) return rows;
        var items = await App.Services.Api.GetQueueDataAsync(entries);
        if (items is null) return rows;
        for (var i = 0; i < items.Length && i < entries.Length; i++)
        {
            if (items[i] is not JsonElement el || el.ValueKind != JsonValueKind.Object) continue;
            var track = JsonSerializer.Deserialize<TrackDto>(el, RpcClient.Json);
            if (track is not null) rows.Add(TrackRow.FromTrack(track));
        }
        return rows;
    }

    private async Task LoadAsync()
    {
        LoadingRing.IsActive = true;
        try
        {
            var queueRows = await ResolveRowsAsync(_manualQueue);
            var upcomingRows = await ResolveRowsAsync(_upcoming);
            QueueList.ItemsSource = queueRows.ToArray();
            QueueSectionTitle.Visibility = queueRows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            QueueTitle.Text = $"Play queue ({queueRows.Count})";
            UpcomingList.ItemsSource = upcomingRows.ToArray();
            UpcomingTitle.Visibility = upcomingRows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            if (EntryFormat.TryParse(_nextfrom, out var s, out var t, out var ctxId))
            {
                FromText.Text = $"From: {t}";
                FromText.Visibility = Visibility.Visible;
            }
            else
            {
                FromText.Visibility = Visibility.Collapsed;
            }
            EmptyText.Visibility = queueRows.Count + upcomingRows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (Exception ex)
        {
            AppLog.Write("queue", $"load failed: {ex.Message}");
            ToastService.ShowError($"Failed to load queue: {ex.Message}");
        }
        finally
        {
            LoadingRing.IsActive = false;
        }
    }

    private void RemoveFromQueue(TrackRow row)
    {
        var entry = EntryFormat.Build(row.Source, row.Type, row.Id);
        var remaining = _manualQueue
            .Where(e => e != entry && !e.EndsWith($":{row.Id}"))
            .ToArray();
        if (remaining.Length != _manualQueue.Length)
        {
            _manualQueue = remaining;
            _ = App.Services.Api.SetUserDataAsync(UserDataKeys.PlayQueue, remaining);
        }
    }

    private DetailNav? NextfromContext()
    {
        if (!EntryFormat.TryParse(_nextfrom, out var source, out var type, out var id))
        {
            return null;
        }
        return new DetailNav(source, type, id);
    }

    private (string Source, string Type, string Id) QueueContext()
    {
        if (EntryFormat.TryParse(_nextfrom, out var source, out var type, out var id))
        {
            return (source, type, id);
        }
        return (MusicSource.Youtube, MusicType.Track, "");
    }

    private async void OnQueueItemClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is TrackRow row)
        {
            await Playback.PlayEntryAsync(EntryFormat.Build(row.Source, row.Type, row.Id), row.Payload);
        }
    }

    private async void OnUpcomingItemClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is TrackRow row)
        {
            var (source, type, id) = QueueContext();
            (string Source, string Type, string Id) ctx = type == MusicType.Track ? (row.Source, row.Type, row.Id) : (source, type, id);
            await Playback.PlayTrackAsync(row.Payload!, ctx.Source, ctx.Type, ctx.Id);
        }
    }

    private async void OnQueueRightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if (FindRow(e.OriginalSource) is TrackRow row)
        {
            var flyout = await ItemMenu.BuildAsync(row, RemoveFromQueue, context: NextfromContext());
            ItemMenu.Show(flyout, (FrameworkElement)e.OriginalSource, e.GetPosition((FrameworkElement)e.OriginalSource));
        }
    }

    private async void OnUpcomingRightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if (FindRow(e.OriginalSource) is TrackRow row)
        {
            var flyout = await ItemMenu.BuildAsync(row, context: NextfromContext());
            ItemMenu.Show(flyout, (FrameworkElement)e.OriginalSource, e.GetPosition((FrameworkElement)e.OriginalSource));
        }
    }

    private static TrackRow? FindRow(object originalSource)
    {
        if (originalSource is not FrameworkElement element)
        {
            return null;
        }
        var current = element;
        while (current is not null)
        {
            if (current.DataContext is TrackRow row)
            {
                return row;
            }
            current = current.Parent as FrameworkElement;
        }
        return null;
    }

    private async Task<bool> ConfirmAsync(string title, string message)
    {
        var dialog = new ContentDialog
        {
            Title = title,
            Content = message,
            PrimaryButtonText = "Yes",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = XamlRoot,
        };
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }

    private async void OnClearQueueClick(object sender, RoutedEventArgs e)
    {
        if (await ConfirmAsync("Clear queue", "Clear the entire play queue?"))
        {
            _manualQueue = [];
            await App.Services.Api.SetUserDataAsync(UserDataKeys.PlayQueue, Array.Empty<string>());
        }
    }

    private async void OnClearNextfromClick(object sender, RoutedEventArgs e)
    {
        if (await ConfirmAsync("Clear next from", "Clear upcoming tracks from queue?"))
        {
            await App.Services.Api.SetUserDataAsync(UserDataKeys.Nextfrom, "");
        }
    }
}
