using System.Drawing;
using XingmiPet.Config;

namespace XingmiPet.Shell;

public sealed class TrayManager : IDisposable
{
    private readonly ConfigStore _store;
    private readonly DirectPetForm _petForm;
    private readonly SettingsForm _settingsForm;
    private readonly NotifyIcon _notifyIcon;
    private readonly ContextMenuStrip _menu;

    private readonly ToolStripMenuItem _itemGaze;
    private readonly ToolStripMenuItem _itemPatrol;
    private readonly ToolStripMenuItem _itemFullscreenHide;
    private readonly ToolStripMenuItem _itemExitWithAgy;
    private readonly ToolStripMenuItem _itemSoundMute;
    private readonly ToolStripMenuItem _itemFreeDrop;
    private readonly ToolStripMenuItem _itemGravityDrop;
    private readonly ToolStripMenuItem _itemTopmost;
    private readonly ToolStripMenuItem _itemBottom;
    private readonly System.Windows.Forms.Timer _menuDismissTimer;
    private long _menuOpenedAtMs;
    private bool _prevMenuLDown;
    private bool _prevMenuRDown;

    public TrayManager(ConfigStore store, DirectPetForm petForm, SettingsForm settingsForm)
    {
        _store = store;
        _petForm = petForm;
        _settingsForm = settingsForm;

        _menu = new ContextMenuStrip
        {
            Renderer = new DarkMenuRenderer(),
            BackColor = Color.FromArgb(24, 27, 42),
            ForeColor = Color.FromArgb(236, 242, 255),
            Font = new Font("Microsoft YaHei UI", 9.5f),
            ShowImageMargin = true
        };

        var title = new ToolStripMenuItem("✨ 星米桌宠 2.0") { Enabled = false };
        _menu.Items.Add(title);
        _menu.Items.Add(new ToolStripSeparator());

        _menu.Items.Add("🎛 打开控制台与动作测试台", null, (_, _) => ShowSettings());
        _menu.Items.Add("📊 打开双面数据看板", null, (_, _) => _petForm.ToggleDashboard());
        _menu.Items.Add(new ToolStripSeparator());

        _itemGaze = new ToolStripMenuItem("👁 96 向全屏追眼");
        _itemGaze.Click += (_, _) =>
        {
            _store.Update(c => c.GazeEnabled = !c.GazeEnabled);
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
            _petForm.NotifyConfigChanged();
        };
        _menu.Items.Add(_itemGaze);

        _itemPatrol = new ToolStripMenuItem("🐾 空闲自动间歇巡逻");
        _itemPatrol.Click += (_, _) =>
        {
            _store.Update(c => c.PatrolEnabled = !c.PatrolEnabled);
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
            _petForm.NotifyConfigChanged();
        };
        _menu.Items.Add(_itemPatrol);

        _itemFullscreenHide = new ToolStripMenuItem("🎮 全屏游戏/视频自动隐身退让");
        _itemFullscreenHide.Click += (_, _) =>
        {
            _store.Update(c => c.FullscreenHideEnabled = !c.FullscreenHideEnabled);
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
            _petForm.NotifyConfigChanged();
        };
        _menu.Items.Add(_itemFullscreenHide);

        _itemExitWithAgy = new ToolStripMenuItem("🚪 随 Antigravity 关闭自动退场");
        _itemExitWithAgy.Click += (_, _) =>
        {
            _store.Update(c => c.ExitWithAgy = !c.ExitWithAgy);
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
        };
        _menu.Items.Add(_itemExitWithAgy);

        _itemSoundMute = new ToolStripMenuItem("🔇 静音提示音");
        _itemSoundMute.Click += (_, _) =>
        {
            _store.Update(c => c.SoundMuted = !c.SoundMuted);
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
        };
        _menu.Items.Add(_itemSoundMute);

        var dropMenu = new ToolStripMenuItem("🪂 落点模式");
        _itemGravityDrop = new ToolStripMenuItem("全屏重力吸附（爬窗 / 自由落体 · 推荐）");
        _itemGravityDrop.Click += (_, _) => SetDropMode("gravity");
        _itemFreeDrop = new ToolStripMenuItem("随处微落（专享空地转椅）");
        _itemFreeDrop.Click += (_, _) => SetDropMode("free");
        dropMenu.DropDownItems.Add(_itemGravityDrop);
        dropMenu.DropDownItems.Add(_itemFreeDrop);
        _menu.Items.Add(dropMenu);

        var layerMenu = new ToolStripMenuItem("📌 窗口层级");
        _itemTopmost = new ToolStripMenuItem("始终置顶（骑在任务栏最上层）");
        _itemTopmost.Click += (_, _) => SetTopmost(true);
        _itemBottom = new ToolStripMenuItem("沉底防打扰（壁纸之上窗口之下）");
        _itemBottom.Click += (_, _) => SetTopmost(false);
        layerMenu.DropDownItems.Add(_itemTopmost);
        layerMenu.DropDownItems.Add(_itemBottom);
        _menu.Items.Add(layerMenu);

        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add("🔧 打开前端 DevTools 调试", null, (_, _) => _petForm.OpenDevTools());
        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add("退出星米桌宠", null, (_, _) => _petForm.RequestGracefulExit("manual"));

        _menuDismissTimer = new System.Windows.Forms.Timer { Interval = 28 };
        _menuDismissTimer.Tick += (_, _) => PollMenuOutsideDismiss();

        dropMenu.DropDown.Opened += (_, _) =>
        {
            if (dropMenu.DropDown.IsHandleCreated) NativeMethods.SetTopmostNoActivate(dropMenu.DropDown.Handle);
        };
        layerMenu.DropDown.Opened += (_, _) =>
        {
            if (layerMenu.DropDown.IsHandleCreated) NativeMethods.SetTopmostNoActivate(layerMenu.DropDown.Handle);
        };

        _menu.Opening += (_, _) =>
        {
            SyncMenuChecks();
            _petForm.SetContextMenuOpen(true);
        };
        _menu.Opened += (_, _) =>
        {
            if (_menu.IsHandleCreated) _petForm.SetContextMenuOpen(true, _menu.Handle);
            StartMenuDismissWatchdog();
        };
        _menu.Closed += (_, _) =>
        {
            _menuDismissTimer.Stop();
            _petForm.SetContextMenuOpen(false);
            _petForm.ReinforceTopmostSoon();
        };

        var trayIcon = AssetResolver.LoadAppIcon("tray_icon.ico");

        _notifyIcon = new NotifyIcon
        {
            Icon = trayIcon,
            Text = "星米桌宠 2.0（左键打开控制台）",
            ContextMenuStrip = _menu,
            Visible = true
        };
        _notifyIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) ShowSettings();
        };
        _notifyIcon.DoubleClick += (_, _) => ShowSettings();

        _petForm.ContextMenuRequested += pt => ShowMenuAt(pt);
        _petForm.PointerPressedOnPet += () => CloseMenuIfOpen();
        _petForm.SettingsRequested += () => ShowSettings();
        _petForm.ConfigSyncedFromWeb += () =>
        {
            SyncMenuChecks();
            _settingsForm.SyncFromConfig();
        };
        _settingsForm.ConfigChangedFromConsole += SyncMenuChecks;
        SyncMenuChecks();
    }

    public void ShowMenuAt(Point screenPt)
    {
        SyncMenuChecks();
        _petForm.SetContextMenuOpen(true);
        // Classic Win32 KB135788 fix for WS_EX_NOACTIVATE owners:
        // make the popup menu itself foreground + strictly above the pet so Windows natively dismisses it on outside clicks & Esc!
        if (!_menu.IsHandleCreated) _ = _menu.Handle;
        NativeMethods.SetForegroundWindow(_menu.Handle);
        _menu.Show(screenPt);
        _petForm.SetContextMenuOpen(true, _menu.Handle);
        NativeMethods.SetForegroundWindow(_menu.Handle);
        _menu.Focus();
        StartMenuDismissWatchdog();
    }

    public void CloseMenuIfOpen()
    {
        if (_menu.Visible)
        {
            _menu.Close(ToolStripDropDownCloseReason.AppClicked);
        }
    }

    private void StartMenuDismissWatchdog()
    {
        _menuOpenedAtMs = Environment.TickCount64;
        _prevMenuLDown = NativeMethods.IsLeftMouseDown();
        _prevMenuRDown = (NativeMethods.GetAsyncKeyState(NativeMethods.VK_RBUTTON) & 0x8000) != 0;
        _menuDismissTimer.Stop();
        _menuDismissTimer.Start();
    }

    private void PollMenuOutsideDismiss()
    {
        if (!_menu.Visible)
        {
            _menuDismissTimer.Stop();
            return;
        }

        if ((NativeMethods.GetAsyncKeyState(NativeMethods.VK_ESCAPE) & 0x8000) != 0)
        {
            _menu.Close(ToolStripDropDownCloseReason.Keyboard);
            return;
        }

        var lNow = NativeMethods.IsLeftMouseDown();
        var rNow = (NativeMethods.GetAsyncKeyState(NativeMethods.VK_RBUTTON) & 0x8000) != 0;
        var freshPress = (lNow && !_prevMenuLDown) || (rNow && !_prevMenuRDown);
        _prevMenuLDown = lNow;
        _prevMenuRDown = rNow;

        if (!freshPress || Environment.TickCount64 - _menuOpenedAtMs < 110)
            return;

        if (NativeMethods.GetCursorPos(out var pt))
        {
            var cur = new Point(pt.X, pt.Y);
            if (!IsPointInsideMenuTree(_menu, cur))
            {
                _menu.Close(ToolStripDropDownCloseReason.AppClicked);
            }
        }
    }

    private static bool IsPointInsideMenuTree(ToolStripDropDown dropDown, Point screenPt)
    {
        if (dropDown.Visible && dropDown.Bounds.Contains(screenPt))
            return true;
        foreach (ToolStripItem item in dropDown.Items)
        {
            if (item is ToolStripDropDownItem ddi && ddi.HasDropDownItems && ddi.DropDown.Visible)
            {
                if (IsPointInsideMenuTree(ddi.DropDown, screenPt))
                    return true;
            }
        }
        return false;
    }

    public void ShowSettings()
    {
        _settingsForm.ShowAndFocus();
        _petForm.ReinforceTopmostSoon();
    }

    private void SetDropMode(string mode)
    {
        _store.Update(c => c.DropMode = mode);
        SyncMenuChecks();
        _settingsForm.SyncFromConfig();
        _petForm.NotifyConfigChanged();
    }

    private void SetTopmost(bool topmost)
    {
        _store.Update(c => c.Topmost = topmost);
        SyncMenuChecks();
        _settingsForm.SyncFromConfig();
        _petForm.NotifyConfigChanged();
    }

    private void SyncMenuChecks()
    {
        var c = _store.Current;
        _itemGaze.Checked = c.GazeEnabled;
        _itemPatrol.Checked = c.PatrolEnabled;
        _itemFullscreenHide.Checked = c.FullscreenHideEnabled;
        _itemExitWithAgy.Checked = c.ExitWithAgy;
        _itemSoundMute.Checked = c.SoundMuted;
        _itemFreeDrop.Checked = c.DropMode == "free";
        _itemGravityDrop.Checked = c.DropMode == "gravity";
        _itemTopmost.Checked = c.Topmost;
        _itemBottom.Checked = !c.Topmost;
    }

    public void Dispose()
    {
        _menuDismissTimer.Stop();
        _menuDismissTimer.Dispose();
        _notifyIcon.Visible = false;
        _notifyIcon.Dispose();
        _menu.Dispose();
    }

    private sealed class DarkMenuRenderer : ToolStripProfessionalRenderer
    {
        public DarkMenuRenderer() : base(new DarkColorTable()) { }
        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = e.Item.Enabled ? Color.FromArgb(236, 242, 255) : Color.FromArgb(148, 166, 212);
            base.OnRenderItemText(e);
        }
    }

    private sealed class DarkColorTable : ProfessionalColorTable
    {
        public override Color MenuItemSelected => Color.FromArgb(52, 62, 98);
        public override Color MenuItemBorder => Color.FromArgb(96, 122, 210);
        public override Color ToolStripDropDownBackground => Color.FromArgb(24, 27, 42);
        public override Color ImageMarginGradientBegin => Color.FromArgb(24, 27, 42);
        public override Color ImageMarginGradientMiddle => Color.FromArgb(24, 27, 42);
        public override Color ImageMarginGradientEnd => Color.FromArgb(24, 27, 42);
        public override Color SeparatorDark => Color.FromArgb(50, 56, 82);
        public override Color MenuBorder => Color.FromArgb(72, 84, 130);
    }
}
