using System.Text.Json;

namespace XingmiPet.Config;

public sealed class AppConfig
{
    public string SkinId { get; set; } = "skin2_兜帽星米";
    public int PetHeightPx { get; set; } = 220;           // 120 ~ 360 CSS 逻辑像素（滚轮/滑块平滑缩放）
    public bool GazeEnabled { get; set; } = true;
    public int GazeRadiusPx { get; set; } = 460;          // 120 ~ 900 CSS 逻辑像素
    public bool PatrolEnabled { get; set; } = false;      // 空闲自动间歇巡逻总开关
    public int PatrolLeftLimitPx { get; set; } = 520;     // 260 ~ 1800 CSS 逻辑像素（带最小值防走不开）
    public string DropMode { get; set; } = "gravity";     // "gravity" (全屏重力吸附，默认) | "free" (随处微落+转椅)
    public bool Topmost { get; set; } = true;             // true=置顶(任务栏之上) | false=沉底
    public bool FullscreenHideEnabled { get; set; } = true; // 全屏游戏/视频自动隐身退让并停解码
    public int AutoSleepMinutes { get; set; } = 5;        // 0=关闭 | 3 | 5 | 10 空闲自动贴边打盹
    public string MiniBarMode { get; set; } = "ring";     // "ring" (甜甜圈环带) | "always" | "off"
    public double TransitionSpeed { get; set; } = 1.5;
    public bool SoundMuted { get; set; } = false;
    public string SoundStyle { get; set; } = "real_cat";
    public double SoundVolume { get; set; } = 0.35;
    public bool PeekOnStartup { get; set; } = true;
    public bool ExitWithAgy { get; set; } = false;       // 随 Antigravity 关闭自动播放退场动画并退出
    public bool AgyInputPerchEnabled { get; set; } = true; // 把 Antigravity 对话输入框识别为可落脚虚拟窗沿

    public void Sanitize()
    {
        PetHeightPx = Math.Clamp(PetHeightPx, 120, 360);
        GazeRadiusPx = Math.Clamp(GazeRadiusPx, 120, 900);
        PatrolLeftLimitPx = Math.Clamp(PatrolLeftLimitPx, 260, 1800);
        if (AutoSleepMinutes is not (0 or 3 or 5 or 10)) AutoSleepMinutes = 5;
        if (DropMode is not ("free" or "gravity")) DropMode = "gravity";
        if (MiniBarMode is not ("ring" or "always" or "off")) MiniBarMode = "ring";
        if (SoundStyle is not ("real_cat" or "meow" or "chime")) SoundStyle = "real_cat";
        TransitionSpeed = Math.Clamp(TransitionSpeed, 0.8, 2.0);
        SoundVolume = Math.Clamp(SoundVolume, 0.01, 1.0);
        if (string.IsNullOrWhiteSpace(SkinId)) SkinId = "skin2_兜帽星米";
    }

    public AppConfig Clone() => (AppConfig)MemberwiseClone();
}

public sealed class ConfigStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    public string ConfigPath { get; }
    public AppConfig Current { get; private set; }

    public ConfigStore(string? dataDir = null)
    {
        var dir = dataDir ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "XingmiPet2");
        Directory.CreateDirectory(dir);
        ConfigPath = Path.Combine(dir, "config.json");
        Current = Load();
    }

    private AppConfig Load()
    {
        try
        {
            if (File.Exists(ConfigPath))
            {
                var json = File.ReadAllText(ConfigPath);
                var cfg = JsonSerializer.Deserialize<AppConfig>(json, JsonOptions);
                if (cfg != null)
                {
                    cfg.Sanitize();
                    return cfg;
                }
            }
        }
        catch { }
        var fresh = new AppConfig();
        fresh.Sanitize();
        return fresh;
    }

    public void Save()
    {
        Current.Sanitize();
        var tmp = ConfigPath + ".tmp";
        var json = JsonSerializer.Serialize(Current, JsonOptions);
        File.WriteAllText(tmp, json);
        File.Move(tmp, ConfigPath, overwrite: true);
    }

    public void Update(Action<AppConfig> mutator)
    {
        mutator(Current);
        Save();
    }
}
