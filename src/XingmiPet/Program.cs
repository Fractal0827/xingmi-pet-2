using System.Text.Json;
using XingmiPet.Audio;
using XingmiPet.Config;
using XingmiPet.Shell;
using XingmiPet.Telemetry;

namespace XingmiPet;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(true, @"Local\XingmiDesktopPet2_SingleInstance", out var createdNew);
        if (!createdNew)
        {
            // If a previous instance is mid-goodbye_magic shutdown during a rapid Antigravity restart,
            // wait up to 5.5s for it to hand off the mutex cleanly instead of silently dropping the launch!
            if (!IsPreviousInstanceExiting() || !TryWaitMutex(mutex, 5500))
            {
                return;
            }
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        Application.ThreadException += (_, e) => LogCrash(e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            if (e.ExceptionObject is Exception ex) LogCrash(ex);
        };

        var configStore = new ConfigStore();
        var soundManager = new SoundManager(configStore);
        using var telemetry = new TelemetryService();
        using var overlay = new OverlayPreviewForm();
        using var dashboard = new DashboardForm(telemetry);
        using var petForm = new DirectPetForm(configStore, overlay, telemetry, dashboard, soundManager);
        using var settingsForm = new SettingsForm(configStore, petForm, telemetry, soundManager);
        petForm.WebViewEnvironmentReady += env => settingsForm.SetSharedEnvironment(env);
        using var tray = new TrayManager(configStore, petForm, settingsForm);

        Application.Run(petForm);
    }

    private static bool IsPreviousInstanceExiting()
    {
        try
        {
            var hbPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "XingmiPet2", "heartbeat.json");
            if (!File.Exists(hbPath)) return true; // Heartbeat already removed -> old instance is tearing down
            using var doc = JsonDocument.Parse(File.ReadAllText(hbPath));
            if (doc.RootElement.TryGetProperty("exiting", out var exEl) && exEl.ValueKind == JsonValueKind.True)
                return true;
        }
        catch
        {
            return true;
        }
        return false;
    }

    private static bool TryWaitMutex(Mutex mutex, int timeoutMs)
    {
        try
        {
            return mutex.WaitOne(timeoutMs);
        }
        catch (AbandonedMutexException)
        {
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void LogCrash(Exception ex)
    {
        try
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "XingmiPet2");
            Directory.CreateDirectory(dir);
            File.AppendAllText(
                Path.Combine(dir, "crash.log"),
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {ex}{Environment.NewLine}{Environment.NewLine}");
        }
        catch { }
    }
}
