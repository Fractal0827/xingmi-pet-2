using System.Drawing;

namespace XingmiPet.Shell;

public sealed record LedgeSegment(
    long Hwnd,
    int SegLeft,
    int SegRight,
    int Top,
    int WinLeft,
    int WinRight,
    int WinBottom,
    bool IsAgyInput = false
);

public sealed record DropTarget(
    string Kind,      // "window" | "taskbar" | "air"
    long Hwnd,
    int SurfaceY,
    int WinLeft,
    int WinRight,
    bool IsAgyInput = false
);

public sealed record AnchorTrackResult(
    bool Valid,
    string DetachReason, // "" | "closed" | "squeezed" | "occluded"
    int WinLeft,
    int WinRight,
    int WinTop,
    int WinBottom,
    int SegLeft,
    int SegRight,
    bool SegValid,
    int OuterWinLeft = 0,
    int OuterWinTop = 0,
    bool HostWindowAlive = false,
    int OuterWinWidth = 0,
    int OuterWinHeight = 0
);

/// <summary>
/// Phase 2 Win32 真实桌面窗口感知引擎：
/// - DWM 真实可视边界枚举（过滤阴影、UWP 幽灵窗、最大化、最小化、系统壳层与自身进程）；
/// - Z-order 自顶向下遮挡裁剪，只暴露真正可见、没被上层窗口挡住的窗沿落脚段；
/// - 144Hz 锚定窗口拖动追踪、顶到天花板挤落判定、被上层窗口盖住判定；
/// - 独占/无边框全屏游戏与视频检测（普通最大化窗口绝不误判）。
/// </summary>
public sealed class WindowTracker
{
    private static readonly HashSet<string> ShellIgnoreClasses = new(StringComparer.OrdinalIgnoreCase)
    {
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "Windows.UI.Core.CoreWindow",
        "XamlExplorerHostIslandWindow",
        "TopLevelWindowForOverflowXamlIsland",
        "NotifyIconOverflowWindow",
        "TaskListThumbnailWnd",
        "MultitaskingViewFrame",
        "ForegroundStaging",
        "ApplicationManager_ImmersiveShellWindow",
        "EdgeUiInputTopWndClass",
        "NativeHWNDHost",
        "DummyDWMListenerWindow",
        "#32768"
    };

    private readonly HashSet<IntPtr> _ignoredHandles = new();
    private AgyInputBoxTracker? _agyTracker;

    public void AttachAgyInputTracker(AgyInputBoxTracker tracker) => _agyTracker = tracker;

    public void SetIgnoredHandles(params IntPtr[] handles)
    {
        _ignoredHandles.Clear();
        foreach (var h in handles)
        {
            if (h != IntPtr.Zero) _ignoredHandles.Add(h);
        }
    }

    /// <summary>
    /// 查找当前工作区内可见且未最小化的 Antigravity 顶层窗口（按 Z-order 从顶到底，包含最大化窗口）。
    /// </summary>
    public List<IntPtr> FindVisibleAntigravityWindows(Rectangle workArea)
    {
        var list = new List<IntPtr>();
        if (_agyTracker == null) return list;

        NativeMethods.EnumWindows((hwnd, _) =>
        {
            if (!IsEligibleOccluderWindow(hwnd, out var cls, out var rect))
                return true;

            if (_agyTracker.IsAntigravityWindow(hwnd, cls) && rect.IntersectsWith(workArea))
            {
                list.Add(hwnd);
            }
            return true;
        }, IntPtr.Zero);

        return list;
    }

