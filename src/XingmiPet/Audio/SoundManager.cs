using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using XingmiPet.Config;

namespace XingmiPet.Audio;

/// <summary>
/// 完整承袭 1 代的 4 组精简音效引擎（纯 C# 零外部依赖）：
/// - 仅保留 done / approval / failed / greeting 四组关键提示音，绝不给摸头/拖拽加噪音；
/// - 内置 3 套风格：真实猫叫（real_cat，MIT 实录裁剪）、合成小猫喵（meow，共振峰滑音合成）、柔和风铃（chime）；
/// - 符合人耳听感的二次方感知音量曲线 (v^2.2 * 0.55)，支持 1%~100% 细调与自定义 .wav 导入/还原；
/// - 走 Win32 winmm.dll PlaySoundW 异步无阻塞播放，带 3 秒防连播冷却。
/// </summary>
public sealed class SoundManager
{
    public static readonly string[] ValidKinds = ["done", "approval", "failed", "greeting"];
    public static readonly string[] ValidStyles = ["real_cat", "meow", "chime"];

    private const string AssetsRev = "v2-cs-realcat";
    private const uint SND_ASYNC = 0x0001;
    private const uint SND_NODEFAULT = 0x0002;
    private const uint SND_FILENAME = 0x00020000;

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    private static extern bool PlaySound(string? pszSound, IntPtr hmod, uint fdwSound);

    private sealed record ChimeNote(double Start, double Freq, double Dur);
    private sealed record MeowSyllable(double Start, double Dur, (double U, double Hz)[] F0);
    private sealed record RealCatClip(string FileName, double StartSec, double EndSec);

    private static readonly Dictionary<string, ChimeNote[]> ChimeRecipes = new()
    {
        ["done"] = [new(0.00, 1046.5, 0.28), new(0.11, 1567.98, 0.42)],
        ["approval"] = [new(0.00, 1318.5, 0.20), new(0.14, 1318.5, 0.26)],
        ["failed"] = [new(0.00, 493.88, 0.24), new(0.15, 369.99, 0.45)],
        ["greeting"] = [new(0.00, 880.0, 0.16), new(0.09, 1174.66, 0.18), new(0.18, 1760.0, 0.28)],
    };

    private static readonly Dictionary<string, MeowSyllable[]> MeowRecipes = new()
    {
        ["done"] = [
            new(0.00, 0.13, [(0.0, 560.0), (0.5, 760.0), (1.0, 680.0)]),
            new(0.15, 0.28, [(0.0, 620.0), (0.45, 920.0), (1.0, 740.0)]),
        ],
        ["approval"] = [
            new(0.00, 0.26, [(0.0, 520.0), (0.35, 650.0), (1.0, 960.0)]),
        ],
        ["failed"] = [
            new(0.00, 0.36, [(0.0, 660.0), (0.3, 620.0), (1.0, 380.0)]),
        ],
        ["greeting"] = [
            new(0.00, 0.24, [(0.0, 640.0), (0.4, 880.0), (1.0, 720.0)]),
        ],
    };

    private static readonly Dictionary<string, RealCatClip> RealCatClips = new()
    {
        ["done"] = new("cat_baby_cheer.wav", 0.00, 1.16),
        ["approval"] = new("cat_2.wav", 0.00, 0.78),
        ["failed"] = new("cat_6.wav", 0.10, 1.55),
        ["greeting"] = new("cat_5.wav", 0.00, 0.70),
    };

    private readonly ConfigStore _store;
    private readonly string _cacheDir;
    private readonly string _realCatsSrcDir;
    private readonly object _bakeLock = new();
    private readonly Dictionary<string, long> _lastPlayedMs = new();

    private double _bakedVolume = -1;

    public SoundManager(ConfigStore store)
    {
        _store = store;
        var dataDir = Path.GetDirectoryName(store.ConfigPath)!;
        _cacheDir = Path.Combine(dataDir, "sounds");
        _realCatsSrcDir = ResolveRealCatsDir();
        Directory.CreateDirectory(_cacheDir);
        SyncVolumeAssets(force: false);
    }

