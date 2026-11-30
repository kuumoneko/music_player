using System.Text.Json;
using KuumoApp.Models;
using KuumoApp.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Navigation;

namespace KuumoApp.Views;

public sealed partial class HomePage : Page
{
    private const int MaxRowItems = 10;
    private int _loadVersion;
    private readonly Dictionary<string, long> _sectionAt = new();
    private readonly DispatcherQueueTimer _dataChangeTimer;
    private bool _windowVisible = true;
    private bool _loading;
    private bool _reloadPending;

    private static readonly string[] FeedOrder =
    {
        "recently_played", "pinned_artists", "pinned_playlists",
        "pinned_tracks", "browse", "pinned_new_tracks",
    };
    private readonly Dictionary<string, StackPanel> _sectionHosts = new();
    private readonly Dictionary<string, StackPanel> _sectionBodies = new();
    private readonly Dictionary<string, (ProgressRing Ring, Button Retry)> _sectionWidgets = new();

    public HomePage()
    {
        InitializeComponent();
        _dataChangeTimer = DispatcherQueue.CreateTimer();
        _dataChangeTimer.Interval = TimeSpan.FromMilliseconds(300);
        _dataChangeTimer.IsRepeating = false;
        _dataChangeTimer.Tick += (_, _) => _ = LoadAsync();
        if (App.Services?.Window != null)
        {
            App.Services.Window.WindowHidden += () => _windowVisible = false;
            App.Services.Window.WindowShown += () => _windowVisible = true;
        }
    }

    protected override void OnNavigatedTo(NavigationEventArgs e)
    {
        base.OnNavigatedTo(e);
        App.Services.Rpc.Connected += OnRpcConnected;
        App.Services.Events.RefetchRequested += OnRefetch;
        App.Services.Events.DataChanged += OnDataChanged;
        App.Services.Events.HomeFeedSectionUpdated += OnHomeFeedSection;
        if (App.Services.Rpc.IsConnected)
        {
            _ = LoadAsync();
        }
    }

    protected override void OnNavigatedFrom(NavigationEventArgs e)
    {
        base.OnNavigatedFrom(e);
        App.Services.Rpc.Connected -= OnRpcConnected;
        App.Services.Events.RefetchRequested -= OnRefetch;
        App.Services.Events.DataChanged -= OnDataChanged;
        App.Services.Events.HomeFeedSectionUpdated -= OnHomeFeedSection;
        // Clear dictionaries to avoid stale references if user navigates away
        // before LoadCoreAsync runs and clears them.
        _sectionHosts.Clear();
        _sectionBodies.Clear();
        _sectionWidgets.Clear();
        _sectionAt.Clear();
    }

    private void OnRpcConnected() => DispatcherQueue.TryEnqueue(() => _ = LoadAsync());
    private void OnRefetch() => _ = LoadAsync();
    private void OnDataChanged(string key)
    {
        if (key is "userPlaylists" or "userSubscriptions" or "homeFeed")
        {
            if (_windowVisible)
            {
                _dataChangeTimer.Stop();
                _dataChangeTimer.Start();
            }
        }
    }

    private async Task LoadAsync()
    {
        if (_loading)
        {
            _reloadPending = true;
            return;
        }

        _loading = true;
        try
        {
            await LoadCoreAsync();
        }
        finally
        {
            _loading = false;
            if (_reloadPending)
            {
                _reloadPending = false;
                _dataChangeTimer.Stop();
                _dataChangeTimer.Start();
            }
        }
    }