    /// <summary>
    /// 枚举当前工作区内所有未被遮挡、头顶留有足够空间的可见非最大化顶层窗口顶沿段，
    /// 以及（启用时）可见 Antigravity 窗口内的对话输入框虚拟顶沿段（支持最大化 Antigravity！）。
    /// </summary>
    public List<LedgeSegment> EnumerateVisibleLedges(
        Rectangle workArea,
        int minHeadroomPhys,
        double dpiScale,
        bool includeAgyInput = true)
    {
        var ledges = new List<LedgeSegment>();
        var occluders = new List<Rectangle>();
        var edgeInset = Math.Max(16, (int)Math.Round(20 * dpiScale));
        var minSegWidth = Math.Max(72, (int)Math.Round(86 * dpiScale));
        var minWinW = Math.Max(160, (int)Math.Round(180 * dpiScale));
        var minWinH = Math.Max(70, (int)Math.Round(80 * dpiScale));

        NativeMethods.EnumWindows((hwnd, _) =>
        {
            if (!IsEligibleOccluderWindow(hwnd, out var cls, out var rect))
                return true;

            var isZoomed = NativeMethods.IsZoomed(hwnd);

            // 1. Non-maximized normal windows with enough headroom above top edge can act as perches
            if (!isZoomed
                && rect.Width >= minWinW
                && rect.Height >= minWinH
                && rect.Top >= workArea.Top + minHeadroomPhys
                && rect.Top <= workArea.Bottom - (int)Math.Round(24 * dpiScale))
            {
                var l0 = Math.Max(workArea.Left + edgeInset, rect.Left + edgeInset);
                var r0 = Math.Min(workArea.Right - edgeInset, rect.Right - edgeInset);
                if (r0 - l0 >= minSegWidth)
                {
                    var visibleSpans = SubtractOccluders(l0, r0, rect.Top, occluders, dpiScale);
                    foreach (var (sl, sr) in visibleSpans)
                    {
                        if (sr - sl >= minSegWidth)
                        {
                            ledges.Add(new LedgeSegment(
                                hwnd.ToInt64(), sl, sr, rect.Top,
                                rect.Left, rect.Right, rect.Bottom, IsAgyInput: false));
                        }
                    }
                }
            }

            // 2. Antigravity chat input box virtual ledges (supports /btw multi-pane & maximized Antigravity!)
            if (includeAgyInput
                && _agyTracker != null
                && _agyTracker.IsAntigravityWindow(hwnd, cls))
            {
                var cardRects = _agyTracker.GetInputRectsFast(hwnd, rect, dpiScale);
                var inInset = Math.Max(12, (int)Math.Round(14 * dpiScale));
                foreach (var cardRect in cardRects)
                {
                    if (cardRect.Top < workArea.Top + minHeadroomPhys
                        || cardRect.Top > workArea.Bottom - (int)Math.Round(16 * dpiScale))
                        continue;

                    var l0 = Math.Max(workArea.Left + inInset, cardRect.Left + inInset);
                    var r0 = Math.Min(workArea.Right - inInset, cardRect.Right - inInset);
                    if (r0 - l0 < minSegWidth) continue;

                    var visibleSpans = SubtractOccluders(l0, r0, cardRect.Top, occluders, dpiScale);
                    foreach (var (sl, sr) in visibleSpans)
                    {
                        if (sr - sl >= minSegWidth)
                        {
                            ledges.Add(new LedgeSegment(
                                hwnd.ToInt64(), sl, sr, cardRect.Top,
                                cardRect.Left, cardRect.Right, cardRect.Bottom, IsAgyInput: true));
                        }
                    }
                }
            }

            // Record every solid visible window (including maximized!) as an occluder for windows behind it
            occluders.Add(rect);
            return true;
        }, IntPtr.Zero);

        return ledges;
    }

    /// <summary>
    /// 按落点模式计算猫猫松手/下落时的最终落脚目标（可见窗沿 / AGY输入框顶沿 / 任务栏顶沿 / 空地微落）。
    /// </summary>
    public DropTarget FindDropTarget(
        int petPhysX,
        int petPhysY,
        string dropMode,
        Rectangle workArea,
        int petHeightPhys,
        double dpiScale,
        long excludeHwnd = 0,
        bool includeAgyInput = true)
    {
        var minHeadroom = (int)Math.Round(petHeightPhys * 0.65);
        var ledges = EnumerateVisibleLedges(workArea, minHeadroom, dpiScale, includeAgyInput);

        if (dropMode == "gravity")
        {
            LedgeSegment? best = null;
            var slackUp = (int)Math.Round(36 * dpiScale);
            foreach (var seg in ledges)
            {
                if (seg.Hwnd == excludeHwnd) continue;
                if (petPhysX < seg.SegLeft || petPhysX > seg.SegRight) continue;
                if (seg.Top < petPhysY - slackUp) continue;
                if (best == null || seg.Top < best.Top)
                    best = seg;
            }
            if (best != null)
            {
                return new DropTarget("window", best.Hwnd, best.Top, best.SegLeft, best.SegRight, best.IsAgyInput);
            }
            return new DropTarget("taskbar", 0, workArea.Bottom, workArea.Left, workArea.Right, false);
        }

        // Free-drop mode: light magnetic snap within 135px above a window/input ledge or 145px above taskbar
        var snapWinDist = (int)Math.Round(135 * dpiScale);
        var snapBarDist = (int)Math.Round(145 * dpiScale);
        var slackFreeUp = (int)Math.Round(24 * dpiScale);

        LedgeSegment? nearWin = null;
        foreach (var seg in ledges)
        {
            if (seg.Hwnd == excludeHwnd) continue;
            if (petPhysX < seg.SegLeft || petPhysX > seg.SegRight) continue;
            if (seg.Top >= petPhysY - slackFreeUp && (seg.Top - petPhysY) < snapWinDist)
            {
                if (nearWin == null || seg.Top < nearWin.Top)
                    nearWin = seg;
            }
        }
        if (nearWin != null)
        {
            return new DropTarget("window", nearWin.Hwnd, nearWin.Top, nearWin.SegLeft, nearWin.SegRight, nearWin.IsAgyInput);
        }

        if (petPhysY <= workArea.Bottom && (workArea.Bottom - petPhysY) < snapBarDist)
        {
            return new DropTarget("taskbar", 0, workArea.Bottom, workArea.Left, workArea.Right, false);
        }

        var airY = Math.Min(workArea.Bottom, petPhysY + (int)Math.Round(76 * dpiScale));
        return new DropTarget(
            airY >= workArea.Bottom - (int)Math.Round(6 * dpiScale) ? "taskbar" : "air",
            0, airY, workArea.Left, workArea.Right, false);
    }

