using System.Text.Json;
using XingmiPet.Shell;

namespace XingmiPet.Telemetry;

public sealed record TelemetryUiSnapshot(
    string ConnectionStatus,       // "connected" | "waiting" | "offline"
    bool Working,
    long WorkStartEpochMs,
    bool AwaitingDecision,
    string ApprovalReason,
    string ActiveToolProp,
    string ActiveToolName,
    double? Quota5hPct,
    string? Quota5hResetTime,
    double? QuotaWeekPct,
    string? QuotaWeekResetTime,
    int RunningCount,
    string ActiveTitle,
    string ActiveModelLabel,
    double ContextUsedPct,
    double? LatestDecodeTps
);

public sealed record TelemetryEvent(
    string Kind,                   // "workStarted" | "workCompleted" | "workWarning" | "workError" | "approvalChanged" | "toolChanged" | "bubble"
    string Message,
    string? ToolProp = null,
    string? ToolName = null,
    long WorkStartEpochMs = 0,
    int ElapsedSeconds = 0,
    bool AwaitingDecision = false
);

/// <summary>
/// Phase 3 本地只读遥测引擎：
/// - 每 1 秒读取 Antigravity Sidecar 原子落盘的 pet_live.json 与 pet_history.json；
/// - 方案 A 多会话宏观并发聚合：只要任意主会话 RUNNING，即保持工作坐姿与连续计时；
/// - 2.8 秒防假完成锁：RUNNING -> IDLE 必须连续稳定 2.8 秒才判定真完成，彻底根治分步工作假完成与计时重置；
/// - 双轨报错（工作中轻晕坐着不动 vs 硬错误起立提示）+ Turbo 安全待审批边沿触发 + 严格事件冷却防刷屏。
/// </summary>
public sealed class TelemetryService : IDisposable
{
    private const long LiveStaleMs = 10_000;
    private const long CompletionDebounceMs = 2_800;
    private const long TimerWakeupDebounceMs = 7_500;
    private const long TimerRecentWindowMs = 16_000;
    private const long AgyExitGraceMs = 2_500;

    private readonly string _livePath;
    private readonly string _historyPath;
    private readonly string _heartbeatPath;
    private readonly string _exitStatePath;
    private readonly System.Threading.Timer _pollTimer;
    private readonly object _gate = new();

    private bool _disposed;
    private volatile bool _isExiting;
    private bool _everConnectedRpc;
    private long _agyGoneSinceMs;
    private bool _agyExitEmitted;
    private long _lastHeartbeatWriteMs;
    private DateTime _lastLiveWriteUtc;
    private DateTime _lastHistoryWriteUtc;

    private string _rawLiveJson = "null";
    private string _rawHistoryJson = "null";

    // Anti-false-completion state machine
    private bool _confirmedWorking;
    private long _workStartEpochMs;
    private long _idleSinceMs;
    private bool _awaitingDecision;
    private string _lastToolProp = "think";
    private string _lastToolName = "";
    private string _lastActiveTitle = "";
    private long _lastActiveTokens;
    private bool _lastHadHardError;

    // Cooldowns (Environment.TickCount64)
    private string _lastContextWarnCid = "";
    private long _lastContextWarnMs;
    private long _lastQuotaWarnMs;
    private long _lastStepErrorSeenTs;
    private long _lastStepErrorWarnMs;
    private long _lastFastTpsComplimentMs;

    private TelemetryUiSnapshot _snapshot = new(
        ConnectionStatus: "waiting",
        Working: false,
        WorkStartEpochMs: 0,
        AwaitingDecision: false,
        ApprovalReason: "",
        ActiveToolProp: "think",
        ActiveToolName: "",
        Quota5hPct: null,
        Quota5hResetTime: null,
        QuotaWeekPct: null,
        QuotaWeekResetTime: null,
        RunningCount: 0,
        ActiveTitle: "",
        ActiveModelLabel: "",
        ContextUsedPct: 0,
        LatestDecodeTps: null
    );

