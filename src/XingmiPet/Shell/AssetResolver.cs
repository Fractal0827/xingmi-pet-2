using System.Drawing;
using System.Text.Json;

namespace XingmiPet.Shell;

public sealed record SkinSummary(string Id, string DisplayNamePrivate, string DisplayNamePublic, int AssetCount);

public static class AssetResolver
{
    public static string ResolveWebDir()
    {
        var baseDir = AppContext.BaseDirectory;
        var direct = Path.Combine(baseDir, "Web");
        if (Directory.Exists(direct)) return direct;

        var inData = Path.Combine(baseDir, "data", "Web");
        if (Directory.Exists(inData)) return inData;

        // Fallback when running via dotnet run from source tree
        var probe = new DirectoryInfo(baseDir);
        while (probe != null)
        {
            var candidate = Path.Combine(probe.FullName, "src", "XingmiPet", "Web");
            if (Directory.Exists(candidate)) return candidate;
            probe = probe.Parent;
        }
        return direct;
    }

    public static string ResolveSkinsRoot()
    {
        var envOverride = Environment.GetEnvironmentVariable("XINGMI_SKINS_DIR");
        if (!string.IsNullOrWhiteSpace(envOverride) && Directory.Exists(envOverride))
            return envOverride;

        var baseDir = AppContext.BaseDirectory;
        var bundled = Path.Combine(baseDir, "Assets", "Skins");
        if (Directory.Exists(bundled) && HasAnySkin(bundled))
            return bundled;

        var bundledInData = Path.Combine(baseDir, "data", "Assets", "Skins");
        if (Directory.Exists(bundledInData) && HasAnySkin(bundledInData))
            return bundledInData;

        // Walk upward to locate repo-bundled assets/skins during development (dotnet run)
        var probe = new DirectoryInfo(baseDir);
        while (probe != null)
        {
            var repoAssets = Path.Combine(probe.FullName, "assets", "skins");
            if (Directory.Exists(repoAssets) && HasAnySkin(repoAssets))
                return repoAssets;
            probe = probe.Parent;
        }

        Directory.CreateDirectory(bundled);
        return bundled;
    }

    private static bool HasAnySkin(string root)
    {
        try
        {
            return Directory.EnumerateDirectories(root)
                .Any(d => File.Exists(Path.Combine(d, "manifest.json")));
        }
        catch
        {
            return false;
        }
    }

    public static List<SkinSummary> DiscoverSkins(string skinsRoot)
    {
        var list = new List<SkinSummary>();
        if (!Directory.Exists(skinsRoot)) return list;

        foreach (var dir in Directory.EnumerateDirectories(skinsRoot))
        {
            var manifestPath = Path.Combine(dir, "manifest.json");
            if (!File.Exists(manifestPath)) continue;
            var folderName = Path.GetFileName(dir);
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(manifestPath));
                var root = doc.RootElement;
                var priv = root.TryGetProperty("display_name_private", out var p1) ? p1.GetString() ?? folderName : folderName;
                var pub = root.TryGetProperty("display_name_public", out var p2) ? p2.GetString() ?? priv : priv;
                var count = root.TryGetProperty("asset_count", out var p3) ? p3.GetInt32() : 0;
                list.Add(new SkinSummary(folderName, priv, pub, count));
            }
            catch
            {
                list.Add(new SkinSummary(folderName, folderName, folderName, 0));
            }
        }
        return list;
    }

    public static string? ResolveIconPath(string fileName)
    {
        var direct = Path.Combine(AppContext.BaseDirectory, "Assets", fileName);
        if (File.Exists(direct)) return direct;

        var inData = Path.Combine(AppContext.BaseDirectory, "data", "Assets", fileName);
        if (File.Exists(inData)) return inData;

        var probe = new DirectoryInfo(AppContext.BaseDirectory);
        while (probe != null)
        {
            var candidate = Path.Combine(probe.FullName, "src", "XingmiPet", "Assets", fileName);
            if (File.Exists(candidate)) return candidate;
            probe = probe.Parent;
        }
        return null;
    }

    public static Icon LoadAppIcon(string preferredFileName = "app_icon.ico")
    {
        foreach (var name in new[] { preferredFileName, "app_icon.ico", "tray_icon.ico" }.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var path = ResolveIconPath(name);
            if (path != null)
            {
                try { return new Icon(path); } catch { }
            }
        }

        // Rock-solid fallback: extract the Win32 icon embedded inside XingmiPet.exe itself
        try
        {
            var exePath = Environment.ProcessPath ?? Application.ExecutablePath;
            if (!string.IsNullOrWhiteSpace(exePath) && File.Exists(exePath))
            {
                var extracted = Icon.ExtractAssociatedIcon(exePath);
                if (extracted != null) return extracted;
            }
        }
        catch { }

        return SystemIcons.Application;
    }
}