    /// <summary>
    /// 找一个最适合“爬上去坐着”的可见窗口顶沿（供控制台一键测试或工作态选窗）。
    /// </summary>
    public LedgeSegment? FindBestPerchWindow(Rectangle workArea, int petHeightPhys, double dpiScale, bool includeAgyInput = true)
    {
        var minHeadroom = (int)Math.Round(petHeightPhys * 0.78);
        var ledges = EnumerateVisibleLedges(workArea, minHeadroom, dpiScale, includeAgyInput);
        if (ledges.Count == 0) return null;

        // Prefer normal visible window first; fall back to Antigravity input box if all windows are maximized
        foreach (var seg in ledges)
        {
            if (!seg.IsAgyInput && (seg.SegRight - seg.SegLeft) >= (int)Math.Round(petHeightPhys * 0.9))
                return seg;
        }
        foreach (var seg in ledges)
        {
            if ((seg.SegRight - seg.SegLeft) >= (int)Math.Round(petHeightPhys * 0.9))
                return seg;
        }
        return ledges[0];
    }

    /// <summary>
    /// 获取当前可见且未被遮挡的 Antigravity 对话输入框顶沿段（多栏 /btw 时优先选离猫猫最近的那一侧）。
    /// </summary>
    public LedgeSegment? FindVisibleAgyInputLedge(Rectangle workArea, int petHeightPhys, double dpiScale, int preferNearX = -1)
    {
        var minHeadroom = (int)Math.Round(petHeightPhys * 0.65);
        var ledges = EnumerateVisibleLedges(workArea, minHeadroom, dpiScale, includeAgyInput: true)
            .Where(s => s.IsAgyInput)
            .ToList();
        if (ledges.Count == 0) return null;
        if (preferNearX < 0 || ledges.Count == 1) return ledges[0];

        return ledges.OrderBy(s =>
        {
            if (preferNearX >= s.SegLeft && preferNearX <= s.SegRight) return 0;
            var mid = (s.SegLeft + s.SegRight) / 2;
            return Math.Abs(mid - preferNearX);
        }).ThenByDescending(s => s.Top).First();
    }