    private async Task LoadCoreAsync()
    {
        var version = ++_loadVersion;
        LoadingRing.IsActive = true;
        Root.Children.Clear();
        _sectionHosts.Clear();
        _sectionBodies.Clear();
        _sectionWidgets.Clear();
        _sectionAt.Clear();
        EmptyText.Visibility = Visibility.Collapsed;
        try
        {
            var localTask = App.Services.Api.GetUserPlaylistsAsync();
            var ytPlaylistsTask = App.Services.Api.GetUserYoutubePlaylistsAsync();
            var subscriptionsTask = App.Services.Api.GetUserYoutubeSubscriptionsAsync();

            await Task.WhenAll(localTask, ytPlaylistsTask, subscriptionsTask);
            if (version != _loadVersion) return;

            EnsureSectionContainers();

            var snapshot = await App.Services.Api.GetHomeFeedSnapshotAsync();
            if (version != _loadVersion) return;
            ApplySnapshot(snapshot);

            // Request all non-ready sections in parallel
            var pendingKeys = snapshot?.Pending ?? FeedOrder;
            await ApplySectionsAsync(App.Services.Api.GetHomeFeedSectionsAsync(pendingKeys, version));
        }
        catch (Exception ex)
        {
            AppLog.Write("home", $"load failed: {ex.GetType().Name}: {ex}");
        }
        if (version == _loadVersion)
        {
            LoadingRing.IsActive = false;
            EmptyText.Visibility = !ErrorBar.IsOpen && Root.Children.Count == 0
                ? Visibility.Visible
                : Visibility.Collapsed;
        }
    }

    private void ApplySnapshot(HomeFeedSnapshotDto? snapshot)
    {
        if (snapshot is null) return;
        foreach (var kvp in snapshot.Sections)
        {
            if (_sectionBodies.TryGetValue(kvp.Key, out var body))
            {
                RenderSectionInto(kvp.Key, kvp.Value);
            }
        }
        // Fix #3: track latest 'at' timestamps from snapshot for stale-event guard.
        foreach (var key in snapshot.Pending)
        {
            SetSectionPending(key, true);
        }
        foreach (var key in snapshot.Failed)
        {
            ShowSectionRetry(key, "Cached data unavailable");
        }
        // Fix #6: ensure pending/failed keys take visual precedence over Sections entries.
        foreach (var key in snapshot.Pending)
        {
            if (_sectionWidgets.TryGetValue(key, out var widgets))
            {
                widgets.Ring.Visibility = Visibility.Visible;
                widgets.Retry.Visibility = Visibility.Collapsed;
            }
        }
        foreach (var key in snapshot.Failed)
        {
            if (_sectionWidgets.TryGetValue(key, out var widgets))
            {
                widgets.Ring.Visibility = Visibility.Collapsed;
                widgets.Retry.Visibility = Visibility.Visible;
                ToolTipService.SetToolTip(widgets.Retry, "Cached data unavailable");
            }
        }
    }

    private void OnRetryClick(object sender, RoutedEventArgs e)
    {
        ErrorBar.IsOpen = false;
        _ = LoadAsync();
    }

    private void OnHomeFeedSection(HomeFeedSectionUpdateDto update)
    {
        DispatcherQueue.TryEnqueue(() => ApplySectionUpdate(update));
    }

    private void EnsureSectionContainers()
    {
        if (_sectionHosts.Count > 0) return;
        foreach (var key in FeedOrder)
        {
            var host = new StackPanel { Spacing = 8, Tag = key };
            var ring = new ProgressRing { IsActive = true, Width = 24, Height = 24, Visibility = Visibility.Collapsed };
            var retry = new Button { Content = "Retry", Visibility = Visibility.Collapsed };
            retry.Click += (_, _) => _ = RetrySectionAsync(key);
            var body = new StackPanel { Spacing = 8 };
            host.Children.Add(ring);
            host.Children.Add(retry);
            host.Children.Add(body);
            Root.Children.Add(host);
            _sectionHosts[key] = host;
            _sectionBodies[key] = body;
            _sectionWidgets[key] = (ring, retry);
        }
    }

    private Task RetrySectionAsync(string key)
        => ApplySectionsAsync(App.Services.Api.GetHomeFeedSectionsAsync(new[] { key }, _loadVersion));