    public event Action<TelemetryUiSnapshot>? SnapshotUpdated;
    public event Action<TelemetryEvent>? EventTriggered;
    public event Action<string, string, TelemetryUiSnapshot>? DashboardDataUpdated;
    public event Action? AgyExited;

    public TelemetryService()
    {
        var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var sidecarDataDir = Path.Combine(
            userProfile, ".gemini", "antigravity", "sidecar_data", "xingmi-pet-bridge", "xingmi-bridge", "data");
        _livePath = Path.Combine(sidecarDataDir, "pet_live.json");
        _historyPath = Path.Combine(sidecarDataDir, "pet_history.json");

        var localDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "XingmiPet2");
        _heartbeatPath = Path.Combine(localDir, "heartbeat.json");
        _exitStatePath = Path.Combine(localDir, "exit_state.json");

        WriteHeartbeatIfNeeded(force: true);
        _pollTimer = new System.Threading.Timer(_ => PollTick(), null, 350, Timeout.Infinite);
    }

    public void MarkExiting(string reason)
    {
        _isExiting = true;
        WriteHeartbeatIfNeeded(force: true);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_exitStatePath)!);
            var payload = $"{{\"reason\":\"{reason}\",\"pid\":{Environment.ProcessId},\"updatedMs\":{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}}}";
            var tmp = _exitStatePath + ".tmp";
            File.WriteAllText(tmp, payload);
            File.Move(tmp, _exitStatePath, overwrite: true);
        }
        catch { }
    }

    public TelemetryUiSnapshot CurrentSnapshot
    {
        get { lock (_gate) return _snapshot; }
    }

    public (string LiveJson, string HistoryJson, TelemetryUiSnapshot Snapshot) GetDashboardBundle()
    {
        lock (_gate) return (_rawLiveJson, _rawHistoryJson, _snapshot);
    }

    public void ForceRefreshNow()
    {
        lock (_gate)
        {
            if (!_disposed)
            {
                try { _pollTimer.Change(0, Timeout.Infinite); } catch { }
            }
        }
    }

    private void PollTick()
    {
        if (_disposed) return;
        try
        {
            PollTickCore();
        }
        finally
        {
            var nextMs = (_confirmedWorking || _snapshot.RunningCount > 0) ? 600 : 1200;
            lock (_gate)
            {
                if (!_disposed)
                {
                    try { _pollTimer.Change(nextMs, Timeout.Infinite); } catch { }
                }
            }
        }
    }

    private void PollTickCore()
    {
        if (_disposed) return;

        WriteHeartbeatIfNeeded(force: false);

        var nowEpochMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var nowMonoMs = Environment.TickCount64;

        var liveRawChanged = TryReadIfUpdated(_livePath, ref _lastLiveWriteUtc, out var newLiveRaw);
        var historyRawChanged = TryReadIfUpdated(_historyPath, ref _lastHistoryWriteUtc, out var newHistoryRaw);

        string liveJsonToParse;
        lock (_gate)
        {
            if (liveRawChanged && !string.IsNullOrWhiteSpace(newLiveRaw))
                _rawLiveJson = newLiveRaw;
            if (historyRawChanged && !string.IsNullOrWhiteSpace(newHistoryRaw))
                _rawHistoryJson = newHistoryRaw;
            liveJsonToParse = _rawLiveJson;
        }

        var events = new List<TelemetryEvent>();
        TelemetryUiSnapshot nextSnap;

        if (string.IsNullOrWhiteSpace(liveJsonToParse) || liveJsonToParse == "null")
        {
            nextSnap = HandleOfflineOrStale(nowEpochMs, nowMonoMs, "waiting", events);
        }
        else
        {
            try
            {
                using var doc = JsonDocument.Parse(liveJsonToParse);
                var root = doc.RootElement;
                var updatedMs = GetLong(root, "updatedMs");
                var source = GetString(root, "source");
                var shuttingDown = GetBool(root, "shuttingDown");
                var sidecarPid = (int)GetLong(root, "sidecarPid");
                var sidecarAlive = sidecarPid <= 0 || NativeMethods.IsProcessAlive(sidecarPid);
                var ageMs = updatedMs > 0 ? Math.Abs(nowEpochMs - updatedMs) : long.MaxValue;
                var isFreshRpc = !shuttingDown && source == "sidecar_rpc" && sidecarAlive && ageMs <= LiveStaleMs;

                if (!isFreshRpc)
                {
                    var status = (source == "sidecar_rpc" || shuttingDown) ? "offline" : "waiting";
                    nextSnap = HandleOfflineOrStale(nowEpochMs, nowMonoMs, status, events, root);
                    if (_everConnectedRpc && !_agyExitEmitted && !_isExiting)
                    {
                        if (_agyGoneSinceMs == 0) _agyGoneSinceMs = nowMonoMs;
                        else if (nowMonoMs - _agyGoneSinceMs >= AgyExitGraceMs)
                        {
                            _agyExitEmitted = true;
                            AgyExited?.Invoke();
                        }
                    }
                }
                else
                {
                    _everConnectedRpc = true;
                    _agyGoneSinceMs = 0;
                    _agyExitEmitted = false;
                    nextSnap = ProcessFreshLive(root, nowEpochMs, nowMonoMs, events);
                }
            }
            catch
            {
                nextSnap = HandleOfflineOrStale(nowEpochMs, nowMonoMs, "waiting", events);
            }
        }

        bool snapChanged;
        string liveCopy;
        string histCopy;
        lock (_gate)
        {
            snapChanged = !Equals(_snapshot, nextSnap);
            _snapshot = nextSnap;
            liveCopy = _rawLiveJson;
            histCopy = _rawHistoryJson;
        }

        if (snapChanged || liveRawChanged)
            SnapshotUpdated?.Invoke(nextSnap);

        if (liveRawChanged || historyRawChanged || snapChanged)
            DashboardDataUpdated?.Invoke(liveCopy, histCopy, nextSnap);

        foreach (var ev in events)
            EventTriggered?.Invoke(ev);
    }

    private TelemetryUiSnapshot HandleOfflineOrStale(
        long nowEpochMs,
        long nowMonoMs,
        string status,
        List<TelemetryEvent> events,
        JsonElement? staleRoot = null)
    {
        // If we were working when IDE closed/went stale, gently finish after debounce
        if (_confirmedWorking)
        {
            if (_idleSinceMs == 0) _idleSinceMs = nowEpochMs;
            else if (nowEpochMs - _idleSinceMs >= CompletionDebounceMs)
            {
                var elapsed = (int)Math.Max(1, (_idleSinceMs - _workStartEpochMs) / 1000);
                _confirmedWorking = false;
                _idleSinceMs = 0;
                events.Add(new TelemetryEvent("workCompleted", $"本轮工作结束（耗时 {FormatDuration(elapsed)}）", ElapsedSeconds: elapsed));
            }
        }
        if (_awaitingDecision)
        {
            _awaitingDecision = false;
            events.Add(new TelemetryEvent("approvalChanged", "", AwaitingDecision: false));
        }

        double? q5h = null, qWk = null;
        string? r5h = null, rWk = null;
        string title = "", model = "";
        double ctxPct = 0;
        if (staleRoot.HasValue && staleRoot.Value.ValueKind == JsonValueKind.Object)
        {
            var r = staleRoot.Value;
            ExtractQuota(r, "quota5h", out q5h, out r5h);
            ExtractQuota(r, "quotaWeek", out qWk, out rWk);
            if (r.TryGetProperty("active", out var act) && act.ValueKind == JsonValueKind.Object)
            {
                title = GetString(act, "title");
                model = GetString(act, "selectedModelLabel");
                ctxPct = GetDouble(act, "contextUsedPct") ?? 0;
            }
        }

        return new TelemetryUiSnapshot(
            ConnectionStatus: status,
            Working: _confirmedWorking,
            WorkStartEpochMs: _confirmedWorking ? _workStartEpochMs : 0,
            AwaitingDecision: false,
            ApprovalReason: "",
            ActiveToolProp: "think",
            ActiveToolName: "",
            Quota5hPct: q5h,
            Quota5hResetTime: r5h,
            QuotaWeekPct: qWk,
            QuotaWeekResetTime: rWk,
            RunningCount: 0,
            ActiveTitle: title,
            ActiveModelLabel: model,
            ContextUsedPct: ctxPct,
            LatestDecodeTps: null
        );
    }

    private TelemetryUiSnapshot ProcessFreshLive(
        JsonElement root,
        long nowEpochMs,
        long nowMonoMs,
        List<TelemetryEvent> events)
    {
        var anyRunning = GetBool(root, "anyRunning");
        var runningCount = (int)GetLong(root, "runningCount");
        var recentTimerDoneAtMs = GetLong(root, "recentTimerDoneAtMs");
        var recentSubagentDoneAtMs = GetLong(root, "recentSubagentDoneAtMs");
        var recentHandoffAtMs = Math.Max(recentTimerDoneAtMs, recentSubagentDoneAtMs);
        var awaiting = GetBool(root, "awaitingDecision");
        var approvalReason = GetString(root, "approvalReason");
        var toolProp = GetString(root, "activeToolProp");
        if (string.IsNullOrWhiteSpace(toolProp)) toolProp = "think";
        var toolName = GetString(root, "activeToolName");

        ExtractQuota(root, "quota5h", out var q5h, out var r5h);
        ExtractQuota(root, "quotaWeek", out var qWk, out var rWk);

        var activeCid = GetString(root, "activeConversationId");
        var activeTitle = "";
        var activeModel = GetString(root, "selectedModelLabel");
        var ctxPct = 0.0;
        double? latestTps = null;
        long cumulativeTokens = 0;
        long latestStepErrTs = 0;
        var hasHardError = false;

        if (root.TryGetProperty("active", out var act) && act.ValueKind == JsonValueKind.Object)
        {
            activeTitle = GetString(act, "title");
            var runningNow = GetBool(act, "running");
            var lastStepModel = GetString(act, "lastStepModelLabel");
            var selModel = GetString(act, "selectedModelLabel");
            activeModel = (runningNow && !string.IsNullOrEmpty(lastStepModel)) ? lastStepModel : (!string.IsNullOrEmpty(selModel) ? selModel : activeModel);
            ctxPct = GetDouble(act, "contextUsedPct") ?? 0;
            latestTps = GetDouble(act, "latestDecodeTokPerSec");
            cumulativeTokens = GetLong(act, "cumulativeTotalTokens");
            latestStepErrTs = GetLong(act, "latestStepErrorAt");
            hasHardError = GetBool(act, "hasHardError");
        }

        // Also check any running session in conversations[] for step errors
        if (root.TryGetProperty("conversations", out var convs) && convs.ValueKind == JsonValueKind.Array)
        {
            foreach (var c in convs.EnumerateArray())
            {
                if (c.ValueKind != JsonValueKind.Object) continue;
                var errTs = GetLong(c, "latestStepErrorAt");
                if (errTs > latestStepErrTs) latestStepErrTs = errTs;
                if (GetBool(c, "hasHardError") && GetString(c, "conversationId") == activeCid)
                    hasHardError = true;
            }
        }

        // 1. Approval edge trigger (Turbo-safe: strictly explicit awaitingDecision)
        if (awaiting != _awaitingDecision)
        {
            _awaitingDecision = awaiting;
            events.Add(new TelemetryEvent(
                "approvalChanged",
                awaiting ? "主人！卡在待审批啦，快来看一眼！" : "审批通过，继续推进咯~",
                AwaitingDecision: awaiting));
        }

        // 2. Macro running state + 2.8s anti-false-completion debounce lock
        if (anyRunning)
        {
            _idleSinceMs = 0;
            _lastActiveTitle = activeTitle;
            _lastActiveTokens = cumulativeTokens;
            _lastHadHardError = hasHardError;

            if (!_confirmedWorking)
            {
                _confirmedWorking = true;
                _workStartEpochMs = nowEpochMs;
                _lastToolProp = toolProp;
                _lastToolName = toolName;
                events.Add(new TelemetryEvent(
                    "workStarted",
                    runningCount > 1 ? $"收到！同时在跑 {runningCount} 个任务，坐好陪你干活~" : "开工啦！星米坐好陪你干活~",
                    ToolProp: toolProp,
                    ToolName: toolName,
                    WorkStartEpochMs: _workStartEpochMs));
            }
            else if (toolProp != _lastToolProp || toolName != _lastToolName)
            {
                _lastToolProp = toolProp;
                _lastToolName = toolName;
                events.Add(new TelemetryEvent(
                    "toolChanged",
                    "",
                    ToolProp: toolProp,
                    ToolName: toolName,
                    WorkStartEpochMs: _workStartEpochMs));
            }

            // 3. Cooled seated warnings & speed compliments while working
            if (ctxPct >= 85.0 && (!string.Equals(_lastContextWarnCid, activeCid, StringComparison.Ordinal) || nowMonoMs - _lastContextWarnMs > 300_000))
            {
                _lastContextWarnCid = activeCid;
                _lastContextWarnMs = nowMonoMs;
                events.Add(new TelemetryEvent("workWarning", $"呜哇！上下文已占 {ctxPct:F0}% 啦，建议考虑开新对话哦~"));
            }
            else if (q5h.HasValue && q5h.Value <= 15.0 && nowMonoMs - _lastQuotaWarnMs > 900_000)
            {
                _lastQuotaWarnMs = nowMonoMs;
                events.Add(new TelemetryEvent("workWarning", $"5h 额度只剩 {q5h.Value:F0}% 啦，省着点用哦~"));
            }
            else if (latestStepErrTs > _lastStepErrorSeenTs && nowEpochMs - latestStepErrTs < 20_000 && nowMonoMs - _lastStepErrorWarnMs > 25_000)
            {
                _lastStepErrorSeenTs = latestStepErrTs;
                _lastStepErrorWarnMs = nowMonoMs;
                events.Add(new TelemetryEvent("workWarning", "刚才工具执行有点小插曲，正在自动重试~"));
            }
            else if (latestTps.HasValue && latestTps.Value >= 140.0 && nowMonoMs - _lastFastTpsComplimentMs > 300_000)
            {
                _lastFastTpsComplimentMs = nowMonoMs;
                events.Add(new TelemetryEvent("bubble", $"丝滑！当前输出飙到 {latestTps.Value:F0} tok/s 啦~"));
            }
        }
        else if (_confirmedWorking)
        {
            // Running just dropped:
            // - Normal completion holds 2.8s;
            // - Right after a one-shot schedule timer OR subagent handoff finishes, widen to 7.5s
            //   so wakeup -> next parent planner turn never false-completes or resets the work timer!
            var isHandoffWakeupGap = recentHandoffAtMs > 0
                && nowEpochMs >= recentHandoffAtMs - 2000
                && (nowEpochMs - recentHandoffAtMs) <= TimerRecentWindowMs;
            var requiredDebounceMs = isHandoffWakeupGap ? TimerWakeupDebounceMs : CompletionDebounceMs;

            if (_idleSinceMs == 0)
            {
                _idleSinceMs = nowEpochMs;
            }
            else if (nowEpochMs - _idleSinceMs >= requiredDebounceMs)
            {
                var elapsedSec = (int)Math.Max(1, (_idleSinceMs - _workStartEpochMs) / 1000);
                _confirmedWorking = false;
                _idleSinceMs = 0;

                if (hasHardError || _lastHadHardError)
                {
                    events.Add(new TelemetryEvent(
                        "workError",
                        "呜哇！任务中断报错啦，主人来看看！",
                        ElapsedSeconds: elapsedSec));
                }
                else
                {
                    var durStr = FormatDuration(elapsedSec);
                    var tokStr = cumulativeTokens > 0 ? $" · 累计 {FormatTokens(cumulativeTokens)}" : "";
                    events.Add(new TelemetryEvent(
                        "workCompleted",
                        $"搞定收工！耗时 {durStr}{tokStr}，快夸我~",
                        ElapsedSeconds: elapsedSec));
                }
                _lastHadHardError = false;
            }
        }

        return new TelemetryUiSnapshot(
            ConnectionStatus: "connected",
            Working: _confirmedWorking,
            WorkStartEpochMs: _confirmedWorking ? _workStartEpochMs : 0,
            AwaitingDecision: _awaitingDecision,
            ApprovalReason: approvalReason,
            ActiveToolProp: toolProp,
            ActiveToolName: toolName,
            Quota5hPct: q5h,
            Quota5hResetTime: r5h,
            QuotaWeekPct: qWk,
            QuotaWeekResetTime: rWk,
            RunningCount: runningCount,
            ActiveTitle: activeTitle,
            ActiveModelLabel: activeModel,
            ContextUsedPct: ctxPct,
            LatestDecodeTps: latestTps
        );
    }

    private void WriteHeartbeatIfNeeded(bool force)
    {
        var now = Environment.TickCount64;
        if (!force && now - _lastHeartbeatWriteMs < 10_000) return;
        _lastHeartbeatWriteMs = now;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_heartbeatPath)!);
            var exitingFlag = _isExiting ? "true" : "false";
            var payload = $"{{\"pid\":{Environment.ProcessId},\"exiting\":{exitingFlag},\"updatedMs\":{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}}}";
            var tmp = _heartbeatPath + ".tmp";
            File.WriteAllText(tmp, payload);
            File.Move(tmp, _heartbeatPath, overwrite: true);
        }
        catch { }
    }

    private static bool TryReadIfUpdated(string path, ref DateTime lastWriteUtc, out string content)
    {
        content = "";
        try
        {
            if (!File.Exists(path)) return false;
            var wt = File.GetLastWriteTimeUtc(path);
            if (wt == lastWriteUtc) return false;
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var sr = new StreamReader(fs);
            content = sr.ReadToEnd();
            lastWriteUtc = wt;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void ExtractQuota(JsonElement root, string propName, out double? pct, out string? resetTime)
    {
        pct = null;
        resetTime = null;
        if (root.TryGetProperty(propName, out var el) && el.ValueKind == JsonValueKind.Object)
        {
            pct = GetDouble(el, "remainingPct");
            resetTime = GetString(el, "resetTime");
            if (string.IsNullOrEmpty(resetTime)) resetTime = null;
        }
    }

    private static string GetString(JsonElement el, string name)
    {
        if (el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String)
            return v.GetString() ?? "";
        return "";
    }

    private static bool GetBool(JsonElement el, string name)
    {
        if (el.TryGetProperty(name, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False))
            return v.GetBoolean();
        return false;
    }

    private static long GetLong(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var v)) return 0;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n)) return n;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var d)) return (long)Math.Round(d);
        return 0;
    }

    private static double? GetDouble(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var v)) return null;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var d) && double.IsFinite(d)) return d;
        return null;
    }

    private static string FormatDuration(int sec)
    {
        if (sec < 60) return $"{sec}s";
        var m = sec / 60;
        var s = sec % 60;
        return s > 0 ? $"{m}m {s}s" : $"{m}m";
    }

    private static string FormatTokens(long val)
    {
        if (val >= 1_000_000) return $"{val / 1_000_000.0:F2}M";
        if (val >= 1_000) return $"{val / 1_000.0:F1}k";
        return val.ToString();
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _pollTimer.Dispose();
        }
        try { if (File.Exists(_heartbeatPath)) File.Delete(_heartbeatPath); } catch { }
    }
}