    /// <summary>
    /// 实时追踪猫猫当前锚定站立/坐姿/趴睡的窗口或 Antigravity 输入框：
    /// 返回最新坐标与当前无遮挡可行走区间 (SegLeft..SegRight)，或失稳脱落原因。
    /// </summary>
    public AnchorTrackResult TrackAnchoredWindow(
        long hwndVal,
        bool isAgyInput,
        int petPhysX,
        int petHeightPhys,
        string posture,
        Rectangle workArea,
        double dpiScale,
        bool checkOcclusion)
    {
        var hwnd = new IntPtr(hwndVal);
        if (hwnd == IntPtr.Zero
            || !NativeMethods.IsWindow(hwnd)
            || !NativeMethods.IsWindowVisible(hwnd)
            || NativeMethods.IsIconic(hwnd)
            || (!isAgyInput && NativeMethods.IsZoomed(hwnd))
            || NativeMethods.IsWindowCloaked(hwnd))
        {
            return new AnchorTrackResult(false, "closed", 0, 0, 0, 0, 0, 0, false, 0, 0, false);
        }

        if (!NativeMethods.TryGetVisibleWindowRect(hwnd, out var winRect))
        {
            return new AnchorTrackResult(false, "closed", 0, 0, 0, 0, 0, 0, false, 0, 0, false);
        }

        Rectangle ledgeRect;
        if (isAgyInput)
        {
            // Strict floor-under-feet check (±10px): if switching BTW/tabs pulls the input box out from under petPhysX,
            // do NOT yank the pet sideways — return closed so she detaches and free-falls physically!
            var footSlack = (int)Math.Round(10 * dpiScale);
            if (_agyTracker == null
                || !_agyTracker.TryPickBestInputRectForX(hwnd, winRect, petPhysX, dpiScale, out ledgeRect, maxHorizontalSnapPx: footSlack))
            {
                return new AnchorTrackResult(false, "closed", 0, 0, 0, 0, 0, 0, false, winRect.Left, winRect.Top, true, winRect.Width, winRect.Height);
            }
        }
        else
        {
            ledgeRect = winRect;
        }

        // Check ceiling squeeze headroom based on current posture
        var ratio = posture switch
        {
            "sleep" => 0.42,
            "sit_ledge" => 0.68,
            _ => 0.86
        };
        var needHeadroom = (int)Math.Round(petHeightPhys * ratio);
        if (ledgeRect.Top - workArea.Top < needHeadroom)
        {
            return new AnchorTrackResult(false, "squeezed", ledgeRect.Left, ledgeRect.Right, ledgeRect.Top, ledgeRect.Bottom, 0, 0, false, winRect.Left, winRect.Top, true, winRect.Width, winRect.Height);
        }

        var inset = isAgyInput
            ? Math.Max(12, (int)Math.Round(14 * dpiScale))
            : Math.Max(16, (int)Math.Round(20 * dpiScale));
        var segL = Math.Max(workArea.Left + inset, ledgeRect.Left + inset);
        var segR = Math.Min(workArea.Right - inset, ledgeRect.Right - inset);
        var segValid = false;

        if (checkOcclusion)
        {
            if (IsPointAboveWindowOccluded(hwnd, petPhysX, ledgeRect.Top, dpiScale))
            {
                return new AnchorTrackResult(false, "occluded", ledgeRect.Left, ledgeRect.Right, ledgeRect.Top, ledgeRect.Bottom, 0, 0, false, winRect.Left, winRect.Top, true, winRect.Width, winRect.Height);
            }

            // Compute exact unobstructed horizontal span containing petPhysX so window-ledge patrol never walks under an occluder!
            var occluders = CollectOccludersAbove(hwnd);
            var spans = SubtractOccluders(segL, segR, ledgeRect.Top, occluders, dpiScale);
            if (spans.Count > 0)
            {
                var chosen = spans[0];
                var bestDist = int.MaxValue;
                foreach (var sp in spans)
                {
                    if (petPhysX >= sp.L && petPhysX <= sp.R)
                    {
                        chosen = sp;
                        break;
                    }
                    var d = petPhysX < sp.L ? sp.L - petPhysX : petPhysX - sp.R;
                    if (d < bestDist)
                    {
                        bestDist = d;
                        chosen = sp;
                    }
                }
                segL = chosen.L;
                segR = chosen.R;
                segValid = true;
            }
        }

        return new AnchorTrackResult(true, "", ledgeRect.Left, ledgeRect.Right, ledgeRect.Top, ledgeRect.Bottom, segL, segR, segValid, winRect.Left, winRect.Top, true, winRect.Width, winRect.Height);
    }

    private List<Rectangle> CollectOccludersAbove(IntPtr targetHwnd)
    {
        var list = new List<Rectangle>();
        var cur = NativeMethods.GetWindow(targetHwnd, NativeMethods.GW_HWNDPREV);
        var hops = 0;
        while (cur != IntPtr.Zero && hops++ < 80)
        {
            if (IsEligibleOccluderWindow(cur, out _, out var r))
            {
                list.Add(r);
            }
            cur = NativeMethods.GetWindow(cur, NativeMethods.GW_HWNDPREV);
        }
        return list;
    }

