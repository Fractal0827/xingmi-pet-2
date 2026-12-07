param(
    [ValidateSet("All", "Standalone", "Portable")]
    [string]$Variant = "All",
    [string]$Version = "",
    [switch]$PublicRelease,
    [switch]$NoZip
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$csproj = Join-Path $repoRoot "src\XingmiPet\XingmiPet.csproj"
$skinsSrc = Join-Path $repoRoot "assets\skins"
$distRoot = Join-Path $repoRoot "dist"

if (-not (Test-Path -LiteralPath $csproj)) {
    throw "Project file not found: $csproj"
}

if ([string]::IsNullOrWhiteSpace($Version)) {
    [xml]$projXml = Get-Content -LiteralPath $csproj -Raw -Encoding UTF8
    $Version = ($projXml.Project.PropertyGroup.Version | Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($Version)) {
        $Version = "2.0.0"
    }
}
$Version = $Version.Trim().TrimStart('v', 'V')

$prefix = if ($PublicRelease) { "JimiPet" } else { "XingmiPet" }

function Stop-PetInTargetDir {
    param([string]$TargetDir)
    $norm = [System.IO.Path]::GetFullPath($TargetDir).TrimEnd('\') + "\"
    $procs = Get-Process XingmiPet -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        try {
            $exePath = $p.Path
            if ($exePath -and $exePath.StartsWith($norm, [System.StringComparison]::OrdinalIgnoreCase)) {
                Write-Host "  [Info] Stopping running XingmiPet inside output dir (PID $($p.Id))..." -ForegroundColor Yellow
                Stop-Process -Id $p.Id -Force
                Start-Sleep -Milliseconds 300
            }
        } catch {}
    }
}

function Copy-FilteredDirectory {
    param(
        [string]$SrcDir,
        [string]$DstDir,
        [string[]]$ExcludeFiles = @("preview.html", ".pet_exe", "*.log", "*.tmp", "Thumbs.db", "desktop.ini", ".DS_Store"),
        [string[]]$ExcludeDirs = @("node_modules", "sidecar_data", ".git")
    )

    New-Item -ItemType Directory -Force -Path $DstDir | Out-Null
    $srcFull = (Resolve-Path -LiteralPath $SrcDir).Path.TrimEnd('\', '/')

    $excludeDirSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($d in $ExcludeDirs) { [void]$excludeDirSet.Add($d) }

    $stack = New-Object System.Collections.Stack
    $stack.Push($srcFull)

    while ($stack.Count -gt 0) {
        $cur = $stack.Pop()
        $rel = if ($cur.Length -eq $srcFull.Length) { "" } else { $cur.Substring($srcFull.Length + 1) }

        foreach ($sub in (Get-ChildItem -LiteralPath $cur -Directory -Force)) {
            if ($excludeDirSet.Contains($sub.Name)) { continue }
            $stack.Push($sub.FullName)
        }

        foreach ($f in (Get-ChildItem -LiteralPath $cur -File -Force)) {
            $skip = $false
            foreach ($pat in $ExcludeFiles) {
                if ($f.Name -like $pat) { $skip = $true; break }
            }
            if ($skip) { continue }

            $dstPath = if ([string]::IsNullOrEmpty($rel)) {
                Join-Path $DstDir $f.Name
            } else {
                Join-Path (Join-Path $DstDir $rel) $f.Name
            }
            $dstParent = Split-Path -Parent $dstPath
            if (-not (Test-Path -LiteralPath $dstParent)) {
                New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
            }
            [System.IO.File]::Copy($f.FullName, $dstPath, $true)
        }
    }
}

function Build-Variant {
    param([bool]$SelfContained)

    $tag = if ($SelfContained) { "standalone" } else { "portable" }
    $modeLabel = if ($SelfContained) { "Self-Contained Single-File (Zero .NET Prereq)" } else { "Framework-Dependent Single-File (.NET 8 Runtime, Lightweight)" }
    $folderName = "${prefix}-v${Version}-win-x64-${tag}"
    $distDir = Join-Path $distRoot $folderName

    Write-Host ""
    Write-Host "[Package] Building $folderName ($modeLabel)..." -ForegroundColor Cyan

    Stop-PetInTargetDir -TargetDir $distDir

    if (Test-Path -LiteralPath $distDir) {
        Remove-Item -LiteralPath $distDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $distDir | Out-Null

    $scArg = if ($SelfContained) { "true" } else { "false" }
    $publishArgs = @(
        "publish", $csproj,
        "-c", "Release",
        "-r", "win-x64",
        "--self-contained", $scArg,
        "-p:Version=$Version",
        "-p:SatelliteResourceLanguages=zh-Hans",
        "-p:DebugType=None",
        "-p:DebugSymbols=false",
        "-p:PublishSingleFile=true",
        "-p:IncludeNativeLibrariesForSelfExtract=true",
        "-o", $distDir,
        "--nologo"
    )
    if ($SelfContained) {
        $publishArgs += "-p:EnableCompressionInSingleFile=true"
    }

    & dotnet @publishArgs
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed for $tag with exit code $LASTEXITCODE"
    }

    # Strip unneeded XML docs & crash-dump helper
    Get-ChildItem -LiteralPath $distDir -File -Filter "*.xml" | Remove-Item -Force -ErrorAction SilentlyContinue
    $createDump = Join-Path $distDir "createdump.exe"
    if (Test-Path -LiteralPath $createDump) {
        Remove-Item -LiteralPath $createDump -Force -ErrorAction SilentlyContinue
    }

    # Keep root ultra-clean (5 items only) for BOTH portable & standalone by tucking Assets/Web/Sidecar/Notices under data\
    $resRoot = Join-Path $distDir "data"
    $resRelPrefix = "data\"
    New-Item -ItemType Directory -Force -Path $resRoot | Out-Null
    foreach ($sub in @("Assets", "Web")) {
        $srcSub = Join-Path $distDir $sub
        if (Test-Path -LiteralPath $srcSub) {
            Move-Item -LiteralPath $srcSub -Destination (Join-Path $resRoot $sub) -Force
        }
    }

    # Ensure & verify static Assets
    $srcAssetsDir = Join-Path $repoRoot "src\XingmiPet\Assets"
    $dstAssetsDir = Join-Path $resRoot "Assets"
    Copy-FilteredDirectory -SrcDir $srcAssetsDir -DstDir $dstAssetsDir
    foreach ($reqAsset in @(
        "app_icon.ico",
        "tray_icon.ico",
        "Sounds\real_cats\cat_2.wav",
        "Sounds\real_cats\cat_5.wav",
        "Sounds\real_cats\cat_6.wav",
        "Sounds\real_cats\cat_baby_cheer.wav"
    )) {
        if (-not (Test-Path -LiteralPath (Join-Path $dstAssetsDir $reqAsset))) {
            throw "Required static asset missing: $reqAsset"
        }
    }

    # Bundle finalized skin packs from assets\skins\
    $skinsDst = Join-Path $resRoot "Assets\Skins"
    New-Item -ItemType Directory -Force -Path $skinsDst | Out-Null
    $bundledSkinCount = 0
    if (Test-Path -LiteralPath $skinsSrc) {
        foreach ($skinDir in (Get-ChildItem -LiteralPath $skinsSrc -Directory)) {
            if (Test-Path -LiteralPath (Join-Path $skinDir.FullName "manifest.json")) {
                Write-Host "  + Bundling skin: $($skinDir.Name)" -ForegroundColor Gray
                Copy-FilteredDirectory -SrcDir $skinDir.FullName -DstDir (Join-Path $skinsDst $skinDir.Name)
                $bundledSkinCount++
            }
        }
    }
    if ($bundledSkinCount -eq 0) {
        throw "No finalized skin packs found in $skinsSrc!"
    }

    # Bundle Antigravity Sidecar bridge & installer
    $sidecarDst = Join-Path $resRoot "Sidecar"
    Copy-FilteredDirectory -SrcDir (Join-Path $repoRoot "src\Sidecar") -DstDir $sidecarDst

    # Bundle LICENSE & attribution notices
    foreach ($doc in @("LICENSE", "致谢与开源声明.md", "THIRD_PARTY_NOTICES.md")) {
        $srcDoc = Join-Path $repoRoot $doc
        if (Test-Path -LiteralPath $srcDoc) {
            Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $resRoot $doc) -Force
        }
    }

    # Generate pure-ASCII CRLF launchers at package root
    $ascii = [System.Text.Encoding]::ASCII
    $setupBat = "@echo off`r`nsetlocal`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0${resRelPrefix}Sidecar\setup_and_install.ps1`" -PetExe `"%~dp0XingmiPet.exe`"`r`npause`r`n"
    [System.IO.File]::WriteAllText((Join-Path $distDir "首次配置环境与AGY插件.bat"), $setupBat, $ascii)

    $logBat = "@echo off`r`nsetlocal`r`nif not exist `"%LOCALAPPDATA%\XingmiPet2`" mkdir `"%LOCALAPPDATA%\XingmiPet2`"`r`nexplorer `"%LOCALAPPDATA%\XingmiPet2`"`r`n"
    [System.IO.File]::WriteAllText((Join-Path $distDir "打开日志目录.bat"), $logBat, $ascii)

    $skinsHint = "${resRelPrefix}Assets\Skins\"
    $brand = if ($PublicRelease) { "兜帽基米 2.0 (v$Version 公开版)" } else { "星米桌宠 2.0 (v$Version)" }
    $envNote = if ($SelfContained) {
        "   - 已内置 .NET 8 运行时，无需安装额外依赖，解压即可运行"
    } else {
        "   - .NET 8.0 Windows Desktop Runtime（运行 首次配置环境与AGY插件.bat 可自动检测安装）"
    }
    $readme = @"
$brand — Windows 绿色便携发布包

1. 环境要求
   - Windows 10 / 11 (x64)
$envNote
   - Microsoft Edge WebView2 Runtime（Win11/Win10 默认已内置；缺失时 首次配置环境与AGY插件.bat 会自动补装）
   - Node.js：已自动兼容系统 Node.js 与 Antigravity 内置 Node（agy-node），未装 Node 也能运行 Antigravity 插件

2. 首次使用（推荐两步到位）
   - 第 1 步：完整解压压缩包到任意文件夹（不要在压缩包预览里直接双击）。
   - 第 2 步：双击 首次配置环境与AGY插件.bat 一键检查/补齐必须环境，并自动写入 Antigravity 桥接插件。
   - 使用 Antigravity：配置完成后重启 Antigravity 即可自动拉起桌宠并接入实时工作态与双面看板。
   - 不装 Antigravity 也可独立运行：直接双击根目录的 XingmiPet.exe 即可无黑窗启动。

3. 常用操作
   - 单击头顶：摸头；三连戳身体：炸毛生气；悬停滚轮：无抖缩放。
   - 双击猫猫：弹出双面数据看板（点击空白处切换 实时页 <-> 历史热力图页）。
   - 拎起拖拽：支持 144Hz 单摆物理、爬窗跟随与自由落体（默认全屏重力吸附，控制台可切随处微落转椅模式）。
   - 左键托盘图标 / 右键猫猫：打开控制台（28 动作测试台、音效与自定义 WAV、落点与多皮肤切换、随 Antigravity 自动退场）。
   - 右键退出：触发魔术星空布退场动画（连点两次退出直接秒退）。

4. 问题排查与日志反馈
   - 如运行中遇到异常、卡顿或崩溃，双击 打开日志目录.bat 打开日志目录，
     将其中的 runtime.log 与 crash.log（若有）提交反馈即可定位。

5. 扩展多皮肤
   - 将包含 manifest.json 的新皮肤包文件夹直接放入 $skinsHint 目录下即可在控制台一键热切换。
"@
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $distDir "使用说明.txt"), ($readme -replace "`r?`n", "`r`n"), $utf8NoBom)

    $dirMB = [Math]::Round(((Get-ChildItem -LiteralPath $distDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 2)
    Write-Host "[Package] Folder Ready: $distDir ($dirMB MB)" -ForegroundColor Green

    $zipPath = $null
    if (-not $NoZip) {
        # Fixed version-free ZIP filename so GitHub's /releases/latest/download/<file> permanent links never break!
        $zipName = "${prefix}-win-x64-${tag}.zip"
        $zipPath = Join-Path $distRoot $zipName
        if (Test-Path -LiteralPath $zipPath) {
            Remove-Item -LiteralPath $zipPath -Force
        }
        Write-Host "[Package] Creating UTF-8 ZIP: $zipPath ..." -ForegroundColor Cyan
        [System.IO.Compression.ZipFile]::CreateFromDirectory(
            $distDir,
            $zipPath,
            [System.IO.Compression.CompressionLevel]::Optimal,
            $true,
            [System.Text.Encoding]::UTF8
        )
        $zipMB = [Math]::Round(((Get-Item -LiteralPath $zipPath).Length / 1MB), 2)
        Write-Host "[Package] ZIP Ready   : $zipPath ($zipMB MB)" -ForegroundColor Green
    }

    return [pscustomobject]@{
        Variant = $tag
        Dir     = $distDir
        Zip     = $zipPath
    }
}

New-Item -ItemType Directory -Force -Path $distRoot | Out-Null

$built = @()
if ($Variant -in @("All", "Portable")) {
    $built += Build-Variant -SelfContained $false
}
if ($Variant -in @("All", "Standalone")) {
    $built += Build-Variant -SelfContained $true
}

if (-not $NoZip) {
    $checksumLines = New-Object System.Collections.Generic.List[string]
    foreach ($item in $built) {
        if ($item.Zip -and (Test-Path -LiteralPath $item.Zip)) {
            $hash = (Get-FileHash -LiteralPath $item.Zip -Algorithm SHA256).Hash.ToLowerInvariant()
            $name = Split-Path -Leaf $item.Zip
            $checksumLines.Add("$hash  $name")
        }
    }
    $sumFile = Join-Path $distRoot "SHA256SUMS.txt"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($sumFile, (($checksumLines -join "`n") + "`n"), $utf8NoBom)
    Write-Host ""
    Write-Host "[Package] Checksums written to: $sumFile" -ForegroundColor Green
    foreach ($line in $checksumLines) {
        Write-Host "  $line" -ForegroundColor Gray
    }
}

Write-Host ""
Write-Host "[Package] All requested targets completed!" -ForegroundColor Green
