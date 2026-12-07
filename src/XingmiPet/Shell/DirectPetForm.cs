using System.Diagnostics;
using System.Drawing;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using XingmiPet.Audio;
using XingmiPet.Config;
using XingmiPet.Telemetry;

namespace XingmiPet.Shell;

/// <summary>
/// DWM 硬件直通透明桌宠宿主窗口（Phase 2：144Hz 高刷 + 真实窗沿跟随 + 全屏退让）：
/// - WS_EX_NOREDIRECTIONBITMAP + WS_EX_LAYERED + WebView2 Transparent 零拷贝透明合成；
/// - 144Hz 采样线程驱动无顿挫拖拽、全屏 96 向追眼、锚定窗口零延迟同步平移；
/// - 窗口关闭/最小化/挤顶/遮挡自动触发自由落体，全屏游戏/视频自动隐身并停视频解码。
/// </summary>
public sealed class DirectPetForm : Form
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly ConfigStore _configStore;
    private readonly OverlayPreviewForm _overlay;
    private readonly TelemetryService _telemetry;
    private readonly DashboardForm _dashboard;
    private readonly SoundManager _sound;
    private readonly WindowTracker _windowTracker = new();
    private readonly AgyInputBoxTracker _agyInputTracker;
    private readonly WebView2 _web;
    private readonly string _skinsRoot;
    private readonly List<SkinSummary> _skins;
    private readonly string _logPath;

    // High-resolution 144Hz sampling thread with coalesced UI dispatch
    private Thread? _pumpThread;
    private volatile bool _pumpStop;
    private int _uiDispatchPending;
    private volatile int _sampledCurX;
    private volatile int _sampledCurY;
    private volatile bool _sampledLButton;
    private long _lastTopmostGuardMs;
    private long _lastFullscreenCheckMs;
    private long _lastOcclusionCheckMs;
    private bool _timerPeriodRaised;

    // Physical window geometry & pet foot world coordinates (physical px)
    private double _dpiScale = 1.0;
    private int _canvasCssW = 680;
    private int _canvasCssH = 620;
    private double _anchorCssX = 340;
    private double _anchorCssY = 460;
    private double _eyeOffsetCssY = 154;
    private double _petPhysX;
    private double _petPhysY;
    private List<RectangleF> _hitRectsCss = new();

    // Phase 2: Anchored host window tracking (perching on visible window ledges & Antigravity input box)
    private long _anchoredHwnd;
    private bool _anchoredIsAgyInput;
    private double _anchoredOffsetX;
    private int _lastAnchoredWinLeft;
    private int _lastAnchoredWinRight;
    private int _lastAnchoredWinTop;
    private int _lastAnchoredOuterLeft;
    private int _lastAnchoredOuterTop;
    private int _lastAnchoredOuterW;
    private int _lastAnchoredOuterH;
    private long _lastOuterResizeMs;
    private int _lastAnchoredSegLeft;
    private int _lastAnchoredSegRight;
    private long _lastDragAgyWarmMs;
    private long _agyMissSinceMs;
    private double _smoothTargetX;
    private double _smoothTargetY;
    private volatile bool _smoothActive;
    private long _lastSmoothTicks;
    private int _lastBouncedCardTop;
    private string _currentPosture = "stand";

    // Pointer / Drag / Topmost state
    private bool _webReady;
    private volatile bool _isDragging;
    private volatile bool _webPointerDown;
    private long _webPointerDownSinceMs;
    private bool _dragUseAsyncRelease;
    private int _activeDragSeq;
    private int _releasedDragSeq;
    private double _dragPinchCssX;
    private double _dragPinchCssY;
    private int _lastDragCursorX;
    private long _lastDragStampTicks;
    private double _lastDragVxEquiv60;
    private int _lastCursorX = int.MinValue;
    private int _lastCursorY = int.MinValue;
    private bool _passThrough = true;
    private bool _topmost;
    private volatile bool _isHiddenForYield;
    private bool _isContextMenuOpen;
    private bool _isYieldedBehindAgyPopup;
    private IntPtr _yieldPopupTargetHwnd;
    private Rectangle _activeOcclusionRect;
    private long _lastAgyPopupCheckMs;

    // Event-driven Win32 WinEventHooks (instant tray overflow collapse Z-order + fullscreen restore + zero-poll AGY focus!)
    private NativeMethods.WinEventDelegate? _winEventProc;
    private IntPtr _fgEventHook;
    private IntPtr _popupEventHook;
    private IntPtr _focusEventHook;
    private System.Windows.Forms.Timer? _zPulseTimer;
    private int _zPulseRemaining;
    private System.Windows.Forms.Timer? _trimTimer;
    private bool _isGracefulExiting;
    private System.Windows.Forms.Timer? _exitSafetyTimer;

    public event Action<Point>? ContextMenuRequested;
    public event Action? PointerPressedOnPet;
    public event Action? DoubleClickRequested;
    public event Action? SettingsRequested;
    public event Action? ConfigSyncedFromWeb;
    public event Action<CoreWebView2Environment>? WebViewEnvironmentReady;

    public DirectPetForm(
        ConfigStore configStore,
        OverlayPreviewForm overlay,
        TelemetryService telemetry,
        DashboardForm dashboard,
        SoundManager sound)
    {
        _configStore = configStore;
        _overlay = overlay;
        _telemetry = telemetry;
        _dashboard = dashboard;
        _sound = sound;
        _topmost = configStore.Current.Topmost;
        _skinsRoot = AssetResolver.ResolveSkinsRoot();
        _skins = AssetResolver.DiscoverSkins(_skinsRoot);

        var dataDir = Path.GetDirectoryName(configStore.ConfigPath)!;
        _logPath = Path.Combine(dataDir, "runtime.log");
        _agyInputTracker = new AgyInputBoxTracker(WriteLog);
        _agyInputTracker.PopoverStateChanged += OnAgyPopoverStateChanged;
        _windowTracker.AttachAgyInputTracker(_agyInputTracker);

        Text = "星米桌宠 2.0";
        Icon = AssetResolver.LoadAppIcon("app_icon.ico");
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        Bounds = new Rectangle(-10000, -10000, 680, 620);

        _web = new WebView2
        {
            DefaultBackgroundColor = Color.Transparent,
            Dock = DockStyle.Fill
        };
        Controls.Add(_web);

        _telemetry.SnapshotUpdated += OnTelemetrySnapshotUpdated;
        _telemetry.EventTriggered += OnTelemetryEventTriggered;
        _telemetry.AgyExited += OnAgyExited;
        _dashboard.VisibilityStateChanged += OnDashboardVisibilityChanged;

        Load += async (_, _) => await InitializeAsync();
    }

    public IReadOnlyList<SkinSummary> AvailableSkins => _skins;

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= NativeMethods.WS_EX_NOREDIRECTIONBITMAP
                        | NativeMethods.WS_EX_LAYERED
                        | NativeMethods.WS_EX_TRANSPARENT
                        | NativeMethods.WS_EX_TOOLWINDOW
                        | NativeMethods.WS_EX_NOACTIVATE;
            if (_topmost) cp.ExStyle |= NativeMethods.WS_EX_TOPMOST;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeMethods.SetLayeredWindowAttributes(Handle, 0, 255, NativeMethods.LWA_ALPHA);
        _dpiScale = NativeMethods.GetWindowDpiScale(Handle);
        RefreshIgnoredHandles();
    }

    private void RefreshIgnoredHandles()
    {
        var petH = IsHandleCreated ? Handle : IntPtr.Zero;
        var ovH = _overlay.IsHandleCreated ? _overlay.Handle : IntPtr.Zero;
        var dashH = _dashboard.IsHandleCreated ? _dashboard.Handle : IntPtr.Zero;
        _windowTracker.SetIgnoredHandles(petH, ovH, dashH);
    }

    protected override void OnPaintBackground(PaintEventArgs e) { }

    private async Task InitializeAsync()
    {
        try
        {
            NativeMethods.timeBeginPeriod(1);
            _timerPeriodRaised = true;

            var userDataDir = Path.Combine(
                Path.GetDirectoryName(_configStore.ConfigPath)!,
                "WebView2Data");
            // Low-memory Chromium flags: single shared renderer process + capped GPU texture budget + skip unused DXVA/browser services
            var options = new CoreWebView2EnvironmentOptions(
                "--autoplay-policy=no-user-gesture-required " +
                "--disable-background-networking " +
                "--disable-component-update " +
                "--disable-default-apps " +
                "--disable-extensions " +
                "--disable-sync " +
                "--metrics-recording-only " +
                "--no-first-run " +
                "--renderer-process-limit=1 " +
                "--force-gpu-mem-available-mb=64 " +
                "--disable-accelerated-video-decode " +
                "--disable-features=MediaRouter,OptimizationHints,Translate,BackForwardCache");
            var env = await CoreWebView2Environment.CreateAsync(null, userDataDir, options);
            await _web.EnsureCoreWebView2Async(env);
            // Lazy-init: only pass shared env reference without pre-creating hidden WebView2 renderers!
            _dashboard.SetSharedEnvironment(env);
            WebViewEnvironmentReady?.Invoke(env);

            var core = _web.CoreWebView2;
            core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreDevToolsEnabled = true;

            var webDir = AssetResolver.ResolveWebDir();
            core.SetVirtualHostNameToFolderMapping("pet.local", webDir, CoreWebView2HostResourceAccessKind.Allow);
            core.SetVirtualHostNameToFolderMapping("assets.local", _skinsRoot, CoreWebView2HostResourceAccessKind.Allow);

            core.WebMessageReceived += OnWebMessageReceived;

            var work = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1040);
            _dpiScale = NativeMethods.GetWindowDpiScale(Handle);
            _petPhysX = work.Right - Math.Round(_configStore.Current.PetHeightPx * 0.412 * _dpiScale);
            _petPhysY = work.Bottom;
            ApplyWindowGeometry();
            ApplyZOrder(_configStore.Current.Topmost);

            InstallWinEventHooks();
            StartHighResPump();
            ScheduleStartupWorkingSetTrim();
            core.Navigate("https://pet.local/index.html");
            WriteLog($"XingmiPet 2.0 initialized (144Hz + WinEventHook + LowRAM + Telemetry + Sound). dpi={_dpiScale:F2}");
        }
        catch (Exception ex)
        {
            WriteLog($"InitializeAsync FAILED: {ex}");
            MessageBox.Show($"星米桌宠 WebView2 初始化失败：\n{ex.Message}", "星米桌宠 2.0", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void StartHighResPump()
    {
        _pumpStop = false;
        _pumpThread = new Thread(() =>
        {
            var prevX = int.MinValue;
            var prevY = int.MinValue;
            var prevDown = false;
            var sw = Stopwatch.StartNew();
            long lastHousekeepMs = 0;

            while (!_pumpStop)
            {
                if (NativeMethods.GetCursorPos(out var cur))
                {
                    var down = NativeMethods.IsLeftMouseDown();
                    var moved = cur.X != prevX || cur.Y != prevY || down != prevDown;
                    var nowMs = sw.ElapsedMilliseconds;
                    // High-frequency 14ms housekeep ONLY while dragging, smoothing, or holding mouse down to drag an anchored window;
                    // when quietly perched with mouse up, 55ms (~18Hz) cuts idle C# CPU by ~4x while WinEventHook stays <1ms!
                    var hasAnchor = Volatile.Read(ref _anchoredHwnd) != 0;
                    var housekeepPeriod = hasAnchor
                        ? ((_smoothActive || down) ? 14 : 55)
                        : (_isHiddenForYield ? 75 : 130);
                    var needHousekeep = (nowMs - lastHousekeepMs) >= housekeepPeriod;

                    if (_isDragging || moved || needHousekeep)
                    {
                        _sampledCurX = cur.X;
                        _sampledCurY = cur.Y;
                        _sampledLButton = down;
                        prevX = cur.X;
                        prevY = cur.Y;
                        prevDown = down;
                        if (needHousekeep) lastHousekeepMs = nowMs;

                        if (Interlocked.CompareExchange(ref _uiDispatchPending, 1, 0) == 0)
                        {
                            try
                            {
                                if (IsHandleCreated && !IsDisposed)
                                    BeginInvoke(ProcessSampledFrame);
                                else
                                    Interlocked.Exchange(ref _uiDispatchPending, 0);
                            }
                            catch
                            {
                                Interlocked.Exchange(ref _uiDispatchPending, 0);
                            }
                        }
                    }
                }
                Thread.Sleep(6);
            }
        })
        {
            IsBackground = true,
            Priority = ThreadPriority.AboveNormal,
            Name = "XingmiHighResPump"
        };
        _pumpThread.Start();
    }

    private void ProcessSampledFrame()
    {
        Interlocked.Exchange(ref _uiDispatchPending, 0);
        if (!IsHandleCreated || IsDisposed) return;

        var nowMs = Environment.TickCount64;

        // 1. Fullscreen game / video auto-yield check (fast 80ms cadence while hidden, plus instant WinEventHook!)
        var fsPeriod = _isHiddenForYield ? 80 : 280;
        if (nowMs - _lastFullscreenCheckMs >= fsPeriod)
        {
            _lastFullscreenCheckMs = nowMs;
            CheckFullscreenYieldNow();
        }

        if (_isHiddenForYield) return;

        var curX = _sampledCurX;
        var curY = _sampledCurY;
        var lDown = _sampledLButton;

        var currentDpi = NativeMethods.GetWindowDpiScale(Handle);
        if (Math.Abs(currentDpi - _dpiScale) > 0.01)
        {
            _dpiScale = currentDpi;
            ApplyWindowGeometry();
            PostToWeb(new { type = "dpiChanged", dpiScale = _dpiScale, workArea = CurrentWorkAreaDto(), monitorBounds = CurrentMonitorBoundsDto() });
        }

        // 2. Active high-refresh external dragging
        if (_isDragging)
        {
            var nowTicks = Stopwatch.GetTimestamp();
            var dtSec = Math.Max(0.002, (nowTicks - _lastDragStampTicks) / (double)Stopwatch.Frequency);
            _lastDragStampTicks = nowTicks;

            var dxCss = (curX - _lastDragCursorX) / _dpiScale;
            var vxEquiv60 = (dxCss / dtSec) / 60.0;
            _lastDragCursorX = curX;
            _lastDragVxEquiv60 = vxEquiv60;

            if (lDown && !_dragUseAsyncRelease)
            {
                _dragUseAsyncRelease = true;
            }

            var dragReleased = _dragUseAsyncRelease ? !lDown : !_webPointerDown;
            if (dragReleased)
            {
                EndExternalDrag(curX, curY, vxEquiv60);
                return;
            }

            // Pre-warm Antigravity composer UIA cache asynchronously while dragging so dropTarget lookup is 0ms!
            if (_configStore.Current.AgyInputPerchEnabled && (nowMs - _lastDragAgyWarmMs) >= 240)
            {
                _lastDragAgyWarmMs = nowMs;
                var dragWork = NativeMethods.GetWorkAreaContaining(new Point(curX, curY));
                var agyWins = _windowTracker.FindVisibleAntigravityWindows(dragWork);
                if (agyWins.Count > 0)
                {
                    _agyInputTracker.RequestBackgroundRefresh(agyWins[0], _dpiScale, activeAnchored: false);
                }
            }

            var mon = NativeMethods.GetMonitorBoundsContaining(new Point(curX, curY));
            var minDragX = mon.Left + 24 * _dpiScale;
            var maxDragX = mon.Right - 24 * _dpiScale;
            _petPhysX = Math.Clamp(curX - _dragPinchCssX * _dpiScale, minDragX, maxDragX);
            _petPhysY = curY - _dragPinchCssY * _dpiScale;
            ApplyWindowGeometry();

            PostToWeb(new
            {
                type = "dragMove",
                dragSeq = _activeDragSeq,
                vxCss = vxEquiv60,
                petPhysX = _petPhysX,
                petPhysY = _petPhysY,
                dpiScale = _dpiScale
            });
            return;
        }

        // 3. Anchored desktop window / Antigravity input box tracking (drag-follow, multi-line grow, ceiling squeeze, occlusion!)
        var anchorHwnd = Volatile.Read(ref _anchoredHwnd);
        if (anchorHwnd != 0 && _webReady)
        {
            var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
            var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
            var isAgyInput = _anchoredIsAgyInput;
            var doOcc = (nowMs - _lastOcclusionCheckMs) >= 160;
            if (doOcc) _lastOcclusionCheckMs = nowMs;

            if (isAgyInput)
            {
                if (!_configStore.Current.AgyInputPerchEnabled)
                {
                    _agyInputTracker.ClearCacheFor(new IntPtr(anchorHwnd));
                }
                else
                {
                    var fgNow = NativeMethods.GetForegroundWindow();
                    var agyFg = fgNow != IntPtr.Zero && _agyInputTracker.IsAntigravityProcessWindow(fgNow);
                    _agyInputTracker.RequestBackgroundRefresh(new IntPtr(anchorHwnd), _dpiScale, activeAnchored: true, agyIsForeground: agyFg);
                }
            }

            var tr = _windowTracker.TrackAnchoredWindow(
                anchorHwnd, isAgyInput, (int)Math.Round(_petPhysX), petHPhys, _currentPosture, work, _dpiScale, doOcc);

            if (!tr.Valid)
            {
                // Brief anti-glitch grace (200ms) only when Antigravity host window is still visible & unoccluded
                // so a 1-frame React DOM remount never flickers, while real BTW/tab floor removal drops crisply!
                if (isAgyInput && tr.DetachReason == "closed" && tr.HostWindowAlive && _configStore.Current.AgyInputPerchEnabled)
                {
                    if (_agyMissSinceMs == 0) _agyMissSinceMs = nowMs;
                    if (nowMs - _agyMissSinceMs < 200)
                    {
                        goto AfterAnchorTrack;
                    }
                }

                TriggerAnchorDetach(anchorHwnd, isAgyInput, tr.DetachReason, work, petHPhys);
            }
            else
            {
                _agyMissSinceMs = 0;
                var effSegL = tr.SegValid ? tr.SegLeft : (_lastAnchoredSegLeft != 0 ? _lastAnchoredSegLeft + (tr.WinLeft - _lastAnchoredWinLeft) : tr.SegLeft);
                var effSegR = tr.SegValid ? tr.SegRight : (_lastAnchoredSegRight != 0 ? _lastAnchoredSegRight + (tr.WinRight - _lastAnchoredWinRight) : tr.SegRight);
                var outerMoved = tr.OuterWinLeft != _lastAnchoredOuterLeft || tr.OuterWinTop != _lastAnchoredOuterTop;
                var outerResized = (_lastAnchoredOuterW > 0 && Math.Abs(tr.OuterWinWidth - _lastAnchoredOuterW) > 4)
                                || (_lastAnchoredOuterH > 0 && Math.Abs(tr.OuterWinHeight - _lastAnchoredOuterH) > 4);
                if (outerResized) _lastOuterResizeMs = nowMs;
                var pureOuterDrag = outerMoved && !outerResized;
                var recentlyResized = _lastOuterResizeMs != 0 && (nowMs - _lastOuterResizeMs) < 750;
                var geomChanged = outerMoved
                               || outerResized
                               || tr.WinLeft != _lastAnchoredWinLeft
                               || tr.WinRight != _lastAnchoredWinRight
                               || tr.WinTop != _lastAnchoredWinTop
                               || effSegL != _lastAnchoredSegLeft
                               || effSegR != _lastAnchoredSegRight;

                // For a normal desktop window resized or snapped (width/height changed):
                // NEVER yank her sideways! Drop her physically if the top edge moved out from under her feet or jumped vertically!
                if (!isAgyInput && outerResized)
                {
                    var footSlack = 12 * _dpiScale;
                    var dyTop = tr.WinTop - _petPhysY;
                    if (_petPhysX < tr.WinLeft - footSlack || _petPhysX > tr.WinRight + footSlack)
                    {
                        TriggerAnchorDetach(anchorHwnd, false, "closed", work, petHPhys);
                        goto AfterAnchorTrack;
                    }
                    if (dyTop > 60 * _dpiScale)
                    {
                        TriggerAnchorDetach(anchorHwnd, false, "dropped", work, petHPhys, allowRelandSameHwnd: true);
                        goto AfterAnchorTrack;
                    }
                    if (dyTop < -80 * _dpiScale)
                    {
                        TriggerAnchorDetach(anchorHwnd, false, "closed", work, petHPhys, allowRelandSameHwnd: false);
                        goto AfterAnchorTrack;
                    }
                }

                var pad = (int)Math.Round((isAgyInput ? 18 : 34) * _dpiScale);
                var minX = Math.Max(tr.WinLeft + pad, effSegL);
                var maxX = Math.Max(minX, Math.Min(tr.WinRight - pad, effSegR));

                if (geomChanged)
                {
                    var outerDx = tr.OuterWinLeft - _lastAnchoredOuterLeft;
                    var prevTop = _lastAnchoredWinTop;

                    _lastAnchoredOuterLeft = tr.OuterWinLeft;
                    _lastAnchoredOuterTop = tr.OuterWinTop;
                    _lastAnchoredOuterW = tr.OuterWinWidth;
                    _lastAnchoredOuterH = tr.OuterWinHeight;
                    _lastAnchoredWinLeft = tr.WinLeft;
                    _lastAnchoredWinRight = tr.WinRight;
                    _lastAnchoredWinTop = tr.WinTop;
                    _lastAnchoredSegLeft = effSegL;
                    _lastAnchoredSegRight = effSegR;

                    var triggerBounce = false;
                    if (pureOuterDrag)
                    {
                        // Outer host window dragged (size unchanged) -> instant 144Hz 1:1 follow!
                        _smoothActive = false;
                        if (isAgyInput)
                        {
                            _petPhysX = Math.Clamp(_petPhysX + outerDx, minX, maxX);
                            _petPhysY = tr.WinTop;
                        }
                        else
                        {
                            _petPhysX = Math.Clamp(tr.WinLeft + _anchoredOffsetX, minX, maxX);
                            _petPhysY = tr.WinTop;
                        }
                        _anchoredOffsetX = _petPhysX - tr.WinLeft;
                        _lastBouncedCardTop = tr.WinTop;
                        ApplyWindowGeometry();
                    }
                    else if (!isAgyInput)
                    {
                        // Normal window gently resized while still under feet -> keep X stationary and track top edge!
                        _smoothActive = false;
                        var targetX = _petPhysX;
                        if (targetX < minX && (minX - targetX) <= 24 * _dpiScale) targetX = minX;
                        else if (targetX > maxX && (targetX - maxX) <= 24 * _dpiScale) targetX = maxX;
                        _petPhysX = targetX;
                        _petPhysY = tr.WinTop;
                        _anchoredOffsetX = _petPhysX - tr.WinLeft;
                        _lastBouncedCardTop = tr.WinTop;
                        ApplyWindowGeometry();
                    }
                    else
                    {
                        // Antigravity maximize / restore / resize OR inner multi-line / BTW shift:
                        // NEVER apply outerDx! If maximize dropped the box straight down beneath her, free-fall onto it;
                        // if restore shrank the box way up above her, detach & fall down cleanly!
                        var dyTop = tr.WinTop - _petPhysY;
                        if (recentlyResized && dyTop > 56 * _dpiScale)
                        {
                            TriggerAnchorDetach(anchorHwnd, true, "dropped", work, petHPhys, allowRelandSameHwnd: true);
                            goto AfterAnchorTrack;
                        }
                        if (recentlyResized && dyTop < -76 * _dpiScale)
                        {
                            TriggerAnchorDetach(anchorHwnd, true, "closed", work, petHPhys, allowRelandSameHwnd: false);
                            goto AfterAnchorTrack;
                        }

                        var targetX = _petPhysX;
                        if (targetX < minX && (minX - targetX) <= 22 * _dpiScale) targetX = minX;
                        else if (targetX > maxX && (targetX - maxX) <= 22 * _dpiScale) targetX = maxX;
                        var targetY = (double)tr.WinTop;

                        if (!recentlyResized && Math.Abs(tr.WinTop - _lastBouncedCardTop) >= 18 * _dpiScale && prevTop != 0)
                        {
                            _lastBouncedCardTop = tr.WinTop;
                            triggerBounce = true;
                        }
                        else if (recentlyResized)
                        {
                            _lastBouncedCardTop = tr.WinTop;
                        }

                        if (Math.Abs(targetX - _petPhysX) > 0.6 || Math.Abs(targetY - _petPhysY) > 0.6)
                        {
                            _smoothTargetX = targetX;
                            _smoothTargetY = targetY;
                            _smoothActive = true;
                            _lastSmoothTicks = Stopwatch.GetTimestamp();
                        }
                    }

                    PostToWeb(new
                    {
                        type = "anchorMoved",
                        petPhysX = _petPhysX,
                        petPhysY = _petPhysY,
                        winLeft = tr.WinLeft,
                        winRight = tr.WinRight,
                        winTop = tr.WinTop,
                        segLeft = effSegL,
                        segRight = effSegR,
                        isAgyInput,
                        bounce = triggerBounce
                    });
                }

                // 144Hz smooth glide for Antigravity multi-line lift/drop & gentle X clamp (zero teleport!)
                if (isAgyInput && _smoothActive)
                {
                    var nowTicks = Stopwatch.GetTimestamp();
                    var dt = Math.Clamp((nowTicks - _lastSmoothTicks) / (double)Stopwatch.Frequency, 0.001, 0.05);
                    _lastSmoothTicks = nowTicks;
                    var alpha = 1.0 - Math.Exp(-dt * 28.0);
                    _petPhysX += (_smoothTargetX - _petPhysX) * alpha;
                    _petPhysY += (_smoothTargetY - _petPhysY) * alpha;
                    if (Math.Abs(_smoothTargetX - _petPhysX) < 0.7 && Math.Abs(_smoothTargetY - _petPhysY) < 0.7)
                    {
                        _petPhysX = _smoothTargetX;
                        _petPhysY = _smoothTargetY;
                        _smoothActive = false;
                    }
                    _anchoredOffsetX = _petPhysX - _lastAnchoredWinLeft;
                    ApplyWindowGeometry();
                    PostToWeb(new
                    {
                        type = "anchorMoved",
                        petPhysX = _petPhysX,
                        petPhysY = _petPhysY,
                        winLeft = _lastAnchoredWinLeft,
                        winRight = _lastAnchoredWinRight,
                        winTop = (int)Math.Round(_petPhysY),
                        segLeft = _lastAnchoredSegLeft,
                        segRight = _lastAnchoredSegRight,
                        isAgyInput,
                        bounce = false
                    });
                }
            }
        }
        AfterAnchorTrack:;

        if (_webPointerDown && !lDown && (nowMs - _webPointerDownSinceMs) > 15_000)
        {
            _webPointerDown = false;
        }
        var effectiveLeftDown = lDown || _webPointerDown;
        var overHit = _isYieldedBehindAgyPopup
            ? false
            : UpdatePassThroughForCursor(curX, curY, effectiveLeftDown);

        // 4. High-refresh cursor streaming for 96-dir gaze & ring mini-bar
        if (_webReady && (curX != _lastCursorX || curY != _lastCursorY))
        {
            _lastCursorX = curX;
            _lastCursorY = curY;

            NativeMethods.GetWindowRect(Handle, out var wr);
            var localCssX = (curX - wr.Left) / _dpiScale;
            var localCssY = (curY - wr.Top) / _dpiScale;
            PostToWeb(new
            {
                type = "cursor",
                localCssX,
                localCssY,
                screenPhysX = curX,
                screenPhysY = curY,
                overHit
            });
        }

        // 5. Antigravity popover low-freq safety watchdog (ONLY runs when a popup/OS popup is active; 0% idle UIA polling!)
        if (_topmost && (nowMs - _lastAgyPopupCheckMs >= 180))
        {
            _lastAgyPopupCheckMs = nowMs;
            UpdateAntigravityPopoverWatchdog();
        }

        // 6. Active Z-order guard: stay above taskbar while yielding to tray overflow popup, own context menu, & Antigravity popovers
        if (_topmost && !_isYieldedBehindAgyPopup && !_isContextMenuOpen && (nowMs - _lastTopmostGuardMs >= 140))
        {
            _lastTopmostGuardMs = nowMs;
            NativeMethods.EnsureAboveTaskbar(Handle);
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            if (!root.TryGetProperty("type", out var typeEl)) return;
            var type = typeEl.GetString();

            switch (type)
            {
                case "ready":
                    _webReady = true;
                    SendInitPayload();
                    break;

                case "layoutMetrics":
                    HandleLayoutMetrics(root);
                    break;

                case "movePet":
                    if (root.TryGetProperty("x", out var mx) && root.TryGetProperty("y", out var my))
                    {
                        _petPhysX = mx.GetDouble();
                        _petPhysY = my.GetDouble();
                        if (_smoothActive) _smoothTargetX = _petPhysX;
                        if (Volatile.Read(ref _anchoredHwnd) != 0)
                            _anchoredOffsetX = _petPhysX - _lastAnchoredWinLeft;
                        ApplyWindowGeometry();
                    }
                    break;

                case "anchorWindow":
                {
                    var hwnd = root.TryGetProperty("hwnd", out var hEl) ? hEl.GetInt64() : 0;
                    var isAgyInput = root.TryGetProperty("isAgyInput", out var aEl) && aEl.GetBoolean();
                    if (hwnd != 0)
                    {
                        var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
                        var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
                        var tr = _windowTracker.TrackAnchoredWindow(
                            hwnd, isAgyInput, (int)Math.Round(_petPhysX), petHPhys, _currentPosture, work, _dpiScale, checkOcclusion: true);

                        if (!tr.Valid)
                        {
                            // Ground already vanished/occluded while pet was falling through the air -> never hover in mid-air!
                            TriggerAnchorDetach(hwnd, isAgyInput, tr.DetachReason, work, petHPhys);
                            break;
                        }

                        _anchoredIsAgyInput = isAgyInput;
                        _agyMissSinceMs = 0;
                        _smoothActive = false;
                        _lastAnchoredOuterLeft = tr.OuterWinLeft;
                        _lastAnchoredOuterTop = tr.OuterWinTop;
                        _lastAnchoredOuterW = tr.OuterWinWidth;
                        _lastAnchoredOuterH = tr.OuterWinHeight;
                        _lastOuterResizeMs = 0;
                        _lastAnchoredWinLeft = tr.WinLeft;
                        _lastAnchoredWinRight = tr.WinRight;
                        _lastAnchoredWinTop = tr.WinTop;
                        _lastBouncedCardTop = tr.WinTop;
                        _lastAnchoredSegLeft = tr.SegValid ? tr.SegLeft : tr.WinLeft;
                        _lastAnchoredSegRight = tr.SegValid ? tr.SegRight : tr.WinRight;
                        _anchoredOffsetX = _petPhysX - tr.WinLeft;
                        Volatile.Write(ref _anchoredHwnd, hwnd);

                        if (Math.Abs(_petPhysY - tr.WinTop) > 1.0)
                        {
                            _petPhysY = tr.WinTop;
                            ApplyWindowGeometry();
                        }
                    }
                    else
                    {
                        Volatile.Write(ref _anchoredHwnd, 0);
                        _anchoredIsAgyInput = false;
                        _smoothActive = false;
                        _agyMissSinceMs = 0;
                        _lastAnchoredOuterW = 0;
                        _lastAnchoredOuterH = 0;
                        _lastOuterResizeMs = 0;
                    }
                    break;
                }

                case "postureChanged":
                    if (root.TryGetProperty("posture", out var pEl))
                        _currentPosture = pEl.GetString() ?? "stand";
                    break;

                case "requestPerchWindow":
                {
                    RefreshIgnoredHandles();
                    var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
                    var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
                    var seg = _windowTracker.FindBestPerchWindow(work, petHPhys, _dpiScale, _configStore.Current.AgyInputPerchEnabled);
                    var intent = root.TryGetProperty("intent", out var iEl) ? iEl.GetString() : "sit";
                    PostToWeb(new
                    {
                        type = "perchWindowResult",
                        intent,
                        found = seg != null,
                        workArea = RectToDto(work),
                        window = seg == null ? null : new
                        {
                            hwnd = seg.Hwnd,
                            segLeft = seg.SegLeft,
                            segRight = seg.SegRight,
                            top = seg.Top,
                            winLeft = seg.WinLeft,
                            winRight = seg.WinRight,
                            isAgyInput = seg.IsAgyInput
                        }
                    });
                    break;
                }

                case "requestPerchAgyInput":
                {
                    _ = HandleRequestPerchAgyInputAsync();
                    break;
                }

                case "webPointerState":
                {
                    var isDown = root.TryGetProperty("down", out var dEl) && dEl.GetBoolean();
                    _webPointerDown = isDown;
                    if (isDown)
                    {
                        PointerPressedOnPet?.Invoke();
                        _webPointerDownSinceMs = Environment.TickCount64;
                        if (!_isHiddenForYield && !_isYieldedBehindAgyPopup)
                            SetPassThrough(false);
                    }
                    break;
                }

                case "dragStart":
                    Volatile.Write(ref _anchoredHwnd, 0);
                    _anchoredIsAgyInput = false;
                    _smoothActive = false;
                    _agyMissSinceMs = 0;
                    _lastAnchoredOuterW = 0;
                    _lastAnchoredOuterH = 0;
                    _lastOuterResizeMs = 0;
                    StartExternalDrag(
                        root.TryGetProperty("dragSeq", out var ds) ? ds.GetInt32() : 0,
                        root.TryGetProperty("pinchCssX", out var px) ? px.GetDouble() : 0,
                        root.TryGetProperty("pinchCssY", out var py) ? py.GetDouble() : -_configStore.Current.PetHeightPx * 0.8);
                    break;

                case "dragRelease":
                {
                    var relSeq = root.TryGetProperty("dragSeq", out var rs) ? rs.GetInt32() : 0;
                    if (relSeq > _releasedDragSeq) _releasedDragSeq = relSeq;
                    _webPointerDown = false;
                    if (_isDragging && (relSeq == 0 || relSeq == _activeDragSeq))
                    {
                        var hasCur = NativeMethods.GetCursorPos(out var relPt);
                        EndExternalDrag(hasCur ? relPt.X : _sampledCurX, hasCur ? relPt.Y : _sampledCurY, _lastDragVxEquiv60);
                    }
                    break;
                }

                case "openContextMenu":
                    if (NativeMethods.GetCursorPos(out var pt))
                        ContextMenuRequested?.Invoke(new Point(pt.X, pt.Y));
                    break;

                case "openSettings":
                    SettingsRequested?.Invoke();
                    break;

                case "doubleClick":
                    ToggleDashboard();
                    DoubleClickRequested?.Invoke();
                    break;

                case "wheelResize":
                    if (root.TryGetProperty("petHeightPx", out var rh))
                    {
                        var nextH = Math.Clamp(rh.GetInt32(), 120, 360);
                        if (nextH != _configStore.Current.PetHeightPx)
                        {
                            _configStore.Update(c => c.PetHeightPx = nextH);
                            ConfigSyncedFromWeb?.Invoke();
                        }
                    }
                    break;

                case "patrolStateChanged":
                    if (root.TryGetProperty("enabled", out var pe))
                    {
                        var on = pe.GetBoolean();
                        if (on != _configStore.Current.PatrolEnabled)
                        {
                            _configStore.Update(c => c.PatrolEnabled = on);
                            ConfigSyncedFromWeb?.Invoke();
                        }
                    }
                    break;

                case "playSound":
                    if (root.TryGetProperty("kind", out var sk))
                        _sound.Play(sk.GetString() ?? "", suppressByYield: _isHiddenForYield);
                    break;

                case "exitAnimationDone":
                    FinishExitNow();
                    break;

                case "log":
                    if (root.TryGetProperty("msg", out var lg))
                        WriteLog("[WEB] " + lg.GetString());
                    break;
            }
        }
        catch (Exception ex)
        {
            WriteLog($"WebMessage error: {ex.Message}");
        }
    }

    private void HandleLayoutMetrics(JsonElement root)
    {
        _dpiScale = NativeMethods.GetWindowDpiScale(Handle);
        if (root.TryGetProperty("canvasW", out var cw)) _canvasCssW = Math.Max(160, (int)Math.Ceiling(cw.GetDouble()));
        if (root.TryGetProperty("canvasH", out var ch)) _canvasCssH = Math.Max(160, (int)Math.Ceiling(ch.GetDouble()));
        if (root.TryGetProperty("anchorX", out var ax)) _anchorCssX = ax.GetDouble();
        if (root.TryGetProperty("anchorY", out var ay)) _anchorCssY = ay.GetDouble();
        if (root.TryGetProperty("eyeOffsetY", out var ey)) _eyeOffsetCssY = ey.GetDouble();

        var rects = new List<RectangleF>();
        if (root.TryGetProperty("hitRects", out var arr) && arr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in arr.EnumerateArray())
            {
                rects.Add(new RectangleF(
                    (float)item.GetProperty("x").GetDouble(),
                    (float)item.GetProperty("y").GetDouble(),
                    (float)item.GetProperty("w").GetDouble(),
                    (float)item.GetProperty("h").GetDouble()));
            }
        }
        _hitRectsCss = rects;
        ApplyWindowGeometry();
    }

    private void ApplyWindowGeometry()
    {
        if (!IsHandleCreated || IsDisposed) return;
        _dpiScale = NativeMethods.GetWindowDpiScale(Handle);
        var physW = Math.Max(100, (int)Math.Round(_canvasCssW * _dpiScale));
        var physH = Math.Max(100, (int)Math.Round(_canvasCssH * _dpiScale));
        var left = (int)Math.Round(_petPhysX - _anchorCssX * _dpiScale);
        var top = (int)Math.Round(_petPhysY - _anchorCssY * _dpiScale);

        if (Width != physW || Height != physH)
            NativeMethods.MoveAndResizeNoActivate(Handle, left, top, physW, physH);
        else
            NativeMethods.MoveNoActivate(Handle, left, top);
    }

    private void StartExternalDrag(int dragSeq, double pinchCssX, double pinchCssY)
    {
        _activeDragSeq = dragSeq;
        var asyncDown = NativeMethods.IsLeftMouseDown();
        if (dragSeq <= _releasedDragSeq || (!asyncDown && !_webPointerDown))
        {
            WriteLog($"dragStart #{dragSeq} received after mouse release -> sending immediate dragEnd recovery");
            var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
            var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
            var dropTarget = _windowTracker.FindDropTarget(
                (int)Math.Round(_petPhysX), (int)Math.Round(_petPhysY),
                _configStore.Current.DropMode, work, petHPhys, _dpiScale,
                includeAgyInput: _configStore.Current.AgyInputPerchEnabled);
            PostToWeb(new
            {
                type = "dragEnd",
                dragSeq = _activeDragSeq,
                vxCss = 0.0,
                petPhysX = _petPhysX,
                petPhysY = _petPhysY,
                dpiScale = _dpiScale,
                workArea = RectToDto(work),
                monitorBounds = CurrentMonitorBoundsDto(),
                dropTarget = DropTargetToDto(dropTarget)
            });
            return;
        }
        _dragPinchCssX = pinchCssX;
        _dragPinchCssY = pinchCssY;
        _dragUseAsyncRelease = asyncDown;
        _lastDragVxEquiv60 = 0.0;
        if (NativeMethods.GetCursorPos(out var cur))
        {
            _lastDragCursorX = cur.X;
            _sampledCurX = cur.X;
            _sampledCurY = cur.Y;
        }
        _lastDragStampTicks = Stopwatch.GetTimestamp();
        _isDragging = true;
        SetPassThrough(false);
        if (_topmost) NativeMethods.SetTopmostNoActivate(Handle);
        if (asyncDown)
        {
            WriteLog($"dragStart #{dragSeq} OK at ({_petPhysX:F0},{_petPhysY:F0})");
        }
        else
        {
            var fg = NativeMethods.GetForegroundWindow();
            var fgCls = fg != IntPtr.Zero ? NativeMethods.GetWindowClassName(fg) : "none";
            WriteLog($"dragStart #{dragSeq} OK (UIPI pointer-capture mode, fg={fgCls}) at ({_petPhysX:F0},{_petPhysY:F0})");
        }
    }

    private void EndExternalDrag(int curX, int curY, double vxEquiv60)
    {
        if (!_isDragging) return;
        _isDragging = false;
        _webPointerDown = false;
        RefreshIgnoredHandles();
        var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
        var throwCss = Math.Clamp(vxEquiv60 * 4.5, -140, 140);
        var predictX = (int)Math.Clamp(
            _petPhysX + throwCss * 0.25 * _dpiScale,
            work.Left + 48 * _dpiScale,
            work.Right - 48 * _dpiScale);
        var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
        var dropTarget = _windowTracker.FindDropTarget(
            predictX, (int)Math.Round(_petPhysY),
            _configStore.Current.DropMode, work, petHPhys, _dpiScale,
            includeAgyInput: _configStore.Current.AgyInputPerchEnabled);

        PostToWeb(new
        {
            type = "dragEnd",
            dragSeq = _activeDragSeq,
            vxCss = vxEquiv60,
            petPhysX = _petPhysX,
            petPhysY = _petPhysY,
            dpiScale = _dpiScale,
            workArea = RectToDto(work),
            monitorBounds = CurrentMonitorBoundsDto(),
            dropTarget = DropTargetToDto(dropTarget)
        });
        UpdatePassThroughForCursor(curX, curY, false);
        if (_topmost) NativeMethods.EnsureAboveTaskbar(Handle);
    }

    private bool UpdatePassThroughForCursor(int curX, int curY, bool leftDown)
    {
        // Any pixel inside an active Antigravity Model/Permission popover is 100% click-through,
        // while unoccluded parts of Xingmi sticking out beside the popover stay fully interactive!
        if (!_activeOcclusionRect.IsEmpty && _activeOcclusionRect.Contains(curX, curY))
        {
            if (!leftDown) SetPassThrough(true);
            return false;
        }

        NativeMethods.GetWindowRect(Handle, out var wr);
        var localCssX = (float)((curX - wr.Left) / _dpiScale);
        var localCssY = (float)((curY - wr.Top) / _dpiScale);

        var overHit = false;
        for (var i = 0; i < _hitRectsCss.Count; i++)
        {
            if (_hitRectsCss[i].Contains(localCssX, localCssY))
            {
                overHit = true;
                break;
            }
        }

        if (!leftDown)
            SetPassThrough(!overHit);

        return overHit;
    }

    private void SetPassThrough(bool transparent)
    {
        if (!IsHandleCreated) return;
        // Always compare against the REAL Win32 ExStyle bit so cached state can never drift out of sync!
        var ex = NativeMethods.GetWindowLong(Handle, NativeMethods.GWL_EXSTYLE);
        var isCurrentlyTransparent = (ex & NativeMethods.WS_EX_TRANSPARENT) != 0;
        _passThrough = transparent;
        if (isCurrentlyTransparent == transparent) return;

        var next = transparent
            ? (ex | NativeMethods.WS_EX_TRANSPARENT)
            : (ex & ~NativeMethods.WS_EX_TRANSPARENT);
        NativeMethods.SetWindowLong(Handle, NativeMethods.GWL_EXSTYLE, next);
    }

    public void ApplyZOrder(bool topmost)
    {
        _topmost = topmost;
        if (!IsHandleCreated) return;
        if (topmost) NativeMethods.SetTopmostNoActivate(Handle);
        else NativeMethods.SetBottomNoActivate(Handle);
    }

    public void SetContextMenuOpen(bool open, IntPtr menuHwnd = default)
    {
        _isContextMenuOpen = open;
        if (open)
        {
            _zPulseTimer?.Stop();
            if (menuHwnd != IntPtr.Zero && IsHandleCreated && !IsDisposed)
            {
                NativeMethods.SetTopmostNoActivate(menuHwnd);
                NativeMethods.PlaceBehindWindowNoActivate(Handle, menuHwnd);
            }
        }
    }

    public void ReinforceTopmostSoon()
    {
        if (!_topmost || _isContextMenuOpen || !IsHandleCreated || IsDisposed) return;
        NativeMethods.EnsureAboveTaskbar(Handle);
        var t = new System.Windows.Forms.Timer { Interval = 100 };
        t.Tick += (_, _) =>
        {
            t.Stop();
            t.Dispose();
            if (_topmost && !_isContextMenuOpen && IsHandleCreated && !IsDisposed)
                NativeMethods.EnsureAboveTaskbar(Handle);
        };
        t.Start();
    }

    public void SetHiddenForYield(bool hidden)
    {
        if (_isHiddenForYield == hidden) return;
        _isHiddenForYield = hidden;
        if (IsHandleCreated)
            NativeMethods.SetLayeredWindowAttributes(Handle, 0, hidden ? (byte)0 : (byte)255, NativeMethods.LWA_ALPHA);
        if (hidden)
        {
            _agyInputTracker.ClearPopoverState();
            ClearOcclusionAndYield();
            SetPassThrough(true);
        }
        if (_webReady) PostToWeb(new { type = "visibilityChanged", hidden });
    }

    public void NotifyConfigChanged()
    {
        ApplyZOrder(_configStore.Current.Topmost);
        if (!_configStore.Current.FullscreenHideEnabled && _isHiddenForYield)
            SetHiddenForYield(false);
        if (_webReady)
        {
            PostToWeb(new
            {
                type = "configChanged",
                config = _configStore.Current,
                dpiScale = _dpiScale,
                workArea = CurrentWorkAreaDto(),
                monitorBounds = CurrentMonitorBoundsDto()
            });
        }
    }

    public void SendCommand(string action, object? payload = null)
    {
        if (!_webReady) return;
        PostToWeb(new { type = "command", action, payload });
        switch (action)
        {
            case "done_cheer": _sound.Play("done", ignoreCooldown: true); break;
            case "approval": _sound.Play("approval", ignoreCooldown: true); break;
            case "error_dizzy": _sound.Play("failed", ignoreCooldown: true); break;
            case "peek": _sound.Play("greeting", ignoreCooldown: true); break;
        }
        ReinforceTopmostSoon();
    }

    public void OpenDevTools()
    {
        try { _web.CoreWebView2?.OpenDevToolsWindow(); } catch { }
    }

    public void PreviewGazeRadius(int outerCssRadius)
    {
        var eyePhysX = (int)Math.Round(_petPhysX);
        var eyePhysY = (int)Math.Round(_petPhysY - _eyeOffsetCssY * _dpiScale);
        var blindCss = Math.Max(14, (int)Math.Round(32.0 * (_configStore.Current.PetHeightPx / 265.0)));
        _overlay.ShowGazeRadius(eyePhysX, eyePhysY, outerCssRadius, blindCss, _dpiScale);
    }

    public void PreviewPatrolBounds(int patrolWidthCss)
    {
        var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
        var safeRightPadCss = Math.Max(52.0, _configStore.Current.PetHeightPx * 0.35);
        var rightPhys = work.Right - (int)Math.Round(safeRightPadCss * _dpiScale);
        var leftPhys = Math.Max(work.Left + (int)Math.Round(safeRightPadCss * _dpiScale), rightPhys - (int)Math.Round(patrolWidthCss * _dpiScale));
        _overlay.ShowPatrolBounds(work, leftPhys, rightPhys, work.Bottom, patrolWidthCss, _dpiScale);
    }

    public void HidePreviewOverlay() => _overlay.HideOverlay();

    public void ToggleDashboard()
    {
        if (!IsHandleCreated || IsDisposed) return;
        RefreshIgnoredHandles();
        var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
        var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
        _dashboard.ToggleNearPet(_petPhysX, _petPhysY, petHPhys, work);
    }

    private void OnDashboardVisibilityChanged(bool open)
    {
        if (_webReady && !IsDisposed && IsHandleCreated)
        {
            PostToWeb(new { type = "dashboardState", open });
        }
        if (!open) ReinforceTopmostSoon();
    }

    private void OnTelemetrySnapshotUpdated(TelemetryUiSnapshot snap)
    {
        if (!_webReady || IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (_webReady && !IsDisposed)
                    PostToWeb(new { type = "telemetrySnapshot", snapshot = snap });
            });
        }
        catch { }
    }

    private void OnTelemetryEventTriggered(TelemetryEvent ev)
    {
        if (!_webReady || IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (_webReady && !IsDisposed)
                {
                    switch (ev.Kind)
                    {
                        case "workCompleted": _sound.Play("done", suppressByYield: _isHiddenForYield); break;
                        case "approvalChanged" when ev.AwaitingDecision: _sound.Play("approval", suppressByYield: _isHiddenForYield); break;
                        case "workError": _sound.Play("failed", suppressByYield: _isHiddenForYield); break;
                    }
                    PostToWeb(new { type = "telemetryEvent", ev });
                }
            });
        }
        catch { }
    }

    private void SendInitPayload()
    {
        var cfg = _configStore.Current;
        if (!_skins.Any(s => s.Id == cfg.SkinId) && _skins.Count > 0)
        {
            _configStore.Update(c => c.SkinId = _skins[0].Id);
        }

        PostToWeb(new
        {
            type = "init",
            config = _configStore.Current,
            skins = _skins,
            dpiScale = _dpiScale,
            petPhysX = _petPhysX,
            petPhysY = _petPhysY,
            workArea = CurrentWorkAreaDto(),
            monitorBounds = CurrentMonitorBoundsDto(),
            telemetry = _telemetry.CurrentSnapshot
        });
    }

    private static object RectToDto(Rectangle r) =>
        new { left = r.Left, top = r.Top, right = r.Right, bottom = r.Bottom, width = r.Width, height = r.Height };

    private Rectangle GetPetVisibleBodyRect()
    {
        var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
        var bodyW = (int)Math.Round(petHPhys * 0.72);
        var bodyH = _currentPosture == "sleep"
            ? (int)Math.Round(petHPhys * 0.56)
            : (int)Math.Round(petHPhys * 1.06);
        var sitDrop = _currentPosture == "sit_ledge" ? (int)Math.Round(petHPhys * 0.24) : 0;
        var pad = (int)Math.Round(10 * _dpiScale);
        var x = (int)Math.Round(_petPhysX) - bodyW / 2 - pad;
        var y = (int)Math.Round(_petPhysY) - bodyH + sitDrop - pad;
        return new Rectangle(x, y, bodyW + pad * 2, bodyH + pad * 2);
    }

    private void OnAgyPopoverStateChanged(IntPtr agyMainHwnd, AgyInputBoxTracker.AgyPopoverHit hit)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (IsDisposed || !IsHandleCreated || _isHiddenForYield || !_topmost || _isGracefulExiting)
                {
                    ClearOcclusionAndYield();
                    return;
                }
                var fg = NativeMethods.GetForegroundWindow();
                if (fg == IntPtr.Zero || !_agyInputTracker.IsAntigravityProcessWindow(fg))
                {
                    ClearOcclusionAndYield();
                    return;
                }
                if (_isYieldedBehindAgyPopup) return; // OS popup Z-yield takes priority

                if (hit.Active && !hit.PopupRect.IsEmpty)
                {
                    SetWebOcclusionRect(hit.PopupRect, hit.SourceTag);
                }
                else
                {
                    SetWebOcclusionRect(Rectangle.Empty);
                }
            });
        }
        catch { }
    }

    private void UpdateAntigravityPopoverWatchdog()
    {
        if (!IsHandleCreated || IsDisposed || _isHiddenForYield || !_topmost || _isGracefulExiting)
        {
            ClearOcclusionAndYield();
            return;
        }

        var fg = NativeMethods.GetForegroundWindow();
        if (fg == IntPtr.Zero || !_agyInputTracker.IsAntigravityProcessWindow(fg))
        {
            _agyInputTracker.ClearPopoverState();
            ClearOcclusionAndYield();
            return;
        }

        var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
        var petRect = GetPetVisibleBodyRect();

        var agyMain = _agyInputTracker.IsAntigravityWindow(fg) ? fg : IntPtr.Zero;
        if (agyMain == IntPtr.Zero)
        {
            var wins = _windowTracker.FindVisibleAntigravityWindows(work);
            if (wins.Count > 0) agyMain = wins[0];
        }
        if (agyMain == IntPtr.Zero)
        {
            ClearOcclusionAndYield();
            return;
        }

        // 1. Separate OS popup HWND -> true OS per-popup Z-order
        var osHit = _agyInputTracker.CheckOsPopupOverlapping(agyMain, petRect, _dpiScale);
        if (osHit.Active && osHit.YieldBehindHwnd != IntPtr.Zero)
        {
            SetWebOcclusionRect(Rectangle.Empty);
            if (!_isYieldedBehindAgyPopup || _yieldPopupTargetHwnd != osHit.YieldBehindHwnd)
            {
                WriteLog($"[AGY-POPUP] OS popup Z-yield behind rect=({osHit.PopupRect.Left},{osHit.PopupRect.Top},{osHit.PopupRect.Width}x{osHit.PopupRect.Height})");
            }
            _isYieldedBehindAgyPopup = true;
            _yieldPopupTargetHwnd = osHit.YieldBehindHwnd;
            SetPassThrough(true);
            NativeMethods.PlaceBehindWindowNoActivate(Handle, osHit.YieldBehindHwnd);
            return;
        }

        RestoreFromAgyPopoverYield();

        // 2. Zero-idle-polling watchdog: ONLY runs a lightweight verification if a popover mask is currently ON!
        if (!_activeOcclusionRect.IsEmpty)
        {
            _agyInputTracker.RequestActivePopoverWatchdog(agyMain, _dpiScale);
        }
    }

    private void SetWebOcclusionRect(Rectangle rect, string? sourceTag = null)
    {
        if (rect == _activeOcclusionRect) return;
        var wasEmpty = _activeOcclusionRect.IsEmpty;
        _activeOcclusionRect = rect;

        if (!rect.IsEmpty && wasEmpty)
        {
            WriteLog($"[AGY-POPUP] Partial occlusion mask ON ({sourceTag}) rect=({rect.Left},{rect.Top},{rect.Width}x{rect.Height})");
        }
        else if (rect.IsEmpty && !wasEmpty)
        {
            WriteLog("[AGY-POPUP] Partial occlusion mask OFF");
        }

        if (_webReady)
        {
            PostToWeb(new
            {
                type = "occlusionRect",
                rect = rect.IsEmpty ? null : new
                {
                    left = rect.Left,
                    top = rect.Top,
                    right = rect.Right,
                    bottom = rect.Bottom
                }
            });
        }
    }

    private void ClearOcclusionAndYield()
    {
        SetWebOcclusionRect(Rectangle.Empty);
        RestoreFromAgyPopoverYield();
    }

    private void RestoreFromAgyPopoverYield()
    {
        if (!_isYieldedBehindAgyPopup) return;
        _isYieldedBehindAgyPopup = false;
        _yieldPopupTargetHwnd = IntPtr.Zero;
        if (_topmost && IsHandleCreated && !IsDisposed && !_isHiddenForYield)
        {
            NativeMethods.SetTopmostNoActivate(Handle);
        }
    }

    private void TriggerAnchorDetach(long anchorHwnd, bool isAgyInput, string reason, Rectangle work, int petHPhys, bool allowRelandSameHwnd = false)
    {
        _agyMissSinceMs = 0;
        _smoothActive = false;
        Volatile.Write(ref _anchoredHwnd, 0);
        _anchoredIsAgyInput = false;
        _lastAnchoredOuterW = 0;
        _lastAnchoredOuterH = 0;
        _lastOuterResizeMs = 0;

        var nextTarget = _windowTracker.FindDropTarget(
            (int)Math.Round(_petPhysX), (int)Math.Round(_petPhysY),
            "gravity", work, petHPhys, _dpiScale, excludeHwnd: allowRelandSameHwnd ? 0 : anchorHwnd,
            includeAgyInput: _configStore.Current.AgyInputPerchEnabled);

        WriteLog($"Anchored {(isAgyInput ? "agy_input" : "window")} detached: reason={reason} -> falling to {nextTarget.Kind} y={nextTarget.SurfaceY}");
        PostToWeb(new
        {
            type = "windowDetached",
            reason,
            workArea = RectToDto(work),
            monitorBounds = CurrentMonitorBoundsDto(),
            dropTarget = DropTargetToDto(nextTarget)
        });
    }

    private async Task HandleRequestPerchAgyInputAsync()
    {
        try
        {
            RefreshIgnoredHandles();
            var work = NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY));
            var petHPhys = (int)Math.Round(_configStore.Current.PetHeightPx * _dpiScale);
            var agyWins = _windowTracker.FindVisibleAntigravityWindows(work);
            foreach (var agyHwnd in agyWins)
            {
                var foundList = await _agyInputTracker.ProbeNowAsync(agyHwnd, _dpiScale);
                if (foundList.Count > 0) break;
            }

            if (IsDisposed || !IsHandleCreated) return;
            BeginInvoke(() =>
            {
                if (IsDisposed || !_webReady) return;
                var seg = _windowTracker.FindVisibleAgyInputLedge(work, petHPhys, _dpiScale, (int)Math.Round(_petPhysX));
                PostToWeb(new
                {
                    type = "perchAgyInputResult",
                    found = seg != null,
                    hasAgyWindow = agyWins.Count > 0,
                    workArea = RectToDto(work),
                    window = seg == null ? null : new
                    {
                        hwnd = seg.Hwnd,
                        segLeft = seg.SegLeft,
                        segRight = seg.SegRight,
                        top = seg.Top,
                        winLeft = seg.WinLeft,
                        winRight = seg.WinRight,
                        isAgyInput = true
                    }
                });
            });
        }
        catch { }
    }

    private static object DropTargetToDto(DropTarget t) =>
        new
        {
            kind = t.Kind,
            hwnd = t.Hwnd,
            surfaceY = t.SurfaceY,
            winLeft = t.WinLeft,
            winRight = t.WinRight,
            segLeft = t.WinLeft,
            segRight = t.WinRight,
            isAgyInput = t.IsAgyInput
        };

    private object CurrentWorkAreaDto() =>
        RectToDto(NativeMethods.GetWorkAreaContaining(new Point((int)_petPhysX, (int)_petPhysY)));

    private object CurrentMonitorBoundsDto() =>
        RectToDto(NativeMethods.GetMonitorBoundsContaining(new Point((int)_petPhysX, (int)_petPhysY)));

    private void PostToWeb(object payload)
    {
        try
        {
            if (_web.CoreWebView2 == null) return;
            var json = JsonSerializer.Serialize(payload, JsonOptions);
            _web.CoreWebView2.PostWebMessageAsJson(json);
        }
        catch { }
    }

    private void WriteLog(string line)
    {
        try
        {
            var fi = new FileInfo(_logPath);
            if (fi.Exists && fi.Length > 2 * 1024 * 1024)
            {
                var prev = _logPath + ".prev";
                File.Move(_logPath, prev, overwrite: true);
            }
            File.AppendAllText(_logPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] {line}{Environment.NewLine}");
        }
        catch { }
    }

    private void InstallWinEventHooks()
    {
        _winEventProc = OnWinEvent;
        var flags = NativeMethods.WINEVENT_OUTOFCONTEXT | NativeMethods.WINEVENT_SKIPOWNPROCESS;
        _fgEventHook = NativeMethods.SetWinEventHook(
            NativeMethods.EVENT_SYSTEM_FOREGROUND,
            NativeMethods.EVENT_SYSTEM_MOVESIZEEND,
            IntPtr.Zero, _winEventProc, 0, 0, flags);
        _popupEventHook = NativeMethods.SetWinEventHook(
            NativeMethods.EVENT_OBJECT_SHOW,
            NativeMethods.EVENT_OBJECT_HIDE,
            IntPtr.Zero, _winEventProc, 0, 0, flags);
        _focusEventHook = NativeMethods.SetWinEventHook(
            NativeMethods.EVENT_OBJECT_FOCUS,
            NativeMethods.EVENT_OBJECT_FOCUS,
            IntPtr.Zero, _winEventProc, 0, 0, flags);
    }

    private void OnWinEvent(
        IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
        int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
    {
        if (!IsHandleCreated || IsDisposed) return;

        // Zero-polling instant Antigravity Model/Permission popover push (<1ms trigger latency, 0% idle CPU!)
        if (eventType == NativeMethods.EVENT_OBJECT_FOCUS)
        {
            if (!_isHiddenForYield && _topmost && hwnd != IntPtr.Zero && _agyInputTracker.IsAntigravityProcessWindow(hwnd))
            {
                if (_anchoredIsAgyInput) _agyInputTracker.BoostInputPolling();
                var agyMain = _agyInputTracker.IsAntigravityWindow(hwnd) ? hwnd : NativeMethods.GetForegroundWindow();
                if (agyMain != IntPtr.Zero && _agyInputTracker.IsAntigravityWindow(agyMain))
                {
                    _agyInputTracker.TriggerEventDrivenPopoverCheck(agyMain, _dpiScale, allowTreeFallback: false);
                }
            }
            return;
        }

        // For OBJECT_SHOW / OBJECT_HIDE, only inspect top-level window events (OBJID_WINDOW == 0)
        if ((eventType == NativeMethods.EVENT_OBJECT_SHOW || eventType == NativeMethods.EVENT_OBJECT_HIDE)
            && (idObject != 0 || idChild != 0))
            return;

        if (eventType == NativeMethods.EVENT_SYSTEM_FOREGROUND || eventType == NativeMethods.EVENT_SYSTEM_MOVESIZEEND)
        {
            CheckFullscreenYieldNow();
            if (eventType == NativeMethods.EVENT_SYSTEM_FOREGROUND)
            {
                if (hwnd == IntPtr.Zero || !_agyInputTracker.IsAntigravityProcessWindow(hwnd))
                {
                    _agyInputTracker.ClearPopoverState();
                    ClearOcclusionAndYield();
                }
                else if (_agyInputTracker.IsAntigravityWindow(hwnd))
                {
                    _agyInputTracker.TriggerEventDrivenPopoverCheck(hwnd, _dpiScale, allowTreeFallback: false);
                }
            }
            if (_topmost && !_isHiddenForYield && !_isYieldedBehindAgyPopup && !_isContextMenuOpen)
            {
                NativeMethods.EnsureAboveTaskbar(Handle);
                var cls = hwnd != IntPtr.Zero ? NativeMethods.GetWindowClassName(hwnd) : "";
                if (cls is "Shell_TrayWnd" or "Shell_SecondaryTrayWnd"
                    or "TopLevelWindowForOverflowXamlIsland" or "NotifyIconOverflowWindow")
                {
                    ScheduleZOrderPulse();
                }
            }
            return;
        }

        if (eventType == NativeMethods.EVENT_OBJECT_SHOW || eventType == NativeMethods.EVENT_OBJECT_HIDE)
        {
            if (hwnd == IntPtr.Zero) return;
            var cls = NativeMethods.GetWindowClassName(hwnd);
            if (cls is "TopLevelWindowForOverflowXamlIsland" or "NotifyIconOverflowWindow" or "TaskListThumbnailWnd")
            {
                if (_topmost && !_isHiddenForYield && !_isYieldedBehindAgyPopup && !_isContextMenuOpen)
                {
                    NativeMethods.EnsureAboveTaskbar(Handle);
                    ScheduleZOrderPulse();
                }
            }
            else if (_isHiddenForYield)
            {
                CheckFullscreenYieldNow();
            }
        }
    }

    private void CheckFullscreenYieldNow()
    {
        if (IsDisposed || !IsHandleCreated) return;
        var shouldHide = _configStore.Current.FullscreenHideEnabled
                      && !_isDragging
                      && _windowTracker.IsFullscreenAppCoveringMonitor(new Point((int)_petPhysX, (int)_petPhysY));
        if (shouldHide != _isHiddenForYield)
        {
            SetHiddenForYield(shouldHide);
            WriteLog(shouldHide ? "Fullscreen detected -> yielding & pausing decode" : "Fullscreen exited -> resuming pet");
            if (!shouldHide && _topmost)
            {
                NativeMethods.EnsureAboveTaskbar(Handle);
            }
        }
    }

    private void ScheduleZOrderPulse()
    {
        _zPulseRemaining = 4; // 4 x 16ms (~64ms) covers Win11 XAML tray-arrow fade/collapse smoothly with zero leg flicker
        if (_zPulseTimer == null)
        {
            _zPulseTimer = new System.Windows.Forms.Timer { Interval = 16 };
            _zPulseTimer.Tick += (_, _) =>
            {
                if (!IsHandleCreated || IsDisposed || !_topmost || _isHiddenForYield || _isYieldedBehindAgyPopup || _isContextMenuOpen || _zPulseRemaining-- <= 0)
                {
                    _zPulseTimer?.Stop();
                    return;
                }
                NativeMethods.EnsureAboveTaskbar(Handle);
            };
        }
        _zPulseTimer.Stop();
        _zPulseTimer.Start();
    }

    private void ScheduleStartupWorkingSetTrim()
    {
        _trimTimer = new System.Windows.Forms.Timer { Interval = 9000 };
        _trimTimer.Tick += (_, _) =>
        {
            _trimTimer?.Stop();
            _trimTimer?.Dispose();
            _trimTimer = null;
            try
            {
                GC.Collect(2, GCCollectionMode.Optimized, blocking: false);
                NativeMethods.SetProcessWorkingSetSize(Process.GetCurrentProcess().Handle, new IntPtr(-1), new IntPtr(-1));
            }
            catch { }
        };
        _trimTimer.Start();
    }

    public void RequestGracefulExit(string reason = "manual")
    {
        if (IsDisposed) return;

        // Second click on Exit while already playing goodbye_magic, or hidden/not-ready -> exit immediately!
        if (_isGracefulExiting || !_webReady || _isHiddenForYield)
        {
            _telemetry.MarkExiting(reason);
            FinishExitNow();
            return;
        }

        _isGracefulExiting = true;
        _smoothActive = false;
        Volatile.Write(ref _anchoredHwnd, 0);
        _anchoredIsAgyInput = false;
        ClearOcclusionAndYield();
        _telemetry.MarkExiting(reason);
        _overlay.HideOverlay();
        _dashboard.HideDashboard();
        WriteLog($"Graceful exit started: reason={reason}");

        PostToWeb(new { type = "goodbyeExit", reason });

        _exitSafetyTimer?.Stop();
        _exitSafetyTimer?.Dispose();
        _exitSafetyTimer = new System.Windows.Forms.Timer { Interval = 5200 };
        _exitSafetyTimer.Tick += (_, _) => FinishExitNow();
        _exitSafetyTimer.Start();
    }

    private void FinishExitNow()
    {
        _exitSafetyTimer?.Stop();
        _exitSafetyTimer?.Dispose();
        _exitSafetyTimer = null;
        if (!IsDisposed)
        {
            Application.Exit();
        }
    }

    private void OnAgyExited()
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (!IsDisposed && _configStore.Current.ExitWithAgy && !_isGracefulExiting)
                {
                    RequestGracefulExit("agy_exit");
                }
            });
        }
        catch { }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason is CloseReason.WindowsShutDown or CloseReason.TaskManagerClosing)
        {
            _telemetry.MarkExiting("system_shutdown");
        }
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (_fgEventHook != IntPtr.Zero) { NativeMethods.UnhookWinEvent(_fgEventHook); _fgEventHook = IntPtr.Zero; }
            if (_popupEventHook != IntPtr.Zero) { NativeMethods.UnhookWinEvent(_popupEventHook); _popupEventHook = IntPtr.Zero; }
            if (_focusEventHook != IntPtr.Zero) { NativeMethods.UnhookWinEvent(_focusEventHook); _focusEventHook = IntPtr.Zero; }
            _winEventProc = null;
            _zPulseTimer?.Stop();
            _zPulseTimer?.Dispose();
            _trimTimer?.Stop();
            _trimTimer?.Dispose();
            _exitSafetyTimer?.Stop();
            _exitSafetyTimer?.Dispose();
            _telemetry.SnapshotUpdated -= OnTelemetrySnapshotUpdated;
            _telemetry.EventTriggered -= OnTelemetryEventTriggered;
            _telemetry.AgyExited -= OnAgyExited;
            _dashboard.VisibilityStateChanged -= OnDashboardVisibilityChanged;
            _pumpStop = true;
            try { _pumpThread?.Join(200); } catch { }
            if (_timerPeriodRaised)
            {
                _timerPeriodRaised = false;
                try { NativeMethods.timeEndPeriod(1); } catch { }
            }
            _agyInputTracker.PopoverStateChanged -= OnAgyPopoverStateChanged;
            _agyInputTracker.Dispose();
            _web.Dispose();
        }
        base.Dispose(disposing);
    }
}