    /// <summary>
    /// 检测猫猫所在显示器当前是否被独占/无边框全屏游戏或全屏视频覆盖（普通最大化窗口绝不误判）。
    /// </summary>
    public bool IsFullscreenAppCoveringMonitor(Point petPoint)
    {
        var fg = NativeMethods.GetForegroundWindow();
        if (fg == IntPtr.Zero || !NativeMethods.IsWindowVisible(fg) || NativeMethods.IsIconic(fg))
            return false;

        if (_ignoredHandles.Contains(fg)) return false;

        var cls = NativeMethods.GetWindowClassName(fg);
        if (ShellIgnoreClasses.Contains(cls)) return false;

        if (!NativeMethods.TryGetVisibleWindowRect(fg, out var fgRect))
            return false;

        var petScreen = Screen.FromPoint(petPoint);
        var fgScreen = Screen.FromHandle(fg);
        if (petScreen.DeviceName != fgScreen.DeviceName)
            return false;

        var mon = petScreen.Bounds;
        var work = petScreen.WorkingArea;

        // True fullscreen covers the entire physical monitor including taskbar strip (when taskbar exists)
        const int tol = 2;
        var coversFullMonitor = fgRect.Left <= mon.Left + tol
                             && fgRect.Top <= mon.Top + tol
                             && fgRect.Right >= mon.Right - tol
                             && fgRect.Bottom >= mon.Bottom - tol;
        if (!coversFullMonitor) return false;

        // Extra guard when taskbar is auto-hidden (work == mon): require captionless borderless/exclusive window
        if (work == mon)
        {
            var style = NativeMethods.GetWindowLong(fg, NativeMethods.GWL_STYLE);
            const int WS_CAPTION = 0x00C00000;
            if ((style & WS_CAPTION) == WS_CAPTION) return false;
        }

        return true;
    }

    private bool IsEligibleOccluderWindow(IntPtr hwnd, out string cls, out Rectangle rect)
    {
        cls = string.Empty;
        rect = Rectangle.Empty;

        if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd))
            return false;

        if (_ignoredHandles.Contains(hwnd)) return false;

        var ex = NativeMethods.GetWindowLong(hwnd, NativeMethods.GWL_EXSTYLE);
        if ((ex & NativeMethods.WS_EX_TOOLWINDOW) != 0) return false;
        if ((ex & NativeMethods.WS_EX_NOACTIVATE) != 0) return false;

        cls = NativeMethods.GetWindowClassName(hwnd);
        if (ShellIgnoreClasses.Contains(cls)) return false;

        if (NativeMethods.GetWindowTextLength(hwnd) == 0) return false;
        if (NativeMethods.IsWindowCloaked(hwnd)) return false;

        return NativeMethods.TryGetVisibleWindowRect(hwnd, out rect);
    }

    private bool IsPointAboveWindowOccluded(IntPtr targetHwnd, int petPhysX, int ledgeTopY, double dpiScale)
    {
        // Only treat an upper window as occluding this ledge when it genuinely overlaps across/past ledgeTopY,
        // NOT when it is cleanly tiled/snapped above the horizontal seam (r.Bottom <= ledgeTopY + seamTol)!
        var seamTol = Math.Max(4, (int)Math.Round(6 * dpiScale));
        var cur = NativeMethods.GetWindow(targetHwnd, NativeMethods.GW_HWNDPREV);
        var hops = 0;

        while (cur != IntPtr.Zero && hops++ < 80)
        {
            if (IsEligibleOccluderWindow(cur, out _, out var r))
            {
                if (petPhysX >= r.Left && petPhysX <= r.Right
                    && r.Top <= ledgeTopY + seamTol && r.Bottom > ledgeTopY + seamTol)
                {
                    return true;
                }
            }
            cur = NativeMethods.GetWindow(cur, NativeMethods.GW_HWNDPREV);
        }
        return false;
    }

    private static List<(int L, int R)> SubtractOccluders(
        int startL, int startR, int ledgeY, List<Rectangle> occluders, double dpiScale)
    {
        var spans = new List<(int L, int R)> { (startL, startR) };
        // Upper window must genuinely overlap across/below ledgeY; tiled Snap Layout windows ending at ledgeY do NOT occlude it!
        var seamTol = Math.Max(4, (int)Math.Round(6 * dpiScale));

        foreach (var occ in occluders)
        {
            if (occ.Bottom <= ledgeY + seamTol || occ.Top > ledgeY + seamTol)
                continue;

            var next = new List<(int L, int R)>();
            foreach (var (l, r) in spans)
            {
                if (occ.Right <= l || occ.Left >= r)
                {
                    next.Add((l, r));
                }
                else
                {
                    if (occ.Left > l) next.Add((l, occ.Left));
                    if (occ.Right < r) next.Add((occ.Right, r));
                }
            }
            spans = next;
            if (spans.Count == 0) break;
        }
        return spans;
    }
}
