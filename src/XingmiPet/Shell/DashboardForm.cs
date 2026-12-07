using System.Drawing;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using XingmiPet.Telemetry;

namespace XingmiPet.Shell;

/// <summary>
/// 双击猫猫弹出的独立双面智能定位大看板（Page 1 实时对话 + 5h/周配额；Page 2 历史总计 + 月/年热力图 + 模型榜单）：
/// - 共享主窗 CoreWebView2Environment，极低额外内存，双击瞬开零白闪；
/// - 每次打开强制回归第一面，点击窗体任意非控件区域顺滑切换第一面 ↔ 第二面；
/// - 智能防越界定位：猫在右下时弹在左上方，猫在屏幕顶部空间不足时自动翻至下方/侧方，绝不裁切出屏。
/// </summary>
public sealed class DashboardForm : Form
{
    private const int LogicalWidthCss = 552;
    private const int LogicalHeightCss = 504;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly TelemetryService _telemetry;
    private readonly WebView2 _web;
    private readonly System.Windows.Forms.Timer _suspendTimer;
    private CoreWebView2Environment? _sharedEnv;
    private bool _initializing;
    private bool _webReady;
    private bool _isSuspended;
    private long _shownAtMs;
    private long _hiddenByBlurAtMs;

    public event Action<bool>? VisibilityStateChanged;

