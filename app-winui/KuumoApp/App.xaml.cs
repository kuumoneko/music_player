using System.Runtime.InteropServices;
using System.Threading;
using KuumoApp.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

using KuumoApp.Controls;

namespace KuumoApp;

public partial class App : Application
{
    public static Window? MainWindow { get; private set; }
    public static Services.AppServices Services { get; } = new();
    public static MiniPlayerWindow? MiniPlayer { get; private set; }
    public static bool ShowMiniPlayer { get; set; } = true;

    [DllImport("shell32.dll")]
    private static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string appID);

    public App()
    {
        InitializeComponent();
        var crashLog = Path.Combine(AppContext.BaseDirectory, "crash.log");
        File.AppendAllText(crashLog, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} App() constructor\r\n");
        UnhandledException += async (_, e) =>
        {
            var full = e.Exception.ToString();
            AppLog.Write("app", $"UNHANDLED: {full}");
            File.AppendAllText(crashLog, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} UNHANDLED: {full}\r\n");
            try
            {
                var dialog = new ContentDialog
                {
                    Title = "KuumoApp crashed",
                    Content = e.Exception.Message,
                    PrimaryButtonText = "OK",
                    DefaultButton = ContentDialogButton.Primary,
                    XamlRoot = MainWindow?.Content?.XamlRoot
                };
                if (dialog.XamlRoot is not null)
                {
                    await dialog.ShowAsync();
                }
            }
            catch { }
            e.Handled = true;
        };
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
        var aumid = Environment.GetEnvironmentVariable("KUUMO_DEV") == "1" ? "kuumo.app.dev" : "kuumo.app";
        SetCurrentProcessExplicitAppUserModelID(aumid);
        
        try
        {
            MainWindow = new MainWindow();
            Services.Start();
            MiniPlayer = new MiniPlayerWindow();
            
            // Show the mini player on startup if enabled
            if (MiniPlayer != null && ShowMiniPlayer)
            {
                MiniPlayer.Show();
            }
        }
        catch (Exception ex)
        {
            AppLog.Write("app", $"Failed to launch app: {ex}");
            // Log and potentially show an error dialog
            throw;
        }
    }

    public static void ShutdownApp()
    {
        // Dispose the mini player before shutting down services
        DisposeMiniPlayer();
        AppLog.Write("app", $"shutdown requested (stack trace: {Environment.StackTrace})");
        
        Services.Shutdown();
        if (Current is App app)
        {
            app.Exit();
        }
    }

    internal static void DisposeMiniPlayer()
    {
        try
        {
            MiniPlayer?.Dispose();
        }
        catch (Exception ex)
        {
            AppLog.Write("app", $"mini player dispose failed: {ex.Message}");
        }
        finally
        {
            MiniPlayer = null;
        }
    }

    internal static void ToggleMiniPlayerVisibility(bool visible)
    {
        if (visible)
        {
            MiniPlayer?.Show();
        }
        else
        {
            MiniPlayer?.Hide();
        }
    }
}
