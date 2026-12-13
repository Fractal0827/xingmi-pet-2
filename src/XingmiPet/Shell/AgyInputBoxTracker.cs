using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Windows;
using System.Windows.Automation;

namespace XingmiPet.Shell;

/// <summary>
/// Antigravity 多输入框虚拟窗沿探测器（Windows 原生 UI Automation）：
/// - 完整支持 /btw 双栏同时暴露左右多个输入框，拖到哪边就锁在哪边，互不串跳；
/// - 优先仅扫 ControlType.Edit（~15-30ms），跳过聊天正文 Text 节点；
/// - 锚定在输入框上时以 40ms 周期轻读缓存元素 BoundingRectangle（~1ms COM，零树遍历），
///   配合宿主窗口 144Hz 平移补偿与平滑竖向缓动，打字换行跟手不瞬移、切对话不乱闪。
/// </summary>
public sealed class AgyInputBoxTracker : IDisposable
{
    public readonly record struct AgyPopoverHit(
        bool Active,
        IntPtr YieldBehindHwnd,
        Rectangle PopupRect,
        string SourceTag
    );

    public sealed class ComposerSlot
    {
        public AutomationElement EditElement { get; set; } = null!;
        public AutomationElement CardElement { get; set; } = null!;
        public Rectangle RawCardRect { get; set; }
    }

    private sealed class WindowCacheEntry
    {
        public IntPtr Hwnd;
        public Rectangle SampledWinRect;
        public List<ComposerSlot> Slots = new();
        public long LastFastPollMs;
        public long LastDeepScanMs;
        public int ConsecutiveMisses;
        public int LastLoggedSlotCount = -1;
    }

    private static readonly string[] ComposerHints =
    {
        "ask", "anything", "message", "chat", "prompt", "input", "composer",
        "输入", "提问", "消息", "发送", "对话", "指令", "cascade", "agent", "btw"
    };

    private static readonly string[] ExcludeHints =
    {
        "search", "filter", "find", "command palette", "搜索", "筛选", "查找",
        "产出文件列表", "交互提问卡片", "文件浏览器", "win-explorer",
        "目录路径", "文件夹名称", "回答输入", "filter-input", "path-input", "search-input", "action-dialog-input"
    };

    private static readonly string[] EmbeddedDocExcludeHints =
    {
        "产出文件列表", "交互提问卡片", "文件浏览器", "win-explorer", "mcp app", "inline.html", "question.html"
    };

    private static readonly string[] EmbeddedUrlExcludeHints =
    {
        "ui://", "win-explorer", "about:srcdoc", "data:text/html"
    };

    private readonly Action<string> _log;
    private readonly ConcurrentDictionary<uint, bool> _pidIsAgy = new();
    private readonly ConcurrentDictionary<long, WindowCacheEntry> _cache = new();
    private readonly object _scanGate = new();
    private readonly object _popoverGate = new();
    private volatile bool _scanBusy;
    private volatile bool _popoverBusy;
    private volatile bool _disposed;

    private IntPtr _popoverAgyHwnd;
    private AgyPopoverHit _lastPopoverHit;
    private long _lastPopoverCheckMs;
    private long _lastPopoverDeepScanMs;
    private long _lastPopoverSeenMs;
    private long _popoverCloseCooldownUntilMs;
    private bool _wasFocusPopoverActive;
    private volatile bool _popoverRecheckQueued;
    private long _inputBoostUntilMs;
    private long _lastPruneMs;
    public event Action<IntPtr, AgyPopoverHit>? PopoverStateChanged;

    public AgyInputBoxTracker(Action<string> log)
    {
        _log = log;
    }

