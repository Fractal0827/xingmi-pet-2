param(
    [string]$PetExe = ""
)

$ErrorActionPreference = "Continue"
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkgRoot = Split-Path -Parent $scriptDir
if ([string]::IsNullOrWhiteSpace($PetExe)) {
    $cand1 = Join-Path $pkgRoot "XingmiPet.exe"
    $cand2 = Join-Path (Split-Path -Parent $pkgRoot) "XingmiPet.exe"
    $PetExe = if (Test-Path $cand1) { $cand1 } elseif (Test-Path $cand2) { $cand2 } else { $cand1 }
}
if (Test-Path $PetExe) {
    $PetExe = (Resolve-Path $PetExe).Path
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   星米桌宠 2.0 — 一键环境配置与 Antigravity 插件安装" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  桌宠路径: $PetExe" -ForegroundColor Gray
Write-Host ""

$hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
$warnings = New-Object System.Collections.Generic.List[string]

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machinePath;$userPath"
}

function Get-WebView2Version {
    $keys = @(
        "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
        "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
        "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    )
    foreach ($k in $keys) {
        if (Test-Path $k) {
            try {
                $pv = (Get-ItemProperty -Path $k -Name pv -ErrorAction SilentlyContinue).pv
                if (-not [string]::IsNullOrWhiteSpace($pv) -and $pv -ne "0.0.0.0") {
                    return $pv
                }
            } catch {}
        }
    }
    return $null
}

function Find-SystemNode {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $cands = @(
        "$env:ProgramFiles\nodejs\node.exe",
        "${env:ProgramFiles(x86)}\nodejs\node.exe",
        "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
    )
    foreach ($c in $cands) {
        if (Test-Path $c) { return $c }
    }
    return $null
}

function Test-DotNet8DesktopRuntime {
    $sharedDir = Join-Path $env:ProgramFiles "dotnet\shared\Microsoft.WindowsDesktop.App"
    if (Test-Path -LiteralPath $sharedDir) {
        $v8 = Get-ChildItem -LiteralPath $sharedDir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "8.*" }
        if ($v8) { return $true }
    }
    $dotnetExe = $null
    $cmd = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($cmd) { $dotnetExe = $cmd.Source }
    elseif (Test-Path "$env:ProgramFiles\dotnet\dotnet.exe") { $dotnetExe = "$env:ProgramFiles\dotnet\dotnet.exe" }
    if ($dotnetExe) {
        try {
            $rts = & $dotnetExe --list-runtimes 2>$null
            if ($rts -match "Microsoft\.WindowsDesktop\.App 8\.") { return $true }
        } catch {}
    }
    return $false
}

# ------------------------------------------------------------
# [1/4] 检查 .NET 8 桌面运行时
# ------------------------------------------------------------
Write-Host "[1/4] 检查 .NET 8 桌面运行时..." -ForegroundColor White
$exeDir = Split-Path -Parent $PetExe
$isSelfContained = (Test-Path (Join-Path $exeDir "coreclr.dll")) `
                -or (Test-Path (Join-Path $exeDir "PresentationNative_cor3.dll")) `
                -or ((Test-Path $PetExe) -and (Get-Item $PetExe).Length -gt 20MB)
