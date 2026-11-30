using System.Text.Json;
using KuumoApp.Models;
using KuumoApp.Services;
using KuumoApp.Views;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace KuumoApp.Controls;

public sealed partial class PlayerBar : UserControl
{
    // Matches the seed default in src/bun/lib/env.ts - used when the row is missing or unreadable.
    private const int DefaultVolume = 50;

    private bool _isPlaying;
    private bool _isLive;
    private bool _seekDragging;
    private bool _volumeDragging;
    private bool _suppressSeekValue;
    private double _pendingSeekSeconds = -1;
    private int _shuffle;
    private int _repeat;
    private int _lastVolume = DefaultVolume;
    private string _sleepMode = "nosleep";
    private string _nextfrom = "";
    private string _resolvedNextfrom = "";
    private string _currentSource = "";
    private string _currentId = "";
    private string _currentArtistId = "";
    private readonly DispatcherQueueTimer _seekCommitTimer;
    private readonly DispatcherQueueTimer _clearTrackTimer;
    private bool _windowVisible = true;
    // Matches the Slider's built-in thumb inset closely enough for markers.
    private const double SeekThumbInset = 12;
    private double _lastTimeSeconds;
    private double _abA;
    private double _abB;
    private bool _abAArmed;

    public PlayerBar()
    {
        InitializeComponent();
        _seekCommitTimer = DispatcherQueue.CreateTimer();
        _seekCommitTimer.Interval = TimeSpan.FromMilliseconds(250);
        _seekCommitTimer.Tick += (_, _) =>
        {
            _seekCommitTimer.Stop();
            if (_pendingSeekSeconds >= 0)
            {
                var target = _pendingSeekSeconds;
                _pendingSeekSeconds = -1;
                ApplySeekTo(target);
            }
        };
        _clearTrackTimer = DispatcherQueue.CreateTimer();
        _clearTrackTimer.Interval = TimeSpan.FromMilliseconds(500);
        _clearTrackTimer.Tick += (_, _) =>
        {
            _clearTrackTimer.Stop();
            _currentSource = "";
            _currentId = "";
            TrackTitle.Text = "Nothing playing";
        };
        if (App.Services?.Events != null)
        {
            App.Services.Events.TimeUpdated += data => DispatcherQueue.TryEnqueue(() => SetTime(data));
            App.Services.Events.PlayerStateChanged += data => DispatcherQueue.TryEnqueue(() => SetPlayerState(data));
            App.Services.Events.CurrentTrackChanged += data => DispatcherQueue.TryEnqueue(() => SetTrack(data));
            App.Services.Events.SettingsChanged += data => DispatcherQueue.TryEnqueue(() => SetSettings(data));
            App.Services.Events.AbLoopChanged += data => DispatcherQueue.TryEnqueue(() => SetAbLoop(data));
            App.Services.Events.QueueChanged += data => DispatcherQueue.TryEnqueue(() => SetNextFrom(data.Nextfrom));
        }
        if (App.Services?.Rpc != null)
        {
            App.Services.Rpc.Connected += () => DispatcherQueue.TryEnqueue(() => _ = LoadInitialStateAsync());
        }
        SliderExt.HookThumbDrag(SeekSlider, OnSeekDragStarted, OnSeekDragCompleted);
        SliderExt.HookThumbDrag(VolumeSlider, OnVolumeDragStarted, OnVolumeDragCompleted);
        SeekSlider.SizeChanged += (_, _) => UpdateAbMarkers();
        if (App.Services?.Window != null)
        {
            App.Services.Window.WindowHidden += () => _windowVisible = false;
            App.Services.Window.WindowShown += () => _windowVisible = true;
        }
    }

    private async Task LoadInitialStateAsync()
    {
        // Volume loads first and in its own try: a failure in anything below must not leave the
        // slider/label/icon sitting on the XAML defaults (they would show 50% until the next
        // settingsChanged push, i.e. until the user touches the volume).
        await LoadVolumeAsync();
        try
        {
            var playing = await App.Services.Api.GetPlayingDataAsync();
            if (playing is not null)
            {
                _isPlaying = playing.IsPlaying;
                _shuffle = playing.Shuffle;
                _repeat = playing.Repeat;
                UpdatePlayPauseIcon();
                UpdateStateIcons();
                SetLoading(playing.IsLoading);
                SetDuration((int)playing.Current.Duration);
                SetTime(new TimeUpdateDto(playing.Current.Time, playing.IsPlaying));
            }
            var current = await App.Services.Api.GetCurrentPlayingAsync();
            if (current is not null)
            {
                SetTrack(current);
            }
            if (playing is not null)
            {
                // Applied after SetTrack, which resets the markers for a new track.
                SetAbLoop(new AbLoopChangedDto(playing.AbLoop?.A, playing.AbLoop?.B));
            }
            var nextfrom = await App.Services.Api.GetUserDataAsync<string>("nextfrom");
            if (!string.IsNullOrEmpty(nextfrom))
            {
                SetNextFrom(nextfrom);
            }
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"initial state failed: {ex.GetType().Name}: {ex.Message}");
        }