    public bool IsAntigravityWindow(IntPtr hwnd, string? knownClassName = null)
    {
        if (hwnd == IntPtr.Zero) return false;
        var cls = knownClassName ?? NativeMethods.GetWindowClassName(hwnd);
        if (!cls.Equals("Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase))
            return false;

        NativeMethods.GetWindowThreadProcessId(hwnd, out var pid);
        if (pid == 0) return false;

        return _pidIsAgy.GetOrAdd(pid, static p =>
        {
            try
            {
                using var proc = Process.GetProcessById((int)p);
                return proc.ProcessName.Equals("Antigravity", StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        });
    }

    /// <summary>
    /// 144Hz 零阻塞快读：返回当前 Antigravity 窗口内所有已识别的输入框矩形（左右分屏 /btw 会返回 2 个）。
    /// </summary>
    public List<Rectangle> GetInputRectsFast(
        IntPtr agyHwnd,
        Rectangle curWinRect,
        double dpiScale,
        int maxCacheAgeMs = 15_000)
    {
        var result = new List<Rectangle>();
        if (_disposed || agyHwnd == IntPtr.Zero) return result;
        if (!_cache.TryGetValue(agyHwnd.ToInt64(), out var entry)) return result;

        lock (entry)
        {
            if (entry.Slots.Count == 0) return result;
            var age = Environment.TickCount64 - entry.LastFastPollMs;
            if (age > maxCacheAgeMs) return result;

            var dx = curWinRect.Left - entry.SampledWinRect.Left;
            var dy = curWinRect.Top - entry.SampledWinRect.Top;
            var dw = curWinRect.Width - entry.SampledWinRect.Width;
            var dh = curWinRect.Height - entry.SampledWinRect.Height;
            var pureMove = Math.Abs(dw) <= 4 && Math.Abs(dh) <= 4;
            var padX = (int)Math.Round(10 * dpiScale);
            var minW = (int)Math.Round(140 * dpiScale);
            var minH = (int)Math.Round(14 * dpiScale);

            foreach (var slot in entry.Slots)
            {
                var r = slot.RawCardRect;
                int left, top, right, bottom;
                if (pureMove)
                {
                    left = Math.Max(curWinRect.Left + padX, r.Left + dx);
                    top = Math.Max(curWinRect.Top + (int)Math.Round(40 * dpiScale), r.Top + dy + dh);
                    right = Math.Min(curWinRect.Right - padX, r.Right + dx);
                    bottom = Math.Min(curWinRect.Bottom - 2, r.Bottom + dy + dh);
                }
                else
                {
                    // Window was maximized / restored / resized: NEVER extrapolate bogus dx/dw/dh across reflow!
                    // Intersect the raw cached screen rect with the new window bounds until fresh UIA arrives (~25ms).
                    left = Math.Max(curWinRect.Left + padX, r.Left);
                    top = Math.Max(curWinRect.Top + (int)Math.Round(40 * dpiScale), r.Top);
                    right = Math.Min(curWinRect.Right - padX, r.Right);
                    bottom = Math.Min(curWinRect.Bottom - 2, r.Bottom);
                }

                var w = right - left;
                var h = bottom - top;
                if (w >= minW && h >= minH)
                {
                    result.Add(new Rectangle(left, top, w, h));
                }
            }
        }
        return result;
    }

    /// <summary>
    /// 匹配与当前猫猫水平坐标最贴合的那个输入框（优先包含 petPhysX 的那个，防止双栏 /btw 之间串跳）。
    /// </summary>
    public bool TryPickBestInputRectForX(
        IntPtr agyHwnd,
        Rectangle curWinRect,
        int petPhysX,
        double dpiScale,
        out Rectangle bestRect,
        int maxHorizontalSnapPx = -1)
    {
        bestRect = Rectangle.Empty;
        var rects = GetInputRectsFast(agyHwnd, curWinRect, dpiScale);
        if (rects.Count == 0) return false;

        // 1. Prefer a composer rect that horizontally contains petPhysX (zero jump!).
        //    If multiple rects somehow share the column, always pick the bottom-most true composer.
        var foundContaining = false;
        var pad = (int)Math.Round(12 * dpiScale);
        foreach (var rc in rects)
        {
            if (petPhysX >= rc.Left - pad && petPhysX <= rc.Right + pad)
            {
                if (!foundContaining || rc.Bottom > bestRect.Bottom || (rc.Bottom == bestRect.Bottom && rc.Top > bestRect.Top))
                {
                    bestRect = rc;
                    foundContaining = true;
                }
            }
        }
        if (foundContaining) return true;

        // 2. Otherwise choose the nearest composer within snap distance
        var bestDist = int.MaxValue;
        foreach (var rc in rects)
        {
            var dist = petPhysX < rc.Left ? (rc.Left - petPhysX) : (petPhysX - rc.Right);
            if (dist < bestDist)
            {
                bestDist = dist;
                bestRect = rc;
            }
        }

        if (maxHorizontalSnapPx > 0 && bestDist > maxHorizontalSnapPx)
        {
            bestRect = Rectangle.Empty;
            return false;
        }
        return !bestRect.IsEmpty;
    }

    public void BoostInputPolling(int durationMs = 2200)
    {
        var until = Environment.TickCount64 + durationMs;
        if (until > _inputBoostUntilMs) _inputBoostUntilMs = until;
    }

    private void PruneStaleCachesIfNeeded(long nowMs)
    {
        if (nowMs - _lastPruneMs < 30_000) return;
        _lastPruneMs = nowMs;
        if (_pidIsAgy.Count > 256) _pidIsAgy.Clear();
        if (_cache.Count > 2)
        {
            foreach (var kv in _cache)
            {
                if (!NativeMethods.IsWindow(kv.Value.Hwnd))
                {
                    _cache.TryRemove(kv.Key, out _);
                }
            }
        }
    }

    /// <summary>
    /// 后台自适应节流刷新（兼顾长测低 CPU 与换行跟手）：
    /// - activeAnchored=true 且 Antigravity 不在前台时降至 450ms；
    /// - Antigravity 在前台时常态 115ms，检测到高度/焦点变化时自动提速至 45ms 维持 2.2s；
    /// - activeAnchored=false（拖拽预热）时以 220ms 刷新全部输入框。
    /// </summary>
    public void RequestBackgroundRefresh(IntPtr agyHwnd, double dpiScale, bool activeAnchored = false, bool agyIsForeground = true)
    {
        if (_disposed || agyHwnd == IntPtr.Zero || _scanBusy) return;

        var now = Environment.TickCount64;
        PruneStaleCachesIfNeeded(now);
        var entry = _cache.GetOrAdd(agyHwnd.ToInt64(), _ => new WindowCacheEntry { Hwnd = agyHwnd });
        var curRectValid = NativeMethods.TryGetVisibleWindowRect(agyHwnd, out var curWr);
        bool needFast;
        bool needDeep;
        lock (entry)
        {
            var sizeChanged = curRectValid
                           && entry.Slots.Count > 0
                           && (Math.Abs(curWr.Width - entry.SampledWinRect.Width) > 4
                            || Math.Abs(curWr.Height - entry.SampledWinRect.Height) > 4);
            if (sizeChanged) BoostInputPolling(2200);

            var boosted = sizeChanged || now < _inputBoostUntilMs;
            var fastPeriod = sizeChanged
                ? 16
                : (!activeAnchored
                    ? 220
                    : (!agyIsForeground ? 450 : (boosted ? 45 : 115)));
            var deepPeriod = activeAnchored ? 1600 : 700;
            needFast = entry.Slots.Count > 0 && (now - entry.LastFastPollMs) >= fastPeriod;
            needDeep = (entry.Slots.Count == 0 && (now - entry.LastDeepScanMs) >= 900)
                    || (!activeAnchored && (now - entry.LastDeepScanMs) >= deepPeriod);
            if (!needFast && !needDeep) return;
        }

        lock (_scanGate)
        {
            if (_scanBusy || _disposed) return;
            _scanBusy = true;
        }

        _ = Task.Run(() =>
        {
            try
            {
                RefreshEntryInternal(agyHwnd, entry, dpiScale, preferFastOnly: activeAnchored && needFast && !needDeep, forceDeepScan: false);
            }
            catch { }
            finally
            {
                _scanBusy = false;
            }
        });
    }

    public Task<List<Rectangle>> ProbeNowAsync(IntPtr agyHwnd, double dpiScale)
    {
        if (_disposed || agyHwnd == IntPtr.Zero)
            return Task.FromResult(new List<Rectangle>());

        return Task.Run(() =>
        {
            var entry = _cache.GetOrAdd(agyHwnd.ToInt64(), _ => new WindowCacheEntry { Hwnd = agyHwnd });
            RefreshEntryInternal(agyHwnd, entry, dpiScale, preferFastOnly: false, forceDeepScan: true);
            if (NativeMethods.TryGetVisibleWindowRect(agyHwnd, out var wr))
            {
                return GetInputRectsFast(agyHwnd, wr, dpiScale);
            }
            return new List<Rectangle>();
        });
    }

    public void ClearCacheFor(IntPtr agyHwnd)
    {
        if (agyHwnd != IntPtr.Zero)
            _cache.TryRemove(agyHwnd.ToInt64(), out _);
    }

    public bool IsAntigravityProcessWindow(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        NativeMethods.GetWindowThreadProcessId(hwnd, out var pid);
        if (pid == 0) return false;
        return _pidIsAgy.GetOrAdd(pid, static p =>
        {
            try
            {
                using var proc = Process.GetProcessById((int)p);
                return proc.ProcessName.Equals("Antigravity", StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        });
    }

    /// <summary>
    /// 零延迟检测 Antigravity 是否弹出独立 OS 浮窗（如右键菜单/独立权限弹窗），重叠猫身时返回目标弹窗 HWND。
    /// </summary>
    public AgyPopoverHit CheckOsPopupOverlapping(IntPtr agyMainHwnd, Rectangle petBodyRect, double dpiScale)
    {
        if (_disposed || agyMainHwnd == IntPtr.Zero) return default;
        NativeMethods.GetWindowThreadProcessId(agyMainHwnd, out var mainPid);
        if (mainPid == 0) return default;

        var cur = NativeMethods.GetWindow(agyMainHwnd, NativeMethods.GW_HWNDPREV);
        var hops = 0;
        var minW = (int)Math.Round(90 * dpiScale);
        var minH = (int)Math.Round(45 * dpiScale);

        while (cur != IntPtr.Zero && hops++ < 40)
        {
            if (NativeMethods.IsWindowVisible(cur) && !NativeMethods.IsIconic(cur))
            {
                NativeMethods.GetWindowThreadProcessId(cur, out var pid);
                if (pid == mainPid && NativeMethods.TryGetVisibleWindowRect(cur, out var pr))
                {
                    if (pr.Width >= minW && pr.Height >= minH && pr.IntersectsWith(petBodyRect))
                    {
                        return new AgyPopoverHit(true, cur, pr, "os_popup");
                    }
                }
            }
            cur = NativeMethods.GetWindow(cur, NativeMethods.GW_HWNDPREV);
        }
        return default;
    }

    /// <summary>
    /// 快读最近一次后台 UIA 探测到的 Antigravity 内部模型/权限浮层矩形（零阻塞，用于像素级局部遮罩）。
    /// </summary>
    public AgyPopoverHit GetCachedPopoverHit(IntPtr agyMainHwnd)
    {
        lock (_popoverGate)
        {
            if (_popoverAgyHwnd != agyMainHwnd || !_lastPopoverHit.Active)
                return default;
            if (Environment.TickCount64 - _lastPopoverSeenMs > 700)
                return default;
            return _lastPopoverHit;
        }
    }

    public void ClearPopoverState()
    {
        lock (_popoverGate)
        {
            _popoverAgyHwnd = IntPtr.Zero;
            _lastPopoverHit = default;
            _lastPopoverSeenMs = 0;
            _wasFocusPopoverActive = false;
            _popoverCloseCooldownUntilMs = 0;
        }
    }

    /// <summary>
    /// 事件驱动立即探测（由 Win32 EVENT_OBJECT_FOCUS 在 <1ms 内触发，平时零轮询、0% CPU）：
    /// 仅跑 ~1ms 的 FocusedElement 检查，结果立刻通过 PopoverStateChanged 推送给主窗！
    /// 若探测期间又来了新焦点事件，自动合并排队再跑一次，确保不错过收尾状态。
    /// </summary>
    public void TriggerEventDrivenPopoverCheck(IntPtr agyMainHwnd, double dpiScale, bool allowTreeFallback = false)
    {
        if (_disposed || agyMainHwnd == IntPtr.Zero) return;
        if (_popoverBusy)
        {
            _popoverRecheckQueued = true;
            return;
        }
        RunPopoverCheckAsync(agyMainHwnd, dpiScale, allowTreeFallback);
    }

    /// <summary>
    /// 仅当遮罩处于开启状态时低频兜底校验（250ms 一次），防止极少数无焦点事件关闭场景残留遮罩；
    /// 无弹窗时完全不调用（0% 闲置占用）。
    /// </summary>
    public void RequestActivePopoverWatchdog(IntPtr agyMainHwnd, double dpiScale)
    {
        if (_disposed || agyMainHwnd == IntPtr.Zero || _popoverBusy) return;
        var now = Environment.TickCount64;
        bool allowTreeScan;
        lock (_popoverGate)
        {
            if (!_lastPopoverHit.Active) return;
            if (now - _lastPopoverCheckMs < 220) return;
            _lastPopoverCheckMs = now;
            allowTreeScan = now >= _popoverCloseCooldownUntilMs && (now - _lastPopoverDeepScanMs) >= 350;
            if (allowTreeScan) _lastPopoverDeepScanMs = now;
        }
        RunPopoverCheckAsync(agyMainHwnd, dpiScale, allowTreeScan);
    }

    private void RunPopoverCheckAsync(IntPtr agyMainHwnd, double dpiScale, bool allowTreeScan)
    {
        lock (_popoverGate)
        {
            if (_popoverBusy || _disposed) return;
            _popoverBusy = true;
            _lastPopoverCheckMs = Environment.TickCount64;
            if (allowTreeScan) _lastPopoverDeepScanMs = _lastPopoverCheckMs;
        }

        _ = Task.Run(() =>
        {
            try
            {
                var hit = DetectInDomPopover(agyMainHwnd, dpiScale, allowTreeScan);
                var ts = Environment.TickCount64;
                AgyPopoverHit published;
                bool changed;
                lock (_popoverGate)
                {
                    var prev = _lastPopoverHit;
                    _popoverAgyHwnd = agyMainHwnd;
                    if (hit.Active)
                    {
                        _lastPopoverHit = hit;
                        _lastPopoverSeenMs = ts;
                        if (hit.SourceTag.StartsWith("uia_focus:", StringComparison.Ordinal))
                        {
                            _wasFocusPopoverActive = true;
                        }
                    }
                    else
                    {
                        if (_wasFocusPopoverActive)
                        {
                            _wasFocusPopoverActive = false;
                            _popoverCloseCooldownUntilMs = ts + 260;
                        }
                        if (allowTreeScan || !_lastPopoverHit.Active || _lastPopoverHit.SourceTag.StartsWith("uia_focus:", StringComparison.Ordinal))
                        {
                            _lastPopoverHit = default;
                        }
                    }
                    published = _lastPopoverHit;
                    changed = prev.Active != published.Active || prev.PopupRect != published.PopupRect;
                }

                if (changed && !_disposed)
                {
                    PopoverStateChanged?.Invoke(agyMainHwnd, published);
                }
            }
            catch { }
            finally
            {
                var needAgain = _popoverRecheckQueued;
                _popoverRecheckQueued = false;
                _popoverBusy = false;
                if (needAgain && !_disposed)
                {
                    RunPopoverCheckAsync(agyMainHwnd, dpiScale, allowTreeScan: false);
                }
            }
        });
    }

    private AgyPopoverHit DetectInDomPopover(IntPtr agyMainHwnd, double dpiScale, bool allowTreeScan)
    {
        if (_disposed || !NativeMethods.IsWindowVisible(agyMainHwnd) || NativeMethods.IsIconic(agyMainHwnd))
            return default;
        if (!NativeMethods.TryGetVisibleWindowRect(agyMainHwnd, out var winRect))
            return default;

        // Snapshot cached composer rects so we never confuse the composer box itself with a floating menu
        var composerRects = GetInputRectsFast(agyMainHwnd, winRect, dpiScale, maxCacheAgeMs: 30_000);

        // 1. Fast path (~1-2ms): inspect FocusedElement when user clicked Model Picker / Permission Menu!
        try
        {
            var focused = AutomationElement.FocusedElement;
            if (focused != null)
            {
                var fr = ToDrawingRect(focused.Current.BoundingRectangle);
                if (!fr.IsEmpty && winRect.IntersectsWith(fr))
                {
                    var fct = focused.Current.ControlType;
                    var isMenuLikeFocus = fct == ControlType.Menu
                                       || fct == ControlType.MenuItem
                                       || fct == ControlType.ListItem
                                       || fct == ControlType.RadioButton
                                       || fct == ControlType.CheckBox
                                       || fct == ControlType.List
                                       || fct == ControlType.Button;

                    if (isMenuLikeFocus)
                    {
                        var walker = TreeWalker.ControlViewWalker;
                        var cur = focused;
                        for (var depth = 0; depth < 6 && cur != null; depth++)
                        {
                            try
                            {
                                var ct = cur.Current.ControlType;
                                var r = ToDrawingRect(cur.Current.BoundingRectangle);
                                if (IsValidPopoverRect(ct, r, winRect, composerRects, dpiScale, strictListRule: ct == ControlType.Group || ct == ControlType.Pane || ct == ControlType.Custom))
                                {
                                    var tag = $"uia_focus:{ct.ProgrammaticName.Replace("ControlType.", "")}";
                                    return new AgyPopoverHit(true, agyMainHwnd, r, tag);
                                }
                            }
                            catch { }
                            try { cur = walker.GetParent(cur); } catch { break; }
                        }
                    }
                }
            }
        }
        catch { }

        if (!allowTreeScan) return default;

        // 2. Targeted tree scan (~10-18ms backup): ControlType.Menu | ControlType.Window (sub-dialog) | floating ControlType.List
        try
        {
            var root = AutomationElement.FromHandle(agyMainHwnd);
            if (root == null) return default;

            var cond = new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Menu),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List));

            var matches = root.FindAll(TreeScope.Descendants, cond);
            if (matches == null || matches.Count == 0) return default;

            for (var i = 0; i < matches.Count; i++)
            {
                AutomationElement el;
                try { el = matches[i]; } catch { continue; }
                try
                {
                    var ct = el.Current.ControlType;
                    var r = ToDrawingRect(el.Current.BoundingRectangle);
                    if (r.IsEmpty) continue;
                    // Skip the top-level Antigravity window itself
                    if (ct == ControlType.Window && Math.Abs(r.Width - winRect.Width) < 20 && Math.Abs(r.Height - winRect.Height) < 20)
                        continue;

                    if (!IsValidPopoverRect(ct, r, winRect, composerRects, dpiScale, strictListRule: ct == ControlType.List))
                        continue;

                    var tag = $"uia_{ct.ProgrammaticName.Replace("ControlType.", "").ToLowerInvariant()}";
                    return new AgyPopoverHit(true, agyMainHwnd, r, tag);
                }
                catch { }
            }
        }
        catch { }

        return default;
    }

    private static bool IsValidPopoverRect(
        ControlType ct,
        Rectangle r,
        Rectangle winRect,
        List<Rectangle> composerRects,
        double dpiScale,
        bool strictListRule)
    {
        if (r.IsEmpty) return false;
        var minW = (int)Math.Round((ct == ControlType.Menu ? 110 : 140) * dpiScale);
        var minH = (int)Math.Round((ct == ControlType.Menu ? 50 : 72) * dpiScale);
        var maxW = Math.Min((int)Math.Round((ct == ControlType.Window ? 980 : 720) * dpiScale), (int)(winRect.Width * (ct == ControlType.Window ? 0.85 : 0.62)));
        var maxH = Math.Min((int)Math.Round(900 * dpiScale), (int)(winRect.Height * 0.86));

        if (r.Width < minW || r.Width > maxW) return false;
        if (r.Height < minH || r.Height > maxH) return false;
        if (r.Bottom < winRect.Top + (int)Math.Round(90 * dpiScale)) return false;

        // Exclude permanent left conversation sidebar list
        if (r.Left < winRect.Left + (int)Math.Round(60 * dpiScale) && r.Height > winRect.Height * 0.48)
            return false;

        if (strictListRule)
        {
            // Floating model/permission dropdowns live away from the permanent left sidebar column
            if (r.Left < winRect.Left + (int)Math.Round(240 * dpiScale) && r.Width < (int)Math.Round(340 * dpiScale))
                return false;
            // For Group/Pane/Custom from FocusedElement, require genuine Menu/List/Window OR narrow dropdown card ratio
            if (ct != ControlType.Menu && ct != ControlType.List && ct != ControlType.Window)
            {
                if (r.Width > (int)Math.Round(520 * dpiScale) || r.Height < (int)Math.Round(90 * dpiScale))
                    return false;
            }
        }

        // Do not confuse the composer box itself with a floating dropdown!
        foreach (var cr in composerRects)
        {
            var inter = Rectangle.Intersect(r, cr);
            if (!inter.IsEmpty && inter.Height >= r.Height * 0.65 && Math.Abs(r.Top - cr.Top) < (int)Math.Round(24 * dpiScale))
                return false;
        }

        return true;
    }

    private void RefreshEntryInternal(
        IntPtr agyHwnd,
        WindowCacheEntry entry,
        double dpiScale,
        bool preferFastOnly,
        bool forceDeepScan)
    {
        if (_disposed || !NativeMethods.IsWindow(agyHwnd) || !NativeMethods.IsWindowVisible(agyHwnd) || NativeMethods.IsIconic(agyHwnd))
        {
            lock (entry) { entry.Slots.Clear(); }
            return;
        }

        if (!NativeMethods.TryGetVisibleWindowRect(agyHwnd, out var winRect))
            return;

        List<ComposerSlot> snapshot;
        long lastDeep;
        lock (entry)
        {
            snapshot = new List<ComposerSlot>(entry.Slots);
            lastDeep = entry.LastDeepScanMs;
        }

        // Fast path (~1-2ms): directly poll cached elements' BoundingRectangle for responsive multi-line height tracking!
        var anyFailed = false;
        var majorHorizLayoutShift = false;
        if (!forceDeepScan && snapshot.Count > 0)
        {
            var updated = new List<ComposerSlot>(snapshot.Count);
            foreach (var slot in snapshot)
            {
                var prevRect = slot.RawCardRect;
                if (TryReadLiveSlotRect(slot.EditElement, slot.CardElement, winRect, dpiScale, out var liveRect))
                {
                    if (Math.Abs(liveRect.Left - prevRect.Left) > 36 * dpiScale
                        || Math.Abs(liveRect.Width - prevRect.Width) > 48 * dpiScale
                        || Math.Abs(liveRect.Top - prevRect.Top) > 48 * dpiScale)
                    {
                        majorHorizLayoutShift = true;
                        BoostInputPolling();
                    }
                    else if (Math.Abs(liveRect.Top - prevRect.Top) >= 4 || Math.Abs(liveRect.Height - prevRect.Height) >= 4)
                    {
                        // Multi-line typing detected -> boost polling to 45ms for 2.2s so consecutive wraps stay ultra-snappy!
                        BoostInputPolling();
                    }
                    slot.RawCardRect = liveRect;
                    updated.Add(slot);
                }
                else
                {
                    anyFailed = true;
                }
            }

            if (anyFailed || updated.Count > 0)
            {
                // Always publish live fast-polled coordinates immediately (never discard them on maximize/restore reflow!)
                lock (entry)
                {
                    entry.SampledWinRect = winRect;
                    entry.Slots = updated;
                    entry.LastFastPollMs = Environment.TickCount64;
                    if (!anyFailed && updated.Count > 0) entry.ConsecutiveMisses = 0;
                }
            }
            if (!anyFailed && updated.Count > 0 && preferFastOnly && !majorHorizLayoutShift)
            {
                return;
            }
        }

        var now = Environment.TickCount64;
        var minDeepInterval = (anyFailed || majorHorizLayoutShift) ? 120 : 550;
        if (!forceDeepScan && (now - lastDeep) < minDeepInterval)
            return;

        lock (entry) { entry.LastDeepScanMs = now; }

        var sw = Stopwatch.StartNew();
        var scanned = DeepScanAllComposers(agyHwnd, winRect, dpiScale);

        // Lazy Chromium AXTree warm-up retry on first cold scan
        if (scanned.Count == 0 && entry.LastLoggedSlotCount <= 0)
        {
            Thread.Sleep(200);
            if (!_disposed && NativeMethods.TryGetVisibleWindowRect(agyHwnd, out var winRect2))
            {
                winRect = winRect2;
                scanned = DeepScanAllComposers(agyHwnd, winRect, dpiScale);
            }
        }
        sw.Stop();

        lock (entry)
        {
            if (scanned.Count > 0)
            {
                var countChanged = scanned.Count != entry.LastLoggedSlotCount;
                entry.SampledWinRect = winRect;
                entry.Slots = scanned;
                entry.LastFastPollMs = Environment.TickCount64;
                entry.ConsecutiveMisses = 0;
                entry.LastLoggedSlotCount = scanned.Count;

                if (countChanged || forceDeepScan)
                {
                    var desc = string.Join(" + ", scanned.Select(s =>
                        $"({s.RawCardRect.Left},{s.RawCardRect.Top},{s.RawCardRect.Width}x{s.RawCardRect.Height})"));
                    _log($"[AGY-UIA] Locked {scanned.Count} composer(s): {desc} in {sw.ElapsedMilliseconds}ms");
                }
            }
            else
            {
                entry.ConsecutiveMisses++;
                if (entry.ConsecutiveMisses >= 2 || forceDeepScan)
                {
                    entry.Slots.Clear();
                    entry.LastLoggedSlotCount = 0;
                }
                if (forceDeepScan)
                {
                    _log($"[AGY-UIA] No composer found in {sw.ElapsedMilliseconds}ms");
                }
            }
        }
    }

    private static bool TryReadLiveSlotRect(
        AutomationElement editEl,
        AutomationElement? cardEl,
        Rectangle winRect,
        double dpiScale,
        out Rectangle rect)
    {
        rect = Rectangle.Empty;
        try
        {
            var er = ToDrawingRect(editEl.Current.BoundingRectangle);
            if (!IsValidComposerRect(er, winRect, dpiScale)) return false;

            if (cardEl != null && !ReferenceEquals(cardEl, editEl))
            {
                var cr = ToDrawingRect(cardEl.Current.BoundingRectangle);
                if (IsValidWrapperRect(cr, er, winRect, dpiScale))
                {
                    rect = cr;
                    return true;
                }
            }

            var lift = (int)Math.Round(10 * dpiScale);
            rect = new Rectangle(er.Left, Math.Max(winRect.Top + 40, er.Top - lift), er.Width, er.Height + lift);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static List<ComposerSlot> DeepScanAllComposers(
        IntPtr agyHwnd,
        Rectangle winRect,
        double dpiScale)
    {
        var results = new List<ComposerSlot>();
        try
        {
            var root = AutomationElement.FromHandle(agyHwnd);
            if (root == null) return results;

            // Pass 1: ControlType.Edit ONLY (~15-25ms) — Antigravity's real chat composer is Edit;
            // scanning Edit first prevents embedded MCP App iframe Documents (e.g. win-explorer file cards)
            // from competing with or replacing the real bottom composer.
            var editCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit);
            var editMatches = root.FindAll(TreeScope.Descendants, editCond);
            CollectValidSlots(editMatches, winRect, dpiScale, results);

            // Pass 2 (fallback only if no Edit matched): non-RootWebArea focusable Document or ValuePattern control
            if (results.Count == 0)
            {
                var fallbackCond = new OrCondition(
                    new AndCondition(
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document),
                        new PropertyCondition(AutomationElement.IsKeyboardFocusableProperty, true)),
                    new AndCondition(
                        new PropertyCondition(AutomationElement.IsKeyboardFocusableProperty, true),
                        new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true)));
                var fbMatches = root.FindAll(TreeScope.Descendants, fallbackCond);
                CollectValidSlots(fbMatches, winRect, dpiScale, results);
            }

            // Sort left-to-right for deterministic ordering (main chat left, /btw pane right)
            results.Sort((a, b) => a.RawCardRect.Left.CompareTo(b.RawCardRect.Left));
        }
        catch { }
        return results;
    }

    private static void CollectValidSlots(
        AutomationElementCollection? matches,
        Rectangle winRect,
        double dpiScale,
        List<ComposerSlot> results)
    {
        if (matches == null || matches.Count == 0) return;

        var candidates = new List<(AutomationElement Edit, Rectangle EditRect, double Score)>();
        for (var i = 0; i < matches.Count; i++)
        {
            AutomationElement el;
            try { el = matches[i]; } catch { continue; }

            try
            {
                if (!el.Current.IsEnabled) continue;
                var ct = el.Current.ControlType;
                if (ct == ControlType.Button || ct == ControlType.Hyperlink || ct == ControlType.MenuItem
                    || ct == ControlType.ScrollBar || ct == ControlType.TabItem || ct == ControlType.ListItem)
                    continue;

                var r = ToDrawingRect(el.Current.BoundingRectangle);
                if (!IsValidComposerRect(r, winRect, dpiScale)) continue;

                // Exclude narrow left-sidebar search/filter boxes and known plugin card inputs
                var meta = $"{el.Current.Name} {el.Current.HelpText} {el.Current.AutomationId} {el.Current.ClassName}".ToLowerInvariant();
                if (ExcludeHints.Any(ex => meta.Contains(ex))) continue;
                if (r.Left < winRect.Left + winRect.Width * 0.16 && r.Width < winRect.Width * 0.24) continue;

                // Exclude embedded MCP App / iframe cards (e.g. win-explorer file cards, ask cards, explorer pane)
                if (IsEmbeddedAppOrCardElement(el, ct, winRect, dpiScale)) continue;

                var bottomRatio = (double)(r.Bottom - winRect.Top) / Math.Max(1, winRect.Height);
                var widthRatio = (double)r.Width / Math.Max(1, winRect.Width);
                var distFromBottom = Math.Max(0, winRect.Bottom - r.Bottom);
                var isBottomDocked = distFromBottom <= Math.Max(220 * dpiScale, winRect.Height * 0.24);
                var score = bottomRatio * 120.0 + Math.Min(widthRatio, 0.72) * 45.0;
                if (ct == ControlType.Edit) score += 30.0;
                if (isBottomDocked) score += 45.0;
                if (ComposerHints.Any(h => meta.Contains(h))) score += 25.0;

                candidates.Add((el, r, score));
            }
            catch { }
        }

        // Highest-scored first, deduplicating both nested/overlapping boxes AND same-column vertical stacks
        candidates.Sort((a, b) => b.Score.CompareTo(a.Score));
        foreach (var (editEl, editRect, _) in candidates)
        {
            var (cardEl, cardRect) = ExpandToComposerCard(editEl, editRect, winRect, dpiScale);
            var overlapsExisting = results.Any(existing =>
            {
                var er = existing.RawCardRect;
                var inter = Rectangle.Intersect(er, cardRect);
                if (!inter.IsEmpty)
                {
                    var minArea = Math.Max(1, Math.Min(er.Width * er.Height, cardRect.Width * cardRect.Height));
                    if ((inter.Width * inter.Height) > minArea * 0.35) return true;
                }

                // Antigravity never stacks multiple chat composers vertically in the same column
                // (/btw split panes sit side-by-side horizontally). Keep only the bottom-most / highest-scored
                // composer in each horizontal column so cards above it in the chat stream never intercept drops.
                var horizOverlap = Math.Min(er.Right, cardRect.Right) - Math.Max(er.Left, cardRect.Left);
                var minWidth = Math.Max(1, Math.Min(er.Width, cardRect.Width));
                return horizOverlap > minWidth * 0.45;
            });

            if (!overlapsExisting)
            {
                results.Add(new ComposerSlot
                {
                    EditElement = editEl,
                    CardElement = cardEl,
                    RawCardRect = cardRect
                });
                if (results.Count >= 4) break;
            }
        }
    }

    private static bool IsEmbeddedAppOrCardElement(
        AutomationElement el,
        ControlType ct,
        Rectangle winRect,
        double dpiScale)
    {
        // 1. Never treat a Chromium page/iframe root (RootWebArea) as a chat composer!
        //    Every embedded MCP App iframe (win-explorer inline/question/app cards, Generative UI, etc.)
        //    exposes ControlType.Document with AutomationId="RootWebArea" and IsKeyboardFocusable=true.
        if (ct == ControlType.Document)
        {
            try
            {
                var autoId = el.Current.AutomationId ?? string.Empty;
                if (autoId.Equals("RootWebArea", StringComparison.OrdinalIgnoreCase))
                    return true;
                if (IsExcludedEmbeddedDocument(el, winRect, dpiScale))
                    return true;
            }
            catch
            {
                return true;
            }
        }

        // 2. Walk up to the nearest enclosing ControlType.Document ancestor to reject
        //    any <input>/<textarea> living inside an embedded MCP App / win-explorer iframe.
        try
        {
            var walker = TreeWalker.ControlViewWalker;
            var cur = el;
            for (var depth = 0; depth < 24; depth++)
            {
                AutomationElement? parent;
                try { parent = walker.GetParent(cur); } catch { break; }
                if (parent == null) break;
                cur = parent;

                ControlType pct;
                try { pct = cur.Current.ControlType; } catch { continue; }
                if (pct == ControlType.Window) break;
                if (pct == ControlType.Document)
                {
                    if (ct == ControlType.Document) return true;
                    return IsExcludedEmbeddedDocument(cur, winRect, dpiScale);
                }
            }
        }
        catch { }

        return false;
    }

    private static bool IsExcludedEmbeddedDocument(
        AutomationElement docEl,
        Rectangle winRect,
        double dpiScale)
    {
        try
        {
            var docMeta = $"{docEl.Current.Name} {docEl.Current.HelpText} {docEl.Current.ClassName}".ToLowerInvariant();
            if (EmbeddedDocExcludeHints.Any(h => docMeta.Contains(h)))
                return true;

            if (docEl.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj) && vpObj is ValuePattern vp)
            {
                var url = (vp.Current.Value ?? string.Empty).ToLowerInvariant();
                if (url.Length > 0 && EmbeddedUrlExcludeHints.Any(h => url.Contains(h)))
                    return true;
            }

            // Inline chat card iframes sit embedded inside the scrollable message stream above
            // the bottom-docked composer: their document rect is bounded in height AND stops
            // clearly above the window bottom, unlike Antigravity's main window or IDE chat webview.
            var dr = ToDrawingRect(docEl.Current.BoundingRectangle);
            if (!dr.IsEmpty)
            {
                var bottomMargin = (int)Math.Round(55 * dpiScale);
                if (dr.Height < winRect.Height * 0.78 && dr.Bottom < winRect.Bottom - bottomMargin)
                    return true;
            }
        }
        catch { }

        return false;
    }

    private static (AutomationElement CardEl, Rectangle CardRect) ExpandToComposerCard(
        AutomationElement editEl,
        Rectangle editRect,
        Rectangle winRect,
        double dpiScale)
    {
        var bestEl = editEl;
        var lift = (int)Math.Round(10 * dpiScale);
        var bestRect = new Rectangle(
            editRect.Left,
            Math.Max(winRect.Top + 40, editRect.Top - lift),
            editRect.Width,
            editRect.Height + lift);

        try
        {
            var walker = TreeWalker.ControlViewWalker;
            var cur = editEl;
            for (var depth = 0; depth < 5; depth++)
            {
                var parent = walker.GetParent(cur);
                if (parent == null) break;
                cur = parent;

                var pr = ToDrawingRect(parent.Current.BoundingRectangle);
                if (IsValidWrapperRect(pr, editRect, winRect, dpiScale))
                {
                    bestEl = parent;
                    bestRect = pr;
                }
                else if (pr.Height > winRect.Height * 0.55 || pr.Width > winRect.Width * 0.94)
                {
                    break;
                }
            }
        }
        catch { }

        return (bestEl, bestRect);
    }

    private static bool IsValidComposerRect(Rectangle r, Rectangle winRect, double dpiScale)
    {
        if (r.Width < (int)Math.Round(170 * dpiScale)) return false;
        if (r.Width > winRect.Width * 0.96) return false;
        if (r.Height < (int)Math.Round(10 * dpiScale)) return false;
        if (r.Height > Math.Min(420 * dpiScale, winRect.Height * 0.46)) return false;

        // Chat composer sits in the lower half of the Antigravity window
        if (r.Top < winRect.Top + winRect.Height * 0.42) return false;
        if (r.Bottom > winRect.Bottom + 10) return false;
        if (r.Left < winRect.Left - 10 || r.Right > winRect.Right + 10) return false;
        return true;
    }

    private static bool IsValidWrapperRect(Rectangle pr, Rectangle editRect, Rectangle winRect, double dpiScale)
    {
        if (pr.IsEmpty || pr.Width <= 0 || pr.Height <= 0) return false;
        if (pr.Left > editRect.Left + 8 || pr.Right < editRect.Right - 8) return false;
        if (pr.Top > editRect.Top + 6 || pr.Bottom < editRect.Bottom - 6) return false;

        if (editRect.Left - pr.Left > (int)Math.Round(110 * dpiScale)) return false;
        if (pr.Right - editRect.Right > (int)Math.Round(180 * dpiScale)) return false;
        if (editRect.Top - pr.Top > (int)Math.Round(76 * dpiScale)) return false;
        if (pr.Bottom - editRect.Bottom > (int)Math.Round(120 * dpiScale)) return false;

        if (pr.Height > winRect.Height * 0.48) return false;
        if (pr.Width > winRect.Width * 0.94) return false;
        if (pr.Top < winRect.Top + (int)Math.Round(56 * dpiScale)) return false;
        return true;
    }

    private static Rectangle ToDrawingRect(Rect r)
    {
        if (r.IsEmpty || double.IsNaN(r.X) || double.IsNaN(r.Y) || double.IsInfinity(r.Width) || double.IsInfinity(r.Height))
            return Rectangle.Empty;
        if (r.Width <= 0 || r.Height <= 0) return Rectangle.Empty;
        return new Rectangle(
            (int)Math.Round(r.X),
            (int)Math.Round(r.Y),
            (int)Math.Round(r.Width),
            (int)Math.Round(r.Height));
    }

    public void Dispose()
    {
        _disposed = true;
        _cache.Clear();
    }
}