if ($isSelfContained) {
    Write-Host "  [OK] 当前为独立完整版（已内置 .NET 8 运行时），无需额外安装。" -ForegroundColor Green
} else {
    $hasDotNet8 = Test-DotNet8DesktopRuntime
    if ($hasDotNet8) {
        Write-Host "  [OK] 已检测到 .NET 8 Windows Desktop Runtime。" -ForegroundColor Green
    } else {
        Write-Host "  [..] 未检测到 .NET 8 桌面运行时，正在尝试自动安装..." -ForegroundColor Yellow
        $installedDotNet = $false
        if ($hasWinget) {
            & winget install --id Microsoft.DotNet.DesktopRuntime.8 -e --silent --accept-package-agreements --accept-source-agreements
            if ($LASTEXITCODE -eq 0) {
                Refresh-SessionPath
                if (Test-DotNet8DesktopRuntime) { $installedDotNet = $true }
            }
        }
        if (-not $installedDotNet) {
            try {
                $dlDotNet = Join-Path $env:TEMP "windowsdesktop-runtime-8-win-x64.exe"
                Write-Host "  [..] 正在从微软官方直链下载 .NET 8 Windows Desktop Runtime (x64)..." -ForegroundColor Gray
                Invoke-WebRequest -Uri "https://aka.ms/dotnet/8.0/windowsdesktop-runtime-win-x64.exe" -OutFile $dlDotNet -UseBasicParsing -TimeoutSec 120
                Write-Host "  [..] 下载完成，正在启动微软官方安装程序（如弹出权限确认请点击「是」）..." -ForegroundColor Gray
                Start-Process -FilePath $dlDotNet -ArgumentList "/install /passive /norestart" -Wait
                Remove-Item -Force $dlDotNet -ErrorAction SilentlyContinue
                Refresh-SessionPath
                if (Test-DotNet8DesktopRuntime) { $installedDotNet = $true }
            } catch {
                Write-Host "  [WARN] 官方直链自动下载/安装异常：$($_.Exception.Message)" -ForegroundColor Yellow
            }
        }
        if ($installedDotNet) {
            Write-Host "  [OK] .NET 8 桌面运行时安装完成！" -ForegroundColor Green
        } else {
            $msg = "未能自动安装 .NET 8 桌面运行时，请手动下载安装：https://aka.ms/dotnet/8.0/windowsdesktop-runtime-win-x64.exe"
            Write-Host "  [WARN] $msg" -ForegroundColor Yellow
            $warnings.Add($msg)
        }
    }
}

# ------------------------------------------------------------
# [2/4] 检查 Microsoft Edge WebView2 运行时
# ------------------------------------------------------------
Write-Host "[2/4] 检查 Edge WebView2 运行时..." -ForegroundColor White
$wvVer = Get-WebView2Version
if ($wvVer) {
    Write-Host "  [OK] Edge WebView2 已就绪 (版本 $wvVer)。" -ForegroundColor Green
} else {
    Write-Host "  [..] 未检测到 Edge WebView2，正在尝试自动安装..." -ForegroundColor Yellow
    $installedWv = $false
    if ($hasWinget) {
        & winget install --id Microsoft.EdgeWebView2Runtime -e --silent --accept-package-agreements --accept-source-agreements
        if ($LASTEXITCODE -eq 0 -or (Get-WebView2Version)) {
            $installedWv = $true
        }
    }
    if (-not $installedWv) {
        try {
            $dlPath = Join-Path $env:TEMP "MicrosoftEdgeWebview2Setup.exe"
            Write-Host "  [..] 正在从微软官网下载 Evergreen WebView2 引导器..." -ForegroundColor Gray
            Invoke-WebRequest -Uri "https://go.microsoft.com/fwlink/p/?LinkId=2124703" -OutFile $dlPath -UseBasicParsing -TimeoutSec 30
            Start-Process -FilePath $dlPath -ArgumentList "/silent /install" -Wait
            Remove-Item -Force $dlPath -ErrorAction SilentlyContinue
            if (Get-WebView2Version) { $installedWv = $true }
        } catch {}
    }
    $wvVer2 = Get-WebView2Version
    if ($installedWv -or $wvVer2) {
        Write-Host "  [OK] Edge WebView2 安装成功 (版本 $wvVer2)。" -ForegroundColor Green
    } else {
        $msg = "未能自动安装 Edge WebView2，请手动安装：https://developer.microsoft.com/microsoft-edge/webview2/"
        Write-Host "  [WARN] $msg" -ForegroundColor Yellow
        $warnings.Add($msg)
    }
}

# ------------------------------------------------------------
# [3/4] 检查并适配 Node.js 环境（供 Antigravity Sidecar 与 Hook 使用）
# ------------------------------------------------------------
Write-Host "[3/4] 检查并适配 Node.js 运行环境..." -ForegroundColor White
$sysNode = Find-SystemNode
$agyNode = Join-Path $env:APPDATA "Antigravity\bin\agy-node.cmd"
$hasAgyNode = Test-Path $agyNode