    private async Task ApplySectionsAsync(Task<HomeFeedSectionsResultDto?> task)
    {
        var result = await task;
        if (result is null) return;
        DispatcherQueue.TryEnqueue(() =>
        {
            foreach (var update in result.Updates) ApplySectionUpdate(update);
        });
    }

    private void ApplySectionUpdate(HomeFeedSectionUpdateDto update)
    {
        // Fix #3: skip stale events from an older load cycle.
        if (update.LoadVersion != 0 && update.LoadVersion < _loadVersion) return;
        if (_sectionAt.TryGetValue(update.Key, out var latestAt) && update.At < latestAt) return;
        _sectionAt[update.Key] = update.At;

        if (!_sectionBodies.TryGetValue(update.Key, out var body)) return;
        if (update.Status == "pending") { SetSectionPending(update.Key, true); return; }
        SetSectionPending(update.Key, false);
        if (update.Status == "error")
        {
            ShowSectionRetry(update.Key, update.Error);
            return;
        }
        RenderSectionInto(update.Key, update.Sections);
    }

    private void SetSectionPending(string key, bool pending)
    {
        if (!_sectionWidgets.TryGetValue(key, out var widgets)) return;
        widgets.Ring.Visibility = pending ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ShowSectionRetry(string key, string? error)
    {
        if (!_sectionWidgets.TryGetValue(key, out var widgets)) return;
        widgets.Retry.Visibility = Visibility.Visible;
        ToolTipService.SetToolTip(widgets.Retry, error ?? "Error loading section");
    }

    private void RenderSectionInto(string key, HomeFeedSectionDto[] sections)
    {
        if (!_sectionBodies.TryGetValue(key, out var body)) return;
        body.Children.Clear();

        foreach (var section in sections)
        {
            var items = CardsFromSection(section);
            if (items.Length == 0) continue;

            switch (key)
            {
                case "recently_played":
                    InsertRowInto(body, 0, "Recently Played", items, withCreate: false);
                    break;
                case "browse":
                    RenderSectionIntoBody(body, section.Title, items);
                    break;
                default:
                    // pinned_* keys: render as rows or grid sections
                    var title = section.Type switch
                    {
                        "pinned_artists" => "Artists",
                        "pinned_playlists" => "Your Playlists",
                        "pinned_tracks" => "Your Tracks",
                        "pinned_new_tracks" => "New From Your Artists",
                        _ => section.Title,
                    };
                    if (key is "pinned_new_tracks")
                    {
                        RenderGridSectionIntoBody(body, title, items);
                    }
                    else
                    {
                        RenderRowIntoBody(body, title, items, withCreate: key == "pinned_playlists");
                    }
                    break;
            }
        }
    }

    private void RenderRowIntoBody(StackPanel body, string title, IReadOnlyList<MediaCard> allCards, bool withCreate)
    {
        var header = new Grid { ColumnSpacing = 8 };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        });

        StackPanel? createRow = null;
        if (withCreate)
        {
            createRow = BuildCreateRow();
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (withCreate)
        {
            var plusButton = new Button
            {
                Content = new FontIcon { Glyph = "\uE710" },
                Padding = new Thickness(10, 6, 10, 6),
            };
            plusButton.Click += (_, _) =>
            {
                if (createRow is null) return;
                createRow.Visibility = createRow.Visibility == Visibility.Visible
                    ? Visibility.Collapsed
                    : Visibility.Visible;
            };
            actions.Children.Add(plusButton);
        }
        Grid.SetColumn(actions, 1);
        header.Children.Add(actions);
        body.Children.Add(header);

        if (createRow is not null)
        {
            body.Children.Add(createRow);
        }

        body.Children.Add(CardStrip.Build(allCards.Take(MaxRowItems), MediaGrid.DefaultOpen));
    }

    private void InsertRowInto(StackPanel body, int index, string title, IReadOnlyList<MediaCard> allCards, bool withCreate, string sourceKey = "", Func<Task<MediaCard[]>>? reload = null)
    {
        RenderRowIntoBody(body, title, allCards, withCreate);
    }