    public DashboardForm(TelemetryService telemetry)
    {
        _telemetry = telemetry;

        Text = "星米数据看板";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Color.FromArgb(16, 20, 34);
        Bounds = new Rectangle(-10000, -10000, LogicalWidthCss, LogicalHeightCss);

        _web = new WebView2
        {
            DefaultBackgroundColor = Color.FromArgb(16, 20, 34),
            Dock = DockStyle.Fill
        };
        Controls.Add(_web);

        _suspendTimer = new System.Windows.Forms.Timer { Interval = 15_000 };
        _suspendTimer.Tick += async (_, _) =>
        {
            _suspendTimer.Stop();
            if (!Visible && _webReady && !_isSuspended && !IsDisposed && _web.CoreWebView2 != null)
            {
                try
                {
                    _web.Visible = false;
                    _isSuspended = await _web.CoreWebView2.TrySuspendAsync();
                }
                catch { }
            }
        };

        Deactivate += (_, _) =>
        {
            // Small grace window right after opening so activation settles cleanly
            if (Visible && Environment.TickCount64 - _shownAtMs > 260)
            {
                _hiddenByBlurAtMs = Environment.TickCount64;
                HideDashboard();
            }
        };

        FormClosing += (_, e) =>
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideDashboard();
            }
        };

        _telemetry.DashboardDataUpdated += OnTelemetryUpdated;
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_TOPMOST;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeMethods.TryEnableRoundedCorners(Handle);
    }

    public void SetSharedEnvironment(CoreWebView2Environment env)
    {
        _sharedEnv = env;
    }

    private async Task EnsureInitializedAsync()
    {
        if (_webReady || _initializing || IsDisposed || _sharedEnv == null) return;
        _initializing = true;
        try
        {
            if (!IsHandleCreated) CreateHandle();
            await _web.EnsureCoreWebView2Async(_sharedEnv);
            var core = _web.CoreWebView2;
            core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;

            var webDir = AssetResolver.ResolveWebDir();
            core.SetVirtualHostNameToFolderMapping("pet.local", webDir, CoreWebView2HostResourceAccessKind.Allow);
            core.WebMessageReceived += OnWebMessageReceived;
            core.Navigate("https://pet.local/dashboard.html");
        }
        catch
        {
            _initializing = false;
        }
    }

    public async void ToggleNearPet(double petPhysX, double petPhysY, int petHeightPhys, Rectangle workArea)
    {
        if (Visible)
        {
            HideDashboard();
            return;
        }
        if (Environment.TickCount64 - _hiddenByBlurAtMs < 360)
        {
            return;
        }

        _suspendTimer.Stop();
        if (!_web.Visible) _web.Visible = true;
        if (_isSuspended && _web.CoreWebView2 != null)
        {
            try { _web.CoreWebView2.Resume(); } catch { }
            _isSuspended = false;
        }

        PositionSmartNearPet(petPhysX, petPhysY, petHeightPhys, workArea);
        _shownAtMs = Environment.TickCount64;
        Show();
        NativeMethods.ShowWindow(Handle, NativeMethods.SW_SHOW);
        NativeMethods.TryEnableRoundedCorners(Handle);
        Activate();
        NativeMethods.SetForegroundWindow(Handle);
        VisibilityStateChanged?.Invoke(true);

        if (!_webReady && !_initializing)
        {
            await EnsureInitializedAsync();
        }
        else if (_webReady)
        {
            PushBundleToWeb(resetToPage1: true);
        }
    }

    public void HideDashboard()
    {
        if (!Visible) return;
        Hide();
        VisibilityStateChanged?.Invoke(false);
        if (_webReady)
        {
            _suspendTimer.Stop();
            _suspendTimer.Start();
        }
    }

    private void PositionSmartNearPet(double petPhysX, double petPhysY, int petHeightPhys, Rectangle workArea)
    {
        if (!IsHandleCreated) CreateHandle();
        var dpi = NativeMethods.GetWindowDpiScale(Handle);
        var margin = (int)Math.Round(12 * dpi);
        var gapX = (int)Math.Round(18 * dpi);
        var gapY = (int)Math.Round(14 * dpi);

        var maxW = Math.Max(360, workArea.Width - margin * 2);
        var maxH = Math.Max(320, workArea.Height - margin * 2);
        var w = Math.Min(maxW, (int)Math.Round(LogicalWidthCss * dpi));
        var h = Math.Min(maxH, (int)Math.Round(LogicalHeightCss * dpi));

        var petHeadY = (int)Math.Round(petPhysY - petHeightPhys);
        var petFootY = (int)Math.Round(petPhysY);
        var petHalfW = (int)Math.Round(petHeightPhys * 0.34);

        // Horizontal choice: pet on right half -> open on left; pet on left half -> open on right
        var petOnRightHalf = petPhysX >= (workArea.Left + workArea.Width * 0.48);
        int x;
        if (petOnRightHalf)
        {
            x = (int)Math.Round(petPhysX - petHalfW - gapX - w);
            if (x < workArea.Left + margin)
                x = (int)Math.Round(petPhysX - w * 0.85);
        }
        else
        {
            x = (int)Math.Round(petPhysX + petHalfW + gapX);
            if (x + w > workArea.Right - margin)
                x = (int)Math.Round(petPhysX - w * 0.15);
        }

        // Vertical choice: prefer above / top-left of pet; if top lacks space (e.g., perched near top of screen), flip below!
        var spaceAboveHead = petHeadY - workArea.Top - margin;
        var spaceBelowFoot = workArea.Bottom - petFootY - margin;
        int y;
        if (petFootY - h - gapY >= workArea.Top + margin)
        {
            // Ideal bottom-right case -> popup sits gracefully up-and-left, bottom aligned slightly above taskbar/foot
            y = Math.Min(workArea.Bottom - h - margin, petFootY - h + (int)Math.Round(petHeightPhys * 0.18));
            if (spaceAboveHead >= h + gapY && Math.Abs((x + w / 2.0) - petPhysX) < (w * 0.45 + petHalfW))
            {
                // Directly overlapping horizontally -> lift cleanly above head
                y = petHeadY - h - gapY;
            }
        }
        else if (spaceBelowFoot >= h + gapY)
        {
            // Perched near screen top -> flip below the pet!
            y = petFootY + gapY;
        }
        else
        {
            // Mid-screen tight space -> align side-by-side vertically clamped
            y = petHeadY;
        }

        x = Math.Clamp(x, workArea.Left + margin, Math.Max(workArea.Left + margin, workArea.Right - w - margin));
        y = Math.Clamp(y, workArea.Top + margin, Math.Max(workArea.Top + margin, workArea.Bottom - h - margin));

        NativeMethods.MoveAndResizeNoActivate(Handle, x, y, w, h);
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            if (!root.TryGetProperty("type", out var tEl)) return;
            switch (tEl.GetString())
            {
                case "ready":
                    _webReady = true;
                    _initializing = false;
                    PushBundleToWeb(resetToPage1: true);
                    break;
                case "close":
                    HideDashboard();
                    break;
                case "refresh":
                    _telemetry.ForceRefreshNow();
                    break;
            }
        }
        catch { }
    }

    private void OnTelemetryUpdated(string liveJson, string historyJson, TelemetryUiSnapshot snap)
    {
        if (!_webReady || !Visible || IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (_webReady && Visible && !IsDisposed)
                    PostBundle(liveJson, historyJson, snap, resetToPage1: false);
            });
        }
        catch { }
    }

    private void PushBundleToWeb(bool resetToPage1)
    {
        var (live, hist, snap) = _telemetry.GetDashboardBundle();
        PostBundle(live, hist, snap, resetToPage1);
    }

    private void PostBundle(string liveJson, string historyJson, TelemetryUiSnapshot snap, bool resetToPage1)
    {
        if (!_webReady || _web.CoreWebView2 == null) return;
        try
        {
            var snapJson = JsonSerializer.Serialize(snap, JsonOptions);
            var safeLive = string.IsNullOrWhiteSpace(liveJson) ? "null" : liveJson;
            var safeHist = string.IsNullOrWhiteSpace(historyJson) ? "null" : historyJson;
            var resetFlag = resetToPage1 ? "true" : "false";
            var msg = $"{{\"type\":\"data\",\"resetPage\":{resetFlag},\"snapshot\":{snapJson},\"live\":{safeLive},\"history\":{safeHist}}}";
            _web.CoreWebView2.PostWebMessageAsJson(msg);
        }
        catch { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _suspendTimer.Stop();
            _suspendTimer.Dispose();
            _telemetry.DashboardDataUpdated -= OnTelemetryUpdated;
        }
        base.Dispose(disposing);
    }
}