if ($sysNode) {
    $nodeVer = ""
    try { $nodeVer = (& $sysNode -v 2>$null).Trim() } catch {}
    Write-Host "  [OK] 已检测到系统 Node.js ($nodeVer): $sysNode" -ForegroundColor Green
} elseif ($hasAgyNode) {
    $agyNodeVer = ""
    try { $agyNodeVer = (& $agyNode -v 2>$null).Trim() } catch {}
    Write-Host "  [OK] 未装系统 Node.js，但已自动适配 Antigravity 内置 Node ($agyNodeVer)！" -ForegroundColor Green
    Write-Host "       Sidecar 桥接与会话 Hook 均已直连内置 Node，无需额外安装系统 Node。" -ForegroundColor Gray
} else {
    Write-Host "  [..] 未检测到系统 Node.js 或 Antigravity 内置 Node，正在尝试自动安装 Node.js LTS..." -ForegroundColor Yellow
    $installedNode = $false
    if ($hasWinget) {
        & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
        if ($LASTEXITCODE -eq 0) {
            Refresh-SessionPath
            if (Find-SystemNode) { $installedNode = $true }
        }
    }
    if ($installedNode) {
        $nv = (& (Find-SystemNode) -v 2>$null).Trim()
        Write-Host "  [OK] Node.js LTS 安装成功 ($nv)。" -ForegroundColor Green
    } else {
        $msg = "暂未检测到 Node.js（若已安装 Antigravity，重启后仍会自动使用其内置 Node；也可按需前往 https://nodejs.org/ 安装 LTS）。"
        Write-Host "  [WARN] $msg" -ForegroundColor Yellow
        $warnings.Add($msg)
    }
}

# ------------------------------------------------------------
# [4/4] 写入 Antigravity 原生遥测桥接插件 (xingmi-pet-bridge)
# ------------------------------------------------------------
Write-Host "[4/4] 安装/更新 Antigravity 原生桥接插件..." -ForegroundColor White
$hasAgyDir = (Test-Path (Join-Path $env:USERPROFILE ".gemini")) -or (Test-Path (Join-Path $env:APPDATA "Antigravity"))
if (-not $hasAgyDir) {
    Write-Host "  [提示] 暂未检测到本机 Antigravity 目录，仍会提前把插件预置到 ~/.gemini/config/plugins/xingmi-pet-bridge。" -ForegroundColor Gray
}

$installer = Join-Path $scriptDir "install_plugin.ps1"
try {
    & $installer -PetExe $PetExe
    if ($LASTEXITCODE -ne 0) {
        throw "install_plugin.ps1 exited with code $LASTEXITCODE"
    }
    Write-Host "  [OK] Antigravity 桥接插件写入与校验完成！" -ForegroundColor Green
} catch {
    $msg = "写入 Antigravity 插件失败：$($_.Exception.Message)"
    Write-Host "  [ERR] $msg" -ForegroundColor Red
    $warnings.Add($msg)
}

# ------------------------------------------------------------
# 总结输出
# ------------------------------------------------------------
Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
if ($warnings.Count -eq 0) {
    Write-Host "  全部配置完成！可以愉快使用星米桌宠 2.0 啦~" -ForegroundColor Green
} else {
    Write-Host "  配置已完成，但有以下提示项需留意：" -ForegroundColor Yellow
    foreach ($w in $warnings) {
        Write-Host "   - $w" -ForegroundColor Yellow
    }
}
Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "  1. 使用 Antigravity：重启 Antigravity 即刻激活遥测桥接并自动拉起星米。" -ForegroundColor White
Write-Host "  2. 独立直接体验    ：双击根目录里的 XingmiPet.exe 即可直接启动。" -ForegroundColor White
Write-Host "  3. 长测日志反馈    ：如遇异常双击 打开日志目录.bat 打包日志发回即可。" -ForegroundColor White
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""