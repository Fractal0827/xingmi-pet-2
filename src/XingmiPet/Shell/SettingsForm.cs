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
/// 星米桌宠 2.0 现代蓝紫星光三页签控制台（可自由缩放、暗色原生标题栏、共享 WebView2 进程）：
/// - 第一面「功能开关」：Antigravity 遥测连接条 + 全部核心功能/窗口行为纯开关，一屏看完；
/// - 第二面「调节与导入」：缩放/追眼/巡逻实时预览滑块、皮肤与物理策略下拉、音效风格/音量与 4 组 WAV 导入；
/// - 第三面「动作测试台」：28 动作分组实机按钮 + 系统诊断与目录快捷入口；
/// - 作为普通顶层窗口保留被猫猫爬窗/落脚测试的能力。
/// </summary>
public sealed class SettingsForm : Form
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private static readonly Dictionary<string, string> SoundLabels = new()
    {
        ["done"] = "完成比耶",
        ["approval"] = "等待审批",
        ["failed"] = "任务报错",
        ["greeting"] = "启动问候"
    };

    private readonly ConfigStore _store;
    private readonly DirectPetForm _petForm;
    private readonly TelemetryService _telemetry;
    private readonly SoundManager _sound;
    private readonly WebView2 _web;
    private readonly System.Windows.Forms.Timer _volBakeTimer;
    private readonly System.Windows.Forms.Timer _suspendTimer;

    private CoreWebView2Environment? _sharedEnv;
    private bool _initializing;
    private bool _webReady;
    private bool _isSuspended;

    public event Action? ConfigChangedFromConsole;

    public SettingsForm(ConfigStore store, DirectPetForm petForm, TelemetryService telemetry, SoundManager sound)
    {
        _store = store;
        _petForm = petForm;
        _telemetry = telemetry;
        _sound = sound;

        Text = "星米桌宠 2.0 · 控制台";
        FormBorderStyle = FormBorderStyle.Sizable;
        MaximizeBox = true;
        MinimizeBox = true;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96f, 96f);
        BackColor = Color.FromArgb(16, 20, 34);
        ClientSize = new Size(650, 600);
        MinimumSize = new Size(500, 460);

        Icon = AssetResolver.LoadAppIcon("app_icon.ico");

        _web = new WebView2
        {
            DefaultBackgroundColor = Color.FromArgb(16, 20, 34),
            Dock = DockStyle.Fill
        };
        Controls.Add(_web);

        _volBakeTimer = new System.Windows.Forms.Timer { Interval = 180 };
        _volBakeTimer.Tick += (_, _) =>
        {
            _volBakeTimer.Stop();
            Task.Run(() => _sound.SyncFromConfig());
        };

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

        FormClosing += (_, e) =>
        {
            _petForm.HidePreviewOverlay();
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
            }
        };

        VisibleChanged += (_, _) =>
        {
            if (Visible)
            {
                _suspendTimer.Stop();
                if (!_web.Visible) _web.Visible = true;
                if (_isSuspended && _web.CoreWebView2 != null)
                {
                    try { _web.CoreWebView2.Resume(); } catch { }
                    _isSuspended = false;
                }
                NativeMethods.TryEnableDarkTitleBar(Handle);
                SyncFromConfig();
            }
            else
            {
                _petForm.HidePreviewOverlay();
                if (_webReady)
                {
                    _suspendTimer.Stop();
                    _suspendTimer.Start();
                }
            }
        };

        _telemetry.SnapshotUpdated += OnTelemetrySnapshot;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeMethods.TryEnableDarkTitleBar(Handle);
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
            core.Navigate("https://pet.local/console.html");
        }
        catch
        {
            _initializing = false;
        }
    }

    public async void ShowAndFocus()
    {
        _suspendTimer.Stop();
        if (!_web.Visible) _web.Visible = true;
        if (_isSuspended && _web.CoreWebView2 != null)
        {
            try { _web.CoreWebView2.Resume(); } catch { }
            _isSuspended = false;
        }

        if (!IsHandleCreated) CreateHandle();
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized)
            WindowState = FormWindowState.Normal;

        // Force real Win32 visibility even if parent process spawned XingmiPet.exe with STARTF_USESHOWWINDOW = SW_HIDE
        NativeMethods.ShowWindow(Handle, NativeMethods.SW_RESTORE);
        NativeMethods.ShowWindow(Handle, NativeMethods.SW_SHOW);
        NativeMethods.TryEnableDarkTitleBar(Handle);
        BringToFront();
        Activate();
        NativeMethods.SetForegroundWindow(Handle);

        if (!_webReady && !_initializing)
            await EnsureInitializedAsync();
        else if (_webReady)
            SyncFromConfig();
    }

    public void SyncFromConfig()
    {
        if (!_webReady || IsDisposed) return;
        PostToWeb(new
        {
            type = "state",
            config = _store.Current,
            skins = _petForm.AvailableSkins,
            customSounds = BuildCustomSoundsMap(),
            telemetry = _telemetry.CurrentSnapshot
        });
    }

    private Dictionary<string, bool> BuildCustomSoundsMap()
    {
        var dict = new Dictionary<string, bool>();
        foreach (var k in SoundManager.ValidKinds)
            dict[k] = _sound.HasCustomWav(k);
        return dict;
    }

    private void OnTelemetrySnapshot(TelemetryUiSnapshot snap)
    {
        if (!_webReady || !Visible || IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(() =>
            {
                if (_webReady && Visible && !IsDisposed)
                    PostToWeb(new { type = "telemetry", telemetry = snap });
            });
        }
        catch { }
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
                    SyncFromConfig();
                    break;

                case "hideWindow":
                    _petForm.HidePreviewOverlay();
                    Hide();
                    break;

                case "hidePreview":
                    _petForm.HidePreviewOverlay();
                    break;

                case "openDashboard":
                    _petForm.ToggleDashboard();
                    break;

                case "installBridge":
                    RunBridgeInstaller();
                    break;

                case "refreshTelemetry":
                    _telemetry.ForceRefreshNow();
                    break;

                case "openDataDir":
                    OpenDataDirectory();
                    break;

                case "openDevTools":
                    _petForm.OpenDevTools();
                    break;

                case "petCommand":
                    if (root.TryGetProperty("action", out var actEl))
                        _petForm.SendCommand(actEl.GetString() ?? "");
                    break;

                case "switchSkin":
                    if (root.TryGetProperty("skinId", out var skEl))
                    {
                        var skinId = skEl.GetString() ?? "";
                        if (!string.IsNullOrWhiteSpace(skinId))
                        {
                            _store.Update(c => c.SkinId = skinId);
                            _petForm.SendCommand("switch_skin", new { skinId });
                            ConfigChangedFromConsole?.Invoke();
                        }
                    }
                    break;

                case "patchConfig":
                    ApplyConfigPatch(root);
                    break;

                case "setSoundStyle":
                    if (root.TryGetProperty("style", out var stEl))
                    {
                        var style = stEl.GetString() ?? "real_cat";
                        _store.Update(c => c.SoundStyle = style);
                        _sound.Play("greeting", ignoreCooldown: true);
                        ConfigChangedFromConsole?.Invoke();
                    }
                    break;

                case "setSoundVolume":
                    if (root.TryGetProperty("volume", out var vEl))
                    {
                        var vol = Math.Clamp(vEl.GetDouble(), 0.01, 1.0);
                        _store.Update(c => c.SoundVolume = vol);
                        var audition = root.TryGetProperty("audition", out var aEl) && aEl.GetBoolean();
                        if (audition)
                        {
                            _volBakeTimer.Stop();
                            _sound.SyncFromConfig();
                            _sound.Play("greeting", ignoreCooldown: true);
                        }
                        else
                        {
                            _volBakeTimer.Stop();
                            _volBakeTimer.Start();
                        }
                    }
                    break;

                case "playSound":
                    if (root.TryGetProperty("kind", out var kEl))
                    {
                        _sound.SyncFromConfig();
                        _sound.Play(kEl.GetString() ?? "", ignoreCooldown: true);
                    }
                    break;

                case "customSound":
                    if (root.TryGetProperty("kind", out var ckEl))
                    {
                        var kind = ckEl.GetString() ?? "";
                        if (SoundLabels.TryGetValue(kind, out var lbl))
                            HandleCustomSound(kind, lbl);
                    }
                    break;
            }
        }
        catch { }
    }

    private void ApplyConfigPatch(JsonElement root)
    {
        if (!root.TryGetProperty("patch", out var p) || p.ValueKind != JsonValueKind.Object) return;

        var notifyPet = false;
        _store.Update(c =>
        {
            if (p.TryGetProperty("petHeightPx", out var v)) { c.PetHeightPx = v.GetInt32(); notifyPet = true; }
            if (p.TryGetProperty("gazeEnabled", out var v2)) { c.GazeEnabled = v2.GetBoolean(); notifyPet = true; }
            if (p.TryGetProperty("gazeRadiusPx", out var v3)) { c.GazeRadiusPx = v3.GetInt32(); notifyPet = true; }
            if (p.TryGetProperty("patrolEnabled", out var v4)) { c.PatrolEnabled = v4.GetBoolean(); notifyPet = true; }
            if (p.TryGetProperty("patrolLeftLimitPx", out var v5)) { c.PatrolLeftLimitPx = v5.GetInt32(); notifyPet = true; }
            if (p.TryGetProperty("dropMode", out var v6)) { c.DropMode = v6.GetString() ?? "free"; notifyPet = true; }
            if (p.TryGetProperty("autoSleepMinutes", out var v7)) { c.AutoSleepMinutes = v7.GetInt32(); notifyPet = true; }
            if (p.TryGetProperty("miniBarMode", out var v8)) { c.MiniBarMode = v8.GetString() ?? "ring"; notifyPet = true; }
            if (p.TryGetProperty("transitionSpeed", out var v9)) { c.TransitionSpeed = v9.GetDouble(); notifyPet = true; }
            if (p.TryGetProperty("topmost", out var v10)) { c.Topmost = v10.GetBoolean(); notifyPet = true; }
            if (p.TryGetProperty("peekOnStartup", out var v11)) { c.PeekOnStartup = v11.GetBoolean(); }
            if (p.TryGetProperty("fullscreenHideEnabled", out var v12)) { c.FullscreenHideEnabled = v12.GetBoolean(); notifyPet = true; }
            if (p.TryGetProperty("exitWithAgy", out var v14)) { c.ExitWithAgy = v14.GetBoolean(); }
            if (p.TryGetProperty("agyInputPerchEnabled", out var v15)) { c.AgyInputPerchEnabled = v15.GetBoolean(); notifyPet = true; }
            if (p.TryGetProperty("soundMuted", out var v13)) { c.SoundMuted = v13.GetBoolean(); }
        });

        if (notifyPet) _petForm.NotifyConfigChanged();
        ConfigChangedFromConsole?.Invoke();

        if (root.TryGetProperty("preview", out var prevEl))
        {
            var prev = prevEl.GetString();
            if (prev == "gaze") _petForm.PreviewGazeRadius(_store.Current.GazeRadiusPx);
            else if (prev == "patrol") _petForm.PreviewPatrolBounds(_store.Current.PatrolLeftLimitPx);
        }
    }

    private void HandleCustomSound(string kind, string label)
    {
        if (_sound.HasCustomWav(kind))
        {
            var res = MessageBox.Show(
                this,
                $"「{label}」当前正在使用自定义音频。\n\n选「是」还原默认音效；选「否」重新选择新的 .wav 文件。",
                "自定义提示音",
                MessageBoxButtons.YesNoCancel,
                MessageBoxIcon.Question);
            if (res == DialogResult.Cancel) return;
            if (res == DialogResult.Yes)
            {
                _sound.ClearCustomWav(kind);
                SyncFromConfig();
                _sound.Play(kind, ignoreCooldown: true);
                return;
            }
        }

        using var ofd = new OpenFileDialog
        {
            Title = $"选择「{label}」自定义提示音 (.wav)",
            Filter = "WAV 音频文件 (*.wav)|*.wav"
        };
        if (ofd.ShowDialog(this) != DialogResult.OK) return;
        try
        {
            _sound.ImportCustomWav(kind, ofd.FileName);
            SyncFromConfig();
            _sound.Play(kind, ignoreCooldown: true);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"导入音频失败：{ex.Message}", "星米桌宠 2.0", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void OpenDataDirectory()
    {
        try
        {
            var dir = Path.GetDirectoryName(_store.ConfigPath);
            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{dir}\"") { UseShellExecute = true });
            }
        }
        catch { }
    }

    private void RunBridgeInstaller()
    {
        try
        {
            var scriptPath = FindInstallScript();
            if (scriptPath == null)
            {
                MessageBox.Show(this, "未找到 Sidecar\\install_plugin.ps1 脚本。", "星米桌宠 2.0", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            var exePath = Process.GetCurrentProcess().MainModule?.FileName ?? "";
            var psi = new ProcessStartInfo
            {
                FileName = "powershell",
                Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{scriptPath}\" -PetExe \"{exePath}\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using var proc = Process.Start(psi);
            if (proc == null) return;
            var stdout = proc.StandardOutput.ReadToEnd();
            var stderr = proc.StandardError.ReadToEnd();
            proc.WaitForExit(15_000);
            _telemetry.ForceRefreshNow();
            if (proc.ExitCode == 0)
            {
                MessageBox.Show(
                    this,
                    "Antigravity 原生遥测桥接插件已安装/更新至：\n~/.gemini/config/plugins/xingmi-pet-bridge\n\n重启或重载 Antigravity 后即刻启用最新桥接逻辑！",
                    "桥接插件更新成功",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
            }
            else
            {
                MessageBox.Show(this, $"安装失败：\n{stderr}\n{stdout}", "星米桌宠 2.0", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"执行安装脚本出错：{ex.Message}", "星米桌宠 2.0", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static string? FindInstallScript()
    {
        var dir = AppContext.BaseDirectory;
        for (var i = 0; i < 6 && !string.IsNullOrEmpty(dir); i++)
        {
            var cand = Path.Combine(dir, "Sidecar", "install_plugin.ps1");
            if (File.Exists(cand)) return cand;
            var candData = Path.Combine(dir, "data", "Sidecar", "install_plugin.ps1");
            if (File.Exists(candData)) return candData;
            var cand2 = Path.Combine(dir, "src", "Sidecar", "install_plugin.ps1");
            if (File.Exists(cand2)) return cand2;
            dir = Directory.GetParent(dir)?.FullName;
        }
        return null;
    }

    private void PostToWeb(object payload)
    {
        try
        {
            if (_web.CoreWebView2 == null) return;
            _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(payload, JsonOptions));
        }
        catch { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _volBakeTimer.Dispose();
            _suspendTimer.Stop();
            _suspendTimer.Dispose();
            _telemetry.SnapshotUpdated -= OnTelemetrySnapshot;
        }
        base.Dispose(disposing);
    }
}