    private static string ResolveRealCatsDir()
    {
        var candidates = new[]
        {
            Path.Combine(AppContext.BaseDirectory, "Assets", "Sounds", "real_cats"),
            Path.Combine(AppContext.BaseDirectory, "data", "Assets", "Sounds", "real_cats"),
            Path.Combine(Directory.GetCurrentDirectory(), "Assets", "Sounds", "real_cats"),
            Path.Combine(Directory.GetCurrentDirectory(), "src", "XingmiPet", "Assets", "Sounds", "real_cats"),
        };
        foreach (var c in candidates)
        {
            if (Directory.Exists(c)) return c;
        }
        return candidates[0];
    }

    private static double PerceptualGain(double volume)
    {
        var v = Math.Clamp(volume, 0.01, 1.0);
        return Math.Max(0.005, Math.Pow(v, 2.2) * 0.55);
    }

    public void SyncFromConfig()
    {
        var vol = Math.Clamp(_store.Current.SoundVolume, 0.01, 1.0);
        if (Math.Abs(vol - _bakedVolume) >= 0.005)
        {
            SyncVolumeAssets(force: true);
        }
    }

    public void SyncVolumeAssets(bool force)
    {
        lock (_bakeLock)
        {
            var vol = Math.Clamp(_store.Current.SoundVolume, 0.01, 1.0);
            var markerPath = Path.Combine(_cacheDir, ".volume.txt");
            var needForce = force;
            if (!needForce && File.Exists(markerPath))
            {
                try
                {
                    var parts = File.ReadAllText(markerPath).Trim().Split('|', 2);
                    if (parts.Length == 2
                        && double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var prevVol)
                        && Math.Abs(prevVol - vol) < 0.005
                        && parts[1] == AssetsRev)
                    {
                        _bakedVolume = vol;
                    }
                    else
                    {
                        needForce = true;
                    }
                }
                catch { needForce = true; }
            }
            else if (!File.Exists(markerPath))
            {
                needForce = true;
            }

            var gain = PerceptualGain(vol);
            var realGain = Math.Min(1.0, gain * 1.25);

            foreach (var kind in ValidKinds)
            {
                var chimePath = Path.Combine(_cacheDir, $"chime_{kind}.wav");
                if (needForce || !File.Exists(chimePath))
                    SynthesizeChime(chimePath, ChimeRecipes[kind], gain);

                var meowPath = Path.Combine(_cacheDir, $"meow_{kind}.wav");
                if (needForce || !File.Exists(meowPath))
                    SynthesizeMeow(meowPath, MeowRecipes[kind], gain);

                var realPath = Path.Combine(_cacheDir, $"real_cat_{kind}.wav");
                if (needForce || !File.Exists(realPath))
                {
                    var clip = RealCatClips[kind];
                    var srcPath = Path.Combine(_realCatsSrcDir, clip.FileName);
                    if (TryReadWavMonoSlice(srcPath, clip.StartSec, clip.EndSec, out var samples, out var sr))
                        WritePcm16Wav(realPath, samples, realGain, sr);
                    else
                        SynthesizeMeow(realPath, MeowRecipes[kind], gain);
                }

                var rawCustom = Path.Combine(_cacheDir, $"custom_raw_{kind}.wav");
                var bakedCustom = Path.Combine(_cacheDir, $"custom_{kind}.wav");
                if (File.Exists(rawCustom) && (needForce || !File.Exists(bakedCustom)))
                {
                    BakeCustom(kind, realGain);
                }
            }

            try
            {
                File.WriteAllText(markerPath, $"{vol.ToString("0.0000", CultureInfo.InvariantCulture)}|{AssetsRev}");
            }
            catch { }
            _bakedVolume = vol;
        }
    }

    public bool HasCustomWav(string kind) =>
        File.Exists(Path.Combine(_cacheDir, $"custom_{kind}.wav"));

    public void ImportCustomWav(string kind, string sourceWavPath)
    {
        if (!ValidKinds.Contains(kind)) throw new ArgumentException($"Unsupported kind: {kind}");
        if (!File.Exists(sourceWavPath)) throw new FileNotFoundException("找不到音频文件", sourceWavPath);
        if (!string.Equals(Path.GetExtension(sourceWavPath), ".wav", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("当前支持直接导入 .wav 音频文件（16-bit PCM WAV）。");

        lock (_bakeLock)
        {
            var rawCustom = Path.Combine(_cacheDir, $"custom_raw_{kind}.wav");
            File.Copy(sourceWavPath, rawCustom, overwrite: true);
            var realGain = Math.Min(1.0, PerceptualGain(_store.Current.SoundVolume) * 1.25);
            BakeCustom(kind, realGain);
        }
    }

    public bool ClearCustomWav(string kind)
    {
        lock (_bakeLock)
        {
            var removed = false;
            foreach (var name in new[] { $"custom_{kind}.wav", $"custom_raw_{kind}.wav" })
            {
                var p = Path.Combine(_cacheDir, name);
                if (File.Exists(p))
                {
                    try { File.Delete(p); removed = true; } catch { }
                }
            }
            return removed;
        }
    }

    public bool Play(string kind, bool ignoreCooldown = false, bool suppressByYield = false)
    {
        if (!ValidKinds.Contains(kind)) return false;
        if (_store.Current.SoundMuted || suppressByYield) return false;

        var now = Environment.TickCount64;
        if (!ignoreCooldown && _lastPlayedMs.TryGetValue(kind, out var last) && now - last < 3000)
            return false;

        var path = ResolvePlaybackPath(kind);
        if (path == null) return false;

        _lastPlayedMs[kind] = now;
        try
        {
            return PlaySound(path, IntPtr.Zero, SND_FILENAME | SND_ASYNC | SND_NODEFAULT);
        }
        catch
        {
            return false;
        }
    }

    private string? ResolvePlaybackPath(string kind)
    {
        var custom = Path.Combine(_cacheDir, $"custom_{kind}.wav");
        if (File.Exists(custom)) return custom;

        var style = ValidStyles.Contains(_store.Current.SoundStyle) ? _store.Current.SoundStyle : "real_cat";
        var styled = Path.Combine(_cacheDir, $"{style}_{kind}.wav");
        if (File.Exists(styled)) return styled;

        var fallback = Path.Combine(_cacheDir, $"chime_{kind}.wav");
        return File.Exists(fallback) ? fallback : null;
    }

    private void BakeCustom(string kind, double gain)
    {
        var raw = Path.Combine(_cacheDir, $"custom_raw_{kind}.wav");
        var dst = Path.Combine(_cacheDir, $"custom_{kind}.wav");
        if (TryReadWavMonoSlice(raw, 0.0, 20.0, out var samples, out var sr))
            WritePcm16Wav(dst, samples, gain, sr);
        else if (File.Exists(raw))
            File.Copy(raw, dst, overwrite: true);
    }

    private static void SynthesizeChime(string path, ChimeNote[] notes, double gain, int sampleRate = 22050)
    {
        var totalDur = notes.Max(n => n.Start + n.Dur) + 0.08;
        var buf = new double[(int)(totalDur * sampleRate)];
        foreach (var n in notes)
        {
            var s0 = (int)(n.Start * sampleRate);
            var nSamp = (int)(n.Dur * sampleRate);
            var attack = Math.Max(1, (int)(0.012 * sampleRate));
            for (var i = 0; i < nSamp; i++)
            {
                var idx = s0 + i;
                if (idx >= buf.Length) break;
                var t = i / (double)sampleRate;
                var env = Math.Min(1.0, i / (double)attack) * Math.Exp(-5.2 * (t / Math.Max(0.05, n.Dur)));
                var val = 0.72 * Math.Sin(2.0 * Math.PI * n.Freq * t)
                        + 0.22 * Math.Sin(2.0 * Math.PI * n.Freq * 2.0 * t)
                        + 0.06 * Math.Sin(2.0 * Math.PI * n.Freq * 3.0 * t);
                buf[idx] += val * env;
            }
        }
        WritePcm16Wav(path, buf, gain, sampleRate);
    }

    private static void SynthesizeMeow(string path, MeowSyllable[] syllables, double gain, int sampleRate = 22050)
    {
        var totalDur = syllables.Max(s => s.Start + s.Dur) + 0.06;
        var buf = new double[(int)(totalDur * sampleRate)];
        foreach (var syl in syllables)
        {
            var s0 = (int)(syl.Start * sampleRate);
            var nSamp = (int)(syl.Dur * sampleRate);
            var dur = Math.Max(0.05, syl.Dur);
            var phase = 0.0;
            for (var i = 0; i < nSamp; i++)
            {
                var idx = s0 + i;
                if (idx >= buf.Length) break;
                var u = i / (double)Math.Max(1, nSamp - 1);
                var f0 = syl.F0[^1].Hz;
                for (var j = 0; j < syl.F0.Length - 1; j++)
                {
                    var (u0, p0) = syl.F0[j];
                    var (u1, p1) = syl.F0[j + 1];
                    if (u0 <= u && u <= u1)
                    {
                        var k = (u - u0) / Math.Max(1e-6, u1 - u0);
                        f0 = p0 + (p1 - p0) * k;
                        break;
                    }
                }
                f0 += 9.0 * Math.Sin(2.0 * Math.PI * 6.5 * (u * dur)) * Math.Max(0.0, u - 0.3);

                double formantF, bwMul;
                if (u < 0.16)
                {
                    formantF = 650.0 + 900.0 * (u / 0.16);
                    bwMul = 0.45 + 0.55 * (u / 0.16);
                }
                else if (u < 0.65)
                {
                    var k = (u - 0.16) / 0.49;
                    formantF = 1550.0 - 450.0 * k;
                    bwMul = 1.0;
                }
                else
                {
                    var k = (u - 0.65) / 0.35;
                    formantF = 1100.0 - 380.0 * k;
                    bwMul = 1.0 - 0.35 * k;
                }

                var env = u < 0.14 ? Math.Sin(Math.PI * Math.Min(1.0, u / 0.14) * 0.5) : 1.0;
                if (u > 0.55)
                    env *= Math.Max(0.0, Math.Cos(Math.PI * 0.5 * ((u - 0.55) / 0.45)));

                phase += 2.0 * Math.PI * f0 / sampleRate;
                var sample = 0.0;
                for (var h = 1; h < 8; h++)
                {
                    var hf = f0 * h;
                    var diff = (hf - formantF) / (420.0 * bwMul);
                    var wForm = Math.Exp(-(diff * diff));
                    var weight = (h == 1 ? 0.45 : 0.0) + 0.85 * wForm / (1.0 + 0.22 * h);
                    sample += weight * Math.Sin(h * phase);
                }
                buf[idx] += sample * env;
            }
        }
        WritePcm16Wav(path, buf, gain, sampleRate);
    }

    private static bool TryReadWavMonoSlice(string path, double startSec, double endSec, out double[] samples, out int sampleRate)
    {
        samples = Array.Empty<double>();
        sampleRate = 22050;
        if (!File.Exists(path)) return false;

        try
        {
            using var fs = File.OpenRead(path);
            using var br = new BinaryReader(fs, Encoding.ASCII);
            if (new string(br.ReadChars(4)) != "RIFF") return false;
            br.ReadInt32(); // file size
            if (new string(br.ReadChars(4)) != "WAVE") return false;

            ushort audioFormat = 0, channels = 0, bitsPerSample = 0;
            int sr = 0;
            byte[]? dataBytes = null;

            while (fs.Position + 8 <= fs.Length)
            {
                var chunkId = new string(br.ReadChars(4));
                var chunkSize = br.ReadInt32();
                if (chunkSize < 0 || fs.Position + chunkSize > fs.Length) break;

                if (chunkId == "fmt " && chunkSize >= 16)
                {
                    audioFormat = br.ReadUInt16();
                    channels = br.ReadUInt16();
                    sr = br.ReadInt32();
                    br.ReadInt32(); // byteRate
                    br.ReadUInt16(); // blockAlign
                    bitsPerSample = br.ReadUInt16();
                    var remain = chunkSize - 16;
                    if (remain > 0) fs.Seek(remain, SeekOrigin.Current);
                }
                else if (chunkId == "data")
                {
                    dataBytes = br.ReadBytes(chunkSize);
                }
                else
                {
                    fs.Seek(chunkSize, SeekOrigin.Current);
                }

                if ((chunkSize & 1) == 1 && fs.Position < fs.Length)
                    fs.Seek(1, SeekOrigin.Current);
            }

            if (audioFormat != 1 || channels < 1 || sr <= 0 || dataBytes == null) return false;
            var bytesPerSample = bitsPerSample / 8;
            if (bytesPerSample is not (1 or 2)) return false;

            var frameBytes = channels * bytesPerSample;
            var totalFrames = dataBytes.Length / frameBytes;
            var f0 = Math.Clamp((int)(startSec * sr), 0, totalFrames);
            var f1 = Math.Clamp((int)(endSec * sr), f0, totalFrames);
            var count = f1 - f0;
            if (count <= (int)(0.05 * sr)) return false;

            var outSamples = new double[count];
            double mean = 0;
            for (var i = 0; i < count; i++)
            {
                var baseOff = (f0 + i) * frameBytes;
                double acc = 0;
                for (var c = 0; c < channels; c++)
                {
                    var off = baseOff + c * bytesPerSample;
                    if (bytesPerSample == 1)
                        acc += (dataBytes[off] - 128) / 128.0;
                    else
                        acc += BitConverter.ToInt16(dataBytes, off) / 32768.0;
                }
                var v = acc / channels;
                outSamples[i] = v;
                mean += v;
            }
            mean /= count;
            for (var i = 0; i < count; i++) outSamples[i] -= mean;

            var fade = Math.Min(count / 6, Math.Max(1, (int)(0.010 * sr)));
            for (var i = 0; i < fade; i++)
            {
                var k = i / (double)fade;
                outSamples[i] *= k;
                outSamples[count - 1 - i] *= k;
            }

            samples = outSamples;
            sampleRate = sr;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void WritePcm16Wav(string path, double[] samples, double gain, int sampleRate)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var peak = 1e-6;
        for (var i = 0; i < samples.Length; i++)
        {
            var a = Math.Abs(samples[i]);
            if (a > peak) peak = a;
        }
        var scale = gain / peak;
        var dataLen = samples.Length * 2;

        var tmp = path + ".tmp";
        using (var fs = File.Create(tmp))
        using (var bw = new BinaryWriter(fs, Encoding.ASCII))
        {
            bw.Write("RIFF".ToCharArray());
            bw.Write(36 + dataLen);
            bw.Write("WAVE".ToCharArray());
            bw.Write("fmt ".ToCharArray());
            bw.Write(16);
            bw.Write((short)1);               // PCM
            bw.Write((short)1);               // Mono
            bw.Write(sampleRate);
            bw.Write(sampleRate * 2);         // ByteRate
            bw.Write((short)2);               // BlockAlign
            bw.Write((short)16);              // BitsPerSample
            bw.Write("data".ToCharArray());
            bw.Write(dataLen);

            for (var i = 0; i < samples.Length; i++)
            {
                var clamped = Math.Clamp(samples[i] * scale, -1.0, 1.0);
                bw.Write((short)Math.Round(clamped * 32767.0));
            }
        }
        File.Move(tmp, path, overwrite: true);
    }
}