    private void RenderSectionIntoBody(StackPanel body, string title, IEnumerable<MediaCard> items)
    {
        body.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
        });
        body.Children.Add(CardStrip.Build(items, MediaGrid.DefaultOpen));
    }

    private void RenderGridSectionIntoBody(StackPanel body, string title, IEnumerable<MediaCard> items)
    {
        body.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
        });
        body.Children.Add(MediaGrid.BuildGrid(items.ToArray(), MediaGrid.DefaultOpen));
    }

    private async Task<(HomeFeedSectionDto[] Sections, List<MediaCard> Playlists, List<MediaCard> Artists)> LoadCardsAsync()
    {
        var pinnedTask = App.Services.Api.GetHomeFeedSectionsAsync(["pinned_artists", "pinned_playlists"]);
        var localTask = App.Services.Api.GetUserPlaylistsAsync();
        var ytPlaylistsTask = App.Services.Api.GetUserYoutubePlaylistsAsync();
        var subscriptionsTask = App.Services.Api.GetUserYoutubeSubscriptionsAsync();
        await Task.WhenAll(pinnedTask, localTask, ytPlaylistsTask, subscriptionsTask);

        // Flatten pinned sections from updates
        HomeFeedSectionDto[] sections = [];
        var pinnedUpdates = await pinnedTask;
        if (pinnedUpdates?.Updates is not null)
        {
            foreach (var update in pinnedUpdates.Updates)
            {
                if (update.Status == "ready" && update.Sections is not null)
                    sections = [.. sections, .. update.Sections];
            }
        }

        var localPlaylists = await localTask ?? [];
        var ytPlaylists = await ytPlaylistsTask ?? [];
        var subscriptions = await subscriptionsTask ?? [];

        var pinnedArtists = CardsFromSections(sections, "pinned_artists");
        var pinnedPlaylists = CardsFromSections(sections, "pinned_playlists");

        var playlists = Merge(
            pinnedPlaylists,
            ytPlaylists.Select(MediaCard.FromPlaylist),
            localPlaylists.Select(MediaCard.FromPlaylist));
        var artists = Merge(pinnedArtists, subscriptions.Select(MediaCard.FromArtist));

        return (sections, playlists, artists);
    }

    private async Task<MediaCard[]> LoadMergedPlaylistsAsync()
    {
        var (_, playlists, _) = await LoadCardsAsync();
        return playlists.ToArray();
    }

    private async Task<MediaCard[]> LoadMergedArtistsAsync()
    {
        var (_, _, artists) = await LoadCardsAsync();
        return artists.ToArray();
    }

    private static MediaCard[] CardsFromSections(HomeFeedSectionDto[] sections, string type)
        => sections.FirstOrDefault(s => s.Type == type) is { } section ? CardsFromSection(section) : [];

    private static MediaCard[] CardsFromSection(HomeFeedSectionDto section)
    {
        var targetType = section.ItemType switch
        {
            "playlist" => typeof(PlaylistDto),
            "artist" => typeof(ArtistDto),
            _ => typeof(TrackDto),
        };
        return section.Items
            .Select(el => JsonSerializer.Deserialize(el, targetType, RpcClient.Json))
            .Where(o => o is not null)
            .Select(o => o switch
            {
                TrackDto t => MediaCard.FromTrack(t),
                PlaylistDto p => MediaCard.FromPlaylist(p),
                ArtistDto a => MediaCard.FromArtist(a),
                _ => null,
            })
            .Where(c => c is not null)
            .Cast<MediaCard>()
            .ToArray();
    }

    private static List<MediaCard> Merge(params IEnumerable<MediaCard>[] groups)
    {
        var result = new List<MediaCard>();
        var seen = new HashSet<string>();
        foreach (var group in groups)
        {
            foreach (var card in group)
            {
                if (seen.Add(EntryFormat.Build(card.Source, card.Type, card.Id)))
                {
                    result.Add(card);
                }
            }
        }
        return result;
    }

    private void RenderRow(string title, IReadOnlyList<MediaCard> allCards, bool withCreate, string sourceKey = "", Func<Task<MediaCard[]>>? reload = null)
    {
        InsertRow(Root.Children.Count, title, allCards, withCreate, sourceKey, reload);
    }

    private int InsertRow(int index, string title, IReadOnlyList<MediaCard> allCards, bool withCreate, string sourceKey = "", Func<Task<MediaCard[]>>? reload = null)
    {
        var start = index;
        var header = new Grid { ColumnSpacing = 8 };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        });

        StackPanel? createRow = null;
        if (withCreate)
        {
            createRow = BuildCreateRow();
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (withCreate)
        {
            var plusButton = new Button
            {
                Content = new FontIcon { Glyph = "\uE710" },
                Padding = new Thickness(10, 6, 10, 6),
            };
            plusButton.Click += (_, _) =>
            {
                if (createRow is null) return;
                createRow.Visibility = createRow.Visibility == Visibility.Visible
                    ? Visibility.Collapsed
                    : Visibility.Visible;
            };
            actions.Children.Add(plusButton);
        }
        if (allCards.Count > MaxRowItems)
        {
            var cards = allCards.ToArray();
            var seeAll = new Button
            {
                Content = "See all",
                Padding = new Thickness(10, 6, 10, 6),
            };
            seeAll.Click += (_, _) =>
                ShellPage.MainFrame?.Navigate(typeof(CollectionPage), new CollectionNav(title, cards, sourceKey, reload));
            actions.Children.Add(seeAll);
        }
        Grid.SetColumn(actions, 1);
        header.Children.Add(actions);
        Root.Children.Insert(index++, header);

        if (createRow is not null)
        {
            Root.Children.Insert(index++, createRow);
        }

        Root.Children.Insert(index, CardStrip.Build(allCards.Take(MaxRowItems), MediaGrid.DefaultOpen));
        return start;
    }

    private void RemoveFrom(int start)
    {
        while (Root.Children.Count > start)
        {
            Root.Children.RemoveAt(Root.Children.Count - 1);
        }
    }

    private StackPanel BuildCreateRow()
    {
        var createRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 8,
            Visibility = Visibility.Collapsed,
        };
        var nameBox = new TextBox { PlaceholderText = "Playlist name", Width = 240 };
        var okButton = new Button { Content = new FontIcon { Glyph = "\uE73E" } };
        createRow.Children.Add(nameBox);
        createRow.Children.Add(okButton);

        async Task CreateAsync()
        {
            var name = nameBox.Text.Trim();
            if (name.Length == 0)
            {
                return;
            }
            try
            {
                await App.Services.Api.CreatePlaylistAsync(name);
                ItemMenu.InvalidatePlaylists();
                nameBox.Text = "";
                createRow.Visibility = Visibility.Collapsed;
                ToastService.ShowInfo("Playlist created");
                _ = LoadAsync();
            }
            catch (Exception ex)
            {
                AppLog.Write("home", $"create playlist failed: {ex.Message}");
                ToastService.ShowError($"Failed to create playlist: {ex.Message}");
            }
        }

        okButton.Click += (_, _) => _ = CreateAsync();
        nameBox.KeyDown += (_, args) =>
        {
            if (args.Key == Windows.System.VirtualKey.Enter)
            {
                _ = CreateAsync();
            }
        };
        return createRow;
    }

    private void RenderSection(string title, IEnumerable<MediaCard> items)
    {
        Root.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
        });
        Root.Children.Add(CardStrip.Build(items, MediaGrid.DefaultOpen));
    }

    private void RenderGridSection(string title, IEnumerable<MediaCard> items)
    {
        Root.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
        });
        Root.Children.Add(MediaGrid.BuildGrid(items.ToArray(), MediaGrid.DefaultOpen));
    }
}
