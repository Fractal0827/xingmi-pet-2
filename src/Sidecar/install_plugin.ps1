param(
    [string]$PetExe = ""
)

$ErrorActionPreference = "Stop"

$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projRoot = Split-Path -Parent (Split-Path -Parent $srcDir)
$targetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\xingmi-pet-bridge"

if ([string]::IsNullOrWhiteSpace($PetExe)) {
    $candidates = @(
        (Join-Path $projRoot "src\XingmiPet\bin\Release\net8.0-windows\XingmiPet.exe"),
        (Join-Path $projRoot "src\XingmiPet\bin\Debug\net8.0-windows\XingmiPet.exe"),
        (Join-Path (Split-Path -Parent $srcDir) "XingmiPet.exe")
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) {
            $PetExe = (Resolve-Path $c).Path
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($PetExe)) {
        $PetExe = $candidates[1]
    }
}

Write-Host "[Xingmi Bridge] Installing Antigravity native plugin..." -ForegroundColor Cyan
Write-Host "  Source : $srcDir"
Write-Host "  Target : $targetDir"
Write-Host "  PetExe : $PetExe"

New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $targetDir "hooks") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $targetDir "sidecars\xingmi-bridge") | Out-Null

Copy-Item -Force (Join-Path $srcDir "plugin.json") (Join-Path $targetDir "plugin.json")
Copy-Item -Force (Join-Path $srcDir "hooks.json") (Join-Path $targetDir "hooks.json")
Copy-Item -Force (Join-Path $srcDir "pricing.json") (Join-Path $targetDir "pricing.json")
Copy-Item -Force (Join-Path $srcDir "hooks\track_session.mjs") (Join-Path $targetDir "hooks\track_session.mjs")
if (Test-Path (Join-Path $srcDir "hooks\run_hook.cmd")) {
    Copy-Item -Force (Join-Path $srcDir "hooks\run_hook.cmd") (Join-Path $targetDir "hooks\run_hook.cmd")
}
Copy-Item -Force (Join-Path $srcDir "sidecars\xingmi-bridge\sidecar.json") (Join-Path $targetDir "sidecars\xingmi-bridge\sidecar.json")
Copy-Item -Force (Join-Path $srcDir "sidecars\xingmi-bridge\main.mjs") (Join-Path $targetDir "sidecars\xingmi-bridge\main.mjs")

# Write .pet_exe as UTF-8 without BOM so Node.js readFileSync().trim() gets a clean path
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $targetDir ".pet_exe"), $PetExe, $utf8NoBom)

# Resolve Node.js runtime: system PATH -> standard Program Files -> Antigravity built-in agy-node.cmd
$nodeRunner = $null
$nodeLabel = ""
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    $nodeRunner = $nodeCmd.Source
    $nodeLabel = "system node"
} elseif (Test-Path "$env:ProgramFiles\nodejs\node.exe") {
    $nodeRunner = "$env:ProgramFiles\nodejs\node.exe"
    $nodeLabel = "Program Files node"
} elseif (Test-Path "$env:APPDATA\Antigravity\bin\agy-node.cmd") {
    $nodeRunner = "$env:APPDATA\Antigravity\bin\agy-node.cmd"
    $nodeLabel = "Antigravity built-in agy-node"
}

if ($nodeRunner) {
    & $nodeRunner --check (Join-Path $targetDir "hooks\track_session.mjs")
    if ($LASTEXITCODE -ne 0) { throw "Syntax check failed for track_session.mjs" }
    & $nodeRunner --check (Join-Path $targetDir "sidecars\xingmi-bridge\main.mjs")
    if ($LASTEXITCODE -ne 0) { throw "Syntax check failed for main.mjs" }
    Write-Host "[Xingmi Bridge] Syntax check passed via $nodeLabel!" -ForegroundColor Green

    # Seed offline history immediately so Dashboard Page 2 is populated right away
    try {
        & $nodeRunner (Join-Path $targetDir "sidecars\xingmi-bridge\main.mjs") --once
        Write-Host "[Xingmi Bridge] Initial history cache seeded." -ForegroundColor Green
    } catch {
        Write-Host "[Xingmi Bridge] Initial offline seed skipped: $($_.Exception.Message)" -ForegroundColor Yellow
    }
} else {
    Write-Host "[Xingmi Bridge] Note: Neither system Node.js nor agy-node.cmd was found yet; plugin files were installed cleanly." -ForegroundColor Yellow
}

Write-Host "[Xingmi Bridge] Installed successfully! Reload/restart Antigravity to activate live Sidecar RPC." -ForegroundColor Green