        // Sleep is held by the backend (and dropped when it restarts), so re-sync last -
        // a failure here must not hide the state loaded above.
        try
        {
            var sleep = await App.Services.Api.GetSleepAsync();
            _sleepMode = string.IsNullOrEmpty(sleep) ? SleepMode.No : sleep;
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"getSleep failed: {ex.GetType().Name}: {ex.Message}");
        }
        UpdateSleepUi();
    }

    /// <summary>
    /// Reads the stored volume and pushes it through <see cref="ApplyVolumeDisplay"/>. A missing or
    /// undecodable row arrives as null rather than 0, so a genuinely muted volume (0) is never
    /// confused with "no value" - the latter falls back to <see cref="DefaultVolume"/> and is logged.
    /// </summary>
    private async Task LoadVolumeAsync()
    {
        try
        {
            var stored = await App.Services.Api.GetUserDataAsync<int?>("volume");
            if (stored is null)
            {
                AppLog.Write("playerbar", "volume row missing or unreadable, falling back to 50");
                ApplyVolumeDisplay(DefaultVolume);
                return;
            }
            AppLog.Write("playerbar", $"volume: {stored.Value}");
            ApplyVolumeDisplay(stored.Value);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"volume load failed: {ex.GetType().Name}: {ex.Message}");
            ApplyVolumeDisplay(DefaultVolume);
        }
    }

    /// <summary>Single writer for slider, label and icon so the three can never disagree.</summary>
    private void ApplyVolumeDisplay(int value)
    {
        if (_volumeDragging)
        {
            return;
        }
        VolumeSlider.Value = value;
        VolumeText.Text = $"{value}%";
        if (value > 0)
        {
            _lastVolume = value;
        }
        UpdateVolumeIcon();
    }

    public void SetTrack(CurrentTrackChangedDto track)
    {
        // When the backend sends an empty track (e.g. during a track-error), do NOT
        // immediately wipe the UI.  Instead, debounce-clear after 500 ms so that a
        // follow-up playStateChange confirming isPlaying==false can cancel it.
        if (string.IsNullOrEmpty(track.Title) && string.IsNullOrEmpty(track.Id))
        {
            _clearTrackTimer.Stop();
            _clearTrackTimer.Start();
            return;
        }

        _currentSource = track.Source ?? "";
        _currentId = track.Id ?? "";
        _currentArtistId = track.ArtistId ?? "";
        TrackTitle.Text = track.Title ?? "";
        TrackArtist.Text = track.Artist ?? "";
        _ = LoadThumbnailAsync(track.Thumbnail);
        // A-B repeat is scoped to one track; never carry markers across a change.
        _abA = 0;
        _abB = 0;
        _abAArmed = false;
        UpdateAbUi();
    }

    private async Task LoadThumbnailAsync(string url)
    {
        try
        {
            await ImageAttach.LoadAsync(Thumb, url);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"thumbnail failed: {ex.GetType().Name}: {ex}");
        }
    }

    public void SetTime(TimeUpdateDto data)
    {
        _lastTimeSeconds = data.Time;
        if (_seekDragging || !_windowVisible)
        {
            return;
        }
        _suppressSeekValue = true;
        SeekSlider.Value = Math.Min(data.Time, SeekSlider.Maximum);
        _suppressSeekValue = false;
        CurrentTime.Text = FormatTime((int)(data.Time * 1000));
    }

    public void SetPlayerState(PlayerStateChangeDto data)
    {
        _isPlaying = data.IsPlaying;
        // If playback is stopping, cancel the pending empty-track debounce so we
        // don't wipe the display until the next real track arrives.
        if (!_isPlaying)
        {
            _clearTrackTimer.Stop();
        }
        SetLoading(data.IsLoading);
        UpdatePlayPauseIcon();
        SetDuration((int)data.Duration);
        if (!_isLive)
        {
            LiveBadge.Visibility = data.IsLived ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    // Buffering swaps the play glyph for the spinner inside the same button.
    private void SetLoading(bool isLoading)
    {
        BufferingRing.IsActive = isLoading;
        PlayPauseIcon.Visibility = isLoading ? Visibility.Collapsed : Visibility.Visible;
    }

    private void SetDuration(int durationMs)
    {
        _isLive = durationMs <= 0;
        SeekSlider.IsEnabled = !_isLive;
        _suppressSeekValue = true;
        SeekSlider.Maximum = Math.Max(1, durationMs / 1000.0);
        _suppressSeekValue = false;
        TotalTime.Text = _isLive ? "--:--" : FormatTime(durationMs);
        AbButton.IsEnabled = !_isLive;
        UpdateAbMarkers();
    }

    public void SetSettings(SettingsChangedDto data)
    {
        _shuffle = data.Shuffle;
        _repeat = data.Repeat;
        UpdateStateIcons();
        ApplyVolumeDisplay(data.Volume);
    }

    private void UpdateStateIcons()
    {
        var accent = AccentBrush();
        var idle = IdleBrush();
        ShuffleIcon.Foreground = _shuffle != 0 ? accent : idle;
        ShuffleDot.Visibility = _shuffle != 0 ? Visibility.Visible : Visibility.Collapsed;
        RepeatIcon.Glyph = _repeat == 1 ? "\uE8ED" : "\uE8EE";
        RepeatIcon.Foreground = _repeat != 0 ? accent : idle;
    }

    private void UpdateVolumeIcon()
    {
        VolumeIcon.Glyph = VolumeSlider.Value <= 0 ? "\uE74F" : "\uE767";
    }

    // --- A-B repeat -------------------------------------------------------
    // Idle -> click sets A at the playhead (armed) -> click sets B and starts
    // the loop -> click clears. The backend is authoritative; this mirrors it.

    private void OnAbClick(object sender, RoutedEventArgs e)
    {
        if (_isLive)
        {
            return;
        }
        if (_abB > _abA)
        {
            _ = SetAbLoopAsync(null, null);
            return;
        }
        if (_abAArmed)
        {
            if (_lastTimeSeconds < _abA + 1)
            {
                ToastService.ShowError("B must be at least 1 second after A");
                return;
            }
            _ = SetAbLoopAsync(_abA, _lastTimeSeconds);
            return;
        }
        _abA = _lastTimeSeconds;
        _abAArmed = true;
        UpdateAbUi();
    }

    private async Task SetAbLoopAsync(double? a, double? b)
    {
        try
        {
            await App.Services.Api.SetAbLoopAsync(a, b);
            ApplyAbLoop(a, b);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"setAbLoop failed: {ex.Message}");
            ToastService.ShowError($"A-B repeat failed: {ex.Message}");
        }
    }

    /// <summary>Push event from the backend (set/cleared, including on track change).</summary>
    public void SetAbLoop(AbLoopChangedDto data)
    {
        ApplyAbLoop(data.A, data.B);
    }

    private void ApplyAbLoop(double? a, double? b)
    {
        if (a is double start && b is double end)
        {
            _abA = start;
            _abB = end;
        }
        else
        {
            _abA = 0;
            _abB = 0;
        }
        _abAArmed = false;
        UpdateAbUi();
    }

    private void UpdateAbUi()
    {
        var active = _abB > _abA;
        AbButtonText.Foreground = active || _abAArmed ? AccentBrush() : IdleBrush();
        ToolTipService.SetToolTip(AbButton, active
            ? "A-B repeat: click to clear"
            : _abAArmed ? "A-B repeat: set loop end (B)" : "A-B repeat: set loop start (A)");
        AbRangeText.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
        if (active)
        {
            AbRangeText.Text = $"A {FormatTime((int)(_abA * 1000))} · B {FormatTime((int)(_abB * 1000))}";
        }
        UpdateAbMarkers();
    }

    private void UpdateAbMarkers()
    {
        var active = _abB > _abA;
        var hasA = _abAArmed || active;
        AbMarkerA.Visibility = hasA ? Visibility.Visible : Visibility.Collapsed;
        AbMarkerB.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
        AbRegion.Visibility = active ? Visibility.Visible : Visibility.Collapsed;

        var width = SeekSlider.ActualWidth;
        if (!hasA || width <= SeekThumbInset * 2)
        {
            return;
        }
        var maximum = Math.Max(1, SeekSlider.Maximum);
        double X(double seconds) =>
            SeekThumbInset + Math.Clamp(seconds / maximum, 0, 1) * (width - SeekThumbInset * 2);

        Canvas.SetLeft(AbMarkerA, X(_abA) - 1);
        if (!active)
        {
            return;
        }
        var start = X(_abA);
        var end = X(_abB);
        Canvas.SetLeft(AbRegion, start);
        AbRegion.Width = Math.Max(2, end - start);
        Canvas.SetLeft(AbMarkerB, end - 1);
    }

    private static Brush AccentBrush()
    {
        if (Application.Current.Resources.TryGetValue("AppAccentBrush", out var value) && value is Brush brush)
        {
            return brush;
        }
        return Application.Current.Resources.TryGetValue("AccentFillColorDefaultBrush", out var themeValue) && themeValue is Brush themeBrush
            ? themeBrush
            : new SolidColorBrush(Microsoft.UI.Colors.DodgerBlue);
    }

    private static Brush IdleBrush() =>
        Application.Current.Resources.TryGetValue("TextFillColorSecondaryBrush", out var value) && value is Brush brush
            ? brush
            : new SolidColorBrush(Microsoft.UI.Colors.Gray);

    public void ToggleShuffle()
    {
        _shuffle = _shuffle != 0 ? 0 : 1;
        UpdateStateIcons();
        _ = SetShuffleAsync(_shuffle);
    }

    public void CycleRepeat()
    {
        _repeat = (_repeat + 1) % 3;
        UpdateStateIcons();
        _ = SetRepeatAsync(_repeat);
    }

    public void ToggleMute()
    {
        if (VolumeSlider.Value > 0)
        {
            _lastVolume = (int)VolumeSlider.Value;
            VolumeSlider.Value = 0;
        }
        else
        {
            VolumeSlider.Value = Math.Max(1, _lastVolume);
        }
        UpdateVolumeIcon();
        ApplyVolume();
    }

    public void StepVolume(int delta)
    {
        VolumeSlider.Value = Math.Clamp(VolumeSlider.Value + delta, 0, 100);
        UpdateVolumeIcon();
        ApplyVolume();
    }

    private async void OnShuffleClick(object sender, RoutedEventArgs e)
    {
        ToggleShuffle();
    }

    private async void OnRepeatClick(object sender, RoutedEventArgs e)
    {
        CycleRepeat();
    }

    private void OnMuteClick(object sender, RoutedEventArgs e)
    {
        ToggleMute();
    }

    private async Task SetShuffleAsync(int value)
    {
        try
        {
            await App.Services.Api.SetUserDataAsync("shuffle", value);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"shuffle failed: {ex.Message}");
            ToastService.ShowError($"Shuffle failed: {ex.Message}");
        }
    }

    private async Task SetRepeatAsync(int value)
    {
        try
        {
            await App.Services.Api.SetUserDataAsync("repeat", value);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"repeat failed: {ex.Message}");
            ToastService.ShowError($"Repeat failed: {ex.Message}");
        }
    }

    private async void OnSleepModeClick(object sender, RoutedEventArgs e)
    {
        if (sender is MenuFlyoutItem item && item.Tag is string mode)
        {
            try
            {
                await App.Services.Api.SetSleepAsync(mode);
                _sleepMode = mode;
                UpdateSleepUi();
            }
            catch (Exception ex)
            {
                AppLog.Write("playerbar", $"sleep failed: {ex.Message}");
                ToastService.ShowError($"Sleep mode failed: {ex.Message}");
            }
        }
    }

    private void UpdateSleepUi()
    {
        var active = _sleepMode != SleepMode.No;
        SleepIcon.Foreground = active ? AccentBrush() : IdleBrush();
        var label = SleepLabel(_sleepMode);
        if (active && label.Length > 0)
        {
            SleepModeText.Text = label;
            SleepModeText.Visibility = Visibility.Visible;
        }
        else
        {
            SleepModeText.Visibility = Visibility.Collapsed;
        }
    }

    private static string SleepLabel(string mode) => mode switch
    {
        SleepMode.Five => "5m",
        SleepMode.Ten => "10m",
        SleepMode.Fifteen => "15m",
        SleepMode.Thirty => "30m",
        SleepMode.FortyFive => "45m",
        SleepMode.Hour => "1h",
        SleepMode.EndOfTrack => "End",
        _ => "",
    };

    private async void SetNextFrom(string nextfrom)
    {
        _nextfrom = nextfrom;
        if (nextfrom == _resolvedNextfrom)
        {
            return;
        }
        if (string.IsNullOrEmpty(nextfrom))
        {
            _resolvedNextfrom = "";
            TrackFrom.Visibility = Visibility.Collapsed;
            return;
        }
        if (!EntryFormat.TryParse(nextfrom, out var source, out var type, out var id))
        {
            _resolvedNextfrom = nextfrom;
            TrackFrom.Visibility = Visibility.Collapsed;
            return;
        }
        if (type == MusicType.Track || type == MusicType.Local)
        {
            _resolvedNextfrom = nextfrom;
            TrackFrom.Visibility = Visibility.Collapsed;
            return;
        }
        try
        {
            var data = await App.Services.Api.GetMusicDataAsync(source, type, id);
            if (data is JsonElement el && el.ValueKind == JsonValueKind.Object)
            {
                var name = el.TryGetProperty("name", out var n) ? n.GetString() : null;
                if (string.IsNullOrEmpty(name))
                {
                    _resolvedNextfrom = nextfrom;
                    TrackFrom.Visibility = Visibility.Collapsed;
                    return;
                }
                _resolvedNextfrom = nextfrom;
                TrackFrom.Text = $"From: {name}";
                TrackFrom.Visibility = Visibility.Visible;
            }
            else
            {
                _resolvedNextfrom = nextfrom;
                TrackFrom.Visibility = Visibility.Collapsed;
            }
        }
        catch (Exception ex)
        {
            _resolvedNextfrom = nextfrom;
            AppLog.Write("playerbar", $"nextfrom resolve failed: {ex.Message}");
            TrackFrom.Visibility = Visibility.Collapsed;
        }
    }

    private void OnTrackFromTapped(object sender, Microsoft.UI.Xaml.Input.TappedRoutedEventArgs e)
    {
        if (EntryFormat.TryParse(_nextfrom, out var source, out var type, out var id))
        {
            ShellPage.NavigateDetail(source, type, id);
        }
    }

    private void OnTrackTitleTapped(object sender, Microsoft.UI.Xaml.Input.TappedRoutedEventArgs e)
    {
        if (!string.IsNullOrEmpty(_currentId))
        {
            ShellPage.NavigateDetail(_currentSource, MusicType.Track, _currentId);
        }
    }

    private void OnTrackArtistTapped(object sender, Microsoft.UI.Xaml.Input.TappedRoutedEventArgs e)
    {
        if (!string.IsNullOrEmpty(_currentArtistId))
        {
            ShellPage.NavigateDetail(_currentSource, MusicType.Artist, _currentArtistId);
        }
    }

    private void UpdatePlayPauseIcon()
    {
        PlayPauseIcon.Glyph = _isPlaying ? "\uE769" : "\uE768";
    }

    private static string FormatTime(int ms)
    {
        var total = Math.Max(0, ms / 1000);
        var h = total / 3600;
        var m = total % 3600 / 60;
        var s = total % 60;
        return h > 0 ? $"{h}:{m:00}:{s:00}" : $"{m}:{s:00}";
    }

    public void TogglePlayPause()
    {
        _isPlaying = !_isPlaying;
        UpdatePlayPauseIcon();
        _ = TogglePlayPauseAsync();
    }

    private void OnQueueClick(object sender, RoutedEventArgs e)
    {
        ShellPage.MainFrame?.Navigate(typeof(QueuePage));
    }

    private async void OnPlayPauseClick(object sender, RoutedEventArgs e)
    {
        TogglePlayPause();
    }

    private async Task TogglePlayPauseAsync()
    {
        try
        {
            await App.Services.Api.TogglePlayPauseAsync();
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"togglePlayPause failed: {ex.Message}");
            ToastService.ShowError($"Play/pause failed: {ex.Message}");
        }
    }

    public Task PreviousAsync() => PreviousTrackAsync();

    private async void OnPrevClick(object sender, RoutedEventArgs e)
    {
        await PreviousTrackAsync();
    }

    private async Task PreviousTrackAsync()
    {
        try
        {
            await App.Services.Api.PreviousAsync();
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"previous failed: {ex.Message}");
            ToastService.ShowError($"Previous track failed: {ex.Message}");
        }
    }

    public Task NextAsync() => NextTrackAsync();

    private async void OnNextClick(object sender, RoutedEventArgs e)
    {
        await NextTrackAsync();
    }

    private async Task NextTrackAsync()
    {
        try
        {
            await App.Services.Api.NextAsync();
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"next failed: {ex.Message}");
            ToastService.ShowError($"Next track failed: {ex.Message}");
        }
    }

    private void OnSeekDragStarted(object sender, DragStartedEventArgs e)
    {
        _seekDragging = true;
        _pendingSeekSeconds = -1;
        _seekCommitTimer.Stop();
    }

    private void OnSeekDragCompleted(object sender, DragCompletedEventArgs e)
    {
        _seekDragging = false;
        _seekCommitTimer.Stop();
        ApplySeekTo(SeekSlider.Value);
    }

    private void OnSeekValueChanged(object sender, RangeBaseValueChangedEventArgs e)
    {
        if (_suppressSeekValue)
        {
            return;
        }
        _pendingSeekSeconds = e.NewValue;
        CurrentTime.Text = FormatTime((int)(e.NewValue * 1000));
        if (_seekDragging)
        {
            return;
        }
        _seekCommitTimer.Stop();
        _seekCommitTimer.Start();
    }

    private void ApplySeekTo(double seconds)
    {
        CurrentTime.Text = FormatTime((int)(seconds * 1000));
        _ = SeekToAsync((int)seconds);
    }

    private async Task SeekToAsync(int seconds)
    {
        try
        {
            await App.Services.Api.SeekToAsync(seconds);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"seekTo failed: {ex.Message}");
            ToastService.ShowError($"Seek failed: {ex.Message}");
        }
    }

    private void OnVolumePointerPressed(object sender, PointerRoutedEventArgs e)
    {
        _volumeDragging = true;
    }

    private void OnVolumePointerReleased(object sender, PointerRoutedEventArgs e)
    {
        _volumeDragging = false;
        ApplyVolume();
    }

    private void OnVolumeDragStarted(object sender, DragStartedEventArgs e)
    {
        _volumeDragging = true;
    }

    private void OnVolumeDragCompleted(object sender, DragCompletedEventArgs e)
    {
        _volumeDragging = false;
        ApplyVolume();
    }

    private void ApplyVolume()
    {
        var value = (int)VolumeSlider.Value;
        ApplyVolumeDisplay(value);
        _ = SetVolumeAsync(value);
    }

    private async Task SetVolumeAsync(int value)
    {
        try
        {
            await App.Services.Api.SetUserDataAsync("volume", value);
        }
        catch (Exception ex)
        {
            AppLog.Write("playerbar", $"volume failed: {ex.Message}");
            ToastService.ShowError($"Volume failed: {ex.Message}");
        }
    }
}
