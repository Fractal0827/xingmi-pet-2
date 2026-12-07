param(
    [string]$SourceProgDir = $env:XINGMI_SRC_PROG,
    [string]$SourceSkinsDir = $env:XINGMI_SRC_SKINS,
    [string]$SourceToolFile = $env:XINGMI_SRC_TOOL,
    [switch]$AuditOnly
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

function Sync-DirectoryMirror {
    param(
        [Parameter(Mandatory = $true)][string]$SrcDir,
        [Parameter(Mandatory = $true)][string]$DstDir,
        [string[]]$ExcludeDirNames = @(),
        [string[]]$ExcludeFilePatterns = @()
    )

    if (-not (Test-Path -LiteralPath $SrcDir)) {
        throw "Source directory does not exist: $SrcDir"
    }
    New-Item -ItemType Directory -Force -Path $DstDir | Out-Null

    $srcFull = (Resolve-Path -LiteralPath $SrcDir).Path.TrimEnd('\', '/')
    $dstFull = (Resolve-Path -LiteralPath $DstDir).Path.TrimEnd('\', '/')

    $excludeDirSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($d in $ExcludeDirNames) { [void]$excludeDirSet.Add($d) }

    $expectedRelFiles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $copiedCount = 0
    $skippedCount = 0

    $stack = New-Object System.Collections.Stack
    $stack.Push($srcFull)

    while ($stack.Count -gt 0) {
        $curDir = $stack.Pop()
        $relDir = if ($curDir.Length -eq $srcFull.Length) { "" } else { $curDir.Substring($srcFull.Length + 1) }

        foreach ($sub in (Get-ChildItem -LiteralPath $curDir -Directory -Force)) {
            if ($excludeDirSet.Contains($sub.Name)) { continue }
            $stack.Push($sub.FullName)
        }

        foreach ($file in (Get-ChildItem -LiteralPath $curDir -File -Force)) {
            $isExcluded = $false
            foreach ($pat in $ExcludeFilePatterns) {
                if ($file.Name -like $pat) { $isExcluded = $true; break }
            }
            if ($isExcluded) { continue }

            $relPath = if ([string]::IsNullOrEmpty($relDir)) { $file.Name } else { Join-Path $relDir $file.Name }
            [void]$expectedRelFiles.Add($relPath)

            $dstPath = Join-Path $dstFull $relPath
            $dstParent = Split-Path -Parent $dstPath
            if (-not (Test-Path -LiteralPath $dstParent)) {
                New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
            }

            $needCopy = $true
            if (Test-Path -LiteralPath $dstPath) {
                $dstInfo = Get-Item -LiteralPath $dstPath
                if ($dstInfo.Length -eq $file.Length -and $dstInfo.LastWriteTimeUtc -eq $file.LastWriteTimeUtc) {
                    $needCopy = $false
                }
            }

            if ($needCopy) {
                [System.IO.File]::Copy($file.FullName, $dstPath, $true)
                [System.IO.File]::SetLastWriteTimeUtc($dstPath, $file.LastWriteTimeUtc)
                $copiedCount++
            } else {
                $skippedCount++
            }
        }
    }

    # Remove stale files no longer present in source
    $removedFiles = 0
    foreach ($existing in (Get-ChildItem -LiteralPath $dstFull -Recurse -File -Force)) {
        $rel = $existing.FullName.Substring($dstFull.Length + 1)
        if (-not $expectedRelFiles.Contains($rel)) {
            Remove-Item -LiteralPath $existing.FullName -Force
            $removedFiles++
        }
    }

    # Remove empty directories left behind
    $dirs = Get-ChildItem -LiteralPath $dstFull -Recurse -Directory -Force | Sort-Object { $_.FullName.Length } -Descending
    foreach ($d in $dirs) {
        if ((Get-ChildItem -LiteralPath $d.FullName -Force).Count -eq 0) {
            Remove-Item -LiteralPath $d.FullName -Force
        }
    }

    return [pscustomobject]@{
        Total   = $expectedRelFiles.Count
        Copied  = $copiedCount
        Skipped = $skippedCount
        Removed = $removedFiles
    }
}

function Sanitize-AssetResolver {
    param([string]$FilePath)

    if (-not (Test-Path -LiteralPath $FilePath)) {
        throw "AssetResolver.cs not found at: $FilePath"
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $content = [System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)

    $pattern = '(?s)[ \t]*// Walk upward to locate[^\r\n]*\r?\n.*?if \(Directory\.Exists\(knownDevPath\)\)\r?\n[ \t]*return knownDevPath;'
    $replacement = @'
        // Walk upward to locate repo-bundled assets/skins during development (dotnet run)
        var probe = new DirectoryInfo(baseDir);
        while (probe != null)
        {
            var repoAssets = Path.Combine(probe.FullName, "assets", "skins");
            if (Directory.Exists(repoAssets) && HasAnySkin(repoAssets))
                return repoAssets;
            probe = probe.Parent;
        }
'@

    if ($content -match $pattern) {
        $newline = if ($content.Contains("`r`n")) { "`r`n" } else { "`n" }
        $normalizedReplacement = ($replacement -replace "`r?`n", $newline).TrimEnd("`r", "`n")
        $updated = [System.Text.RegularExpressions.Regex]::Replace($content, $pattern, $normalizedReplacement, 1)
        [System.IO.File]::WriteAllText($FilePath, $updated, $utf8NoBom)
        Write-Host "  [Sanitize] Stripped local dev path from src\XingmiPet\Shell\AssetResolver.cs" -ForegroundColor Green
    } elseif ($content -match 'assets", "skins"') {
        Write-Host "  [Sanitize] AssetResolver.cs already clean." -ForegroundColor Gray
    } else {
        throw "AssetResolver.cs structure changed unexpectedly; refusing to continue without verifying personal path removal."
    }
}

function Set-PublicSkinDisplayName {
    param([string]$ConsoleJsPath)

    if (-not (Test-Path -LiteralPath $ConsoleJsPath)) {
        throw "console.js not found at: $ConsoleJsPath"
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $content = [System.IO.File]::ReadAllText($ConsoleJsPath, [System.Text.Encoding]::UTF8)

    if ($content.Contains('${s.displayNamePublic || s.displayNamePrivate}')) {
        Write-Host "  [Sanitize] console.js already uses public skin display name." -ForegroundColor Gray
        return
    }

    $updated = $content.Replace(
        '${s.id}|${s.displayNamePrivate}|${s.assetCount}',
        '${s.id}|${s.displayNamePublic || s.displayNamePrivate}|${s.assetCount}'
    ).Replace(
        '${s.displayNamePrivate} (${s.assetCount}',
        '${s.displayNamePublic || s.displayNamePrivate} (${s.assetCount}'
    )

    if ($updated -eq $content) {
        throw "console.js skin display pattern changed unexpectedly; unable to apply public skin display name."
    }

    [System.IO.File]::WriteAllText($ConsoleJsPath, $updated, $utf8NoBom)
    Write-Host "  [Sanitize] Switched console.js skin dropdown to prefer displayNamePublic" -ForegroundColor Green
}

function Sync-GreenScreenTool {
    param(
        [string]$SrcFile,
        [string]$DstFile
    )

    if ([string]::IsNullOrWhiteSpace($SrcFile) -or -not (Test-Path -LiteralPath $SrcFile)) {
        return
    }

    $dstParent = Split-Path -Parent $DstFile
    New-Item -ItemType Directory -Force -Path $dstParent | Out-Null

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $content = [System.IO.File]::ReadAllText($SrcFile, [System.Text.Encoding]::UTF8)

    # Sanitize absolute Windows font path & add dense keyframe (-g 24) for smooth WebView2 clip swaps
    $content = [regex]::Replace(
        $content,
        "r'[A-Za-z]:\\Windows\\Fonts\\msyh\.ttc'",
        "os.path.join(os.environ.get('WINDIR', ''), 'Fonts', 'msyh.ttc')"
    )
    if (-not $content.Contains("'-g', '24'")) {
        $content = $content.Replace(
            "'-auto-alt-ref', '0',",
            "'-auto-alt-ref', '0',`n        '-g', '24',"
        )
    }

    [System.IO.File]::WriteAllText($DstFile, $content, $utf8NoBom)
    Write-Host "  + tools/greenscreen_to_webm.py (sanitized + dense keyframes)" -ForegroundColor Gray
}

function Invoke-PrivacyAudit {
    param([string]$RootDir)

    Write-Host "[Audit] Scanning public repository tree for leaked paths / local artifacts..." -ForegroundColor Cyan

    $forbiddenFiles = Get-ChildItem -LiteralPath $RootDir -Recurse -File -Force | Where-Object {
        $_.FullName -notmatch '\\(\.git|dist|bin|obj|node_modules)\\' -and
        $_.Name -notlike '*.local.*' -and
        ($_.Name -in @('.pet_exe', 'pet_live.json', 'pet_history.json', 'heartbeat.json', 'active_session.json', 'crash.log', 'runtime.log') -or
         ($_.FullName -match '\\assets\\skins\\' -and $_.Name -eq 'preview.html'))
    }

    $issues = New-Object System.Collections.Generic.List[string]
    foreach ($ff in $forbiddenFiles) {
        $rel = $ff.FullName.Substring($RootDir.Length + 1)
        $issues.Add("Forbidden file present: $rel")
    }

    $textExts = @('.cs', '.csproj', '.sln', '.js', '.mjs', '.json', '.html', '.css', '.ps1', '.bat', '.cmd', '.md', '.txt', '.yml', '.yaml', '.manifest', '.py')
    $textFiles = Get-ChildItem -LiteralPath $RootDir -Recurse -File -Force | Where-Object {
        $_.FullName -notmatch '\\(\.git|dist|bin|obj|node_modules)\\' -and
        $_.Name -notlike '*.local.*' -and
        $_.Name -ne '.gitignore' -and
        $_.Extension -in $textExts
    }

    $drivePattern = '(?<![A-Za-z0-9_])[C-Zc-z]:[/\\]'
    $userName = $env:USERNAME
    $checkUser = (-not [string]::IsNullOrWhiteSpace($userName)) -and ($userName.Length -ge 4)

    foreach ($tf in $textFiles) {
        $rel = $tf.FullName.Substring($RootDir.Length + 1)
        $lines = [System.IO.File]::ReadAllLines($tf.FullName, [System.Text.Encoding]::UTF8)
        for ($i = 0; $i -lt $lines.Length; $i++) {
            $line = $lines[$i]
            if ($line -match $drivePattern) {
                $issues.Add("Absolute drive path in ${rel}:$($i + 1) -> $($line.Trim())")
            }
            if ($checkUser -and $line.IndexOf($userName, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                # Allow intentional public GitHub repository / GitHub Pages URLs while blocking local paths/mentions
                $scrubbed = [regex]::Replace($line, "https://(?:github\.com/$([regex]::Escape($userName))/|$([regex]::Escape($userName))\.github\.io/)", "", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                if ($scrubbed.IndexOf($userName, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $issues.Add("Local username in ${rel}:$($i + 1) -> $($line.Trim())")
                }
            }
        }
    }

    if ($issues.Count -gt 0) {
        Write-Host "[Audit] FAILED with $($issues.Count) issue(s):" -ForegroundColor Red
        foreach ($iss in $issues) {
            Write-Host "  - $iss" -ForegroundColor Red
        }
        throw "Privacy / hardcoded path audit failed!"
    }

    Write-Host "[Audit] PASS! Checked $($textFiles.Count) text files: zero personal paths, usernames, or forbidden artifacts." -ForegroundColor Green
}

if (-not $AuditOnly) {
    if ([string]::IsNullOrWhiteSpace($SourceProgDir) -or [string]::IsNullOrWhiteSpace($SourceSkinsDir)) {
        throw "Missing source paths. Pass -SourceProgDir and -SourceSkinsDir, set XINGMI_SRC_PROG / XINGMI_SRC_SKINS, or run your local sync wrapper."
    }

    Write-Host "[Sync] Starting one-way sync into: $repoRoot" -ForegroundColor Cyan

    # 1. Solution file (placed under src\XingmiPet.sln to keep repo root clean) & attribution notices
    $srcSln = Join-Path $SourceProgDir "XingmiPet.sln"
    if (Test-Path -LiteralPath $srcSln) {
        $utf8Bom = New-Object System.Text.UTF8Encoding($true)
        $slnText = [System.IO.File]::ReadAllText($srcSln, [System.Text.Encoding]::UTF8)
        # Rebase project path from repo-root -> src\ and strip redundant outer "src" solution folder
        $slnText = $slnText.Replace('"src\XingmiPet\XingmiPet.csproj"', '"XingmiPet\XingmiPet.csproj"')
        $slnText = [regex]::Replace($slnText, 'Project\("\{2150E333-8FDC-42A3-9474-1A3956D46DE8\}"\) = "src", "src", "\{81F15395-7997-4B35-8B3B-E041DBECCA94\}"\r?\nEndProject\r?\n', '')
        $slnText = [regex]::Replace($slnText, '\tGlobalSection\(NestedProjects\) = preSolution\r?\n\t\t\{0DABE5EC-0B98-4752-B9F8-1B7ECCB378C8\} = \{81F15395-7997-4B35-8B3B-E041DBECCA94\}\r?\n\tEndGlobalSection\r?\n', '')
        New-Item -ItemType Directory -Force -Path (Join-Path $repoRoot "src") | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $repoRoot "src\XingmiPet.sln"), ($slnText -replace "`r?`n", "`r`n"), $utf8Bom)
        $oldRootSln = Join-Path $repoRoot "XingmiPet.sln"
        if (Test-Path -LiteralPath $oldRootSln) { Remove-Item -LiteralPath $oldRootSln -Force }
        Write-Host "  + src/XingmiPet.sln (rebased for clean root)" -ForegroundColor Gray
    }
    $srcNotice = Join-Path $SourceProgDir "THIRD_PARTY_NOTICES.md"
    if (Test-Path -LiteralPath $srcNotice) {
        Copy-Item -LiteralPath $srcNotice -Destination (Join-Path $repoRoot "致谢与开源声明.md") -Force
        $oldEnNotice = Join-Path $repoRoot "THIRD_PARTY_NOTICES.md"
        if (Test-Path -LiteralPath $oldEnNotice) { Remove-Item -LiteralPath $oldEnNotice -Force }
        Write-Host "  + 致谢与开源声明.md" -ForegroundColor Gray
    }

    # 2. Mirror src/XingmiPet
    $petStats = Sync-DirectoryMirror `
        -SrcDir (Join-Path $SourceProgDir "src\XingmiPet") `
        -DstDir (Join-Path $repoRoot "src\XingmiPet") `
        -ExcludeDirNames @("bin", "obj", "dist", ".vs", "node_modules") `
        -ExcludeFilePatterns @("*.user", "*.suo", "*.log", "*.tmp", "Thumbs.db", "desktop.ini", ".DS_Store")
    Write-Host "  + src/XingmiPet: $($petStats.Total) files ($($petStats.Copied) updated, $($petStats.Removed) removed)" -ForegroundColor Gray

    # 3. Mirror src/Sidecar
    $sidecarStats = Sync-DirectoryMirror `
        -SrcDir (Join-Path $SourceProgDir "src\Sidecar") `
        -DstDir (Join-Path $repoRoot "src\Sidecar") `
        -ExcludeDirNames @("node_modules", "sidecar_data") `
        -ExcludeFilePatterns @(".pet_exe", "*.log", "*.tmp", "Thumbs.db", "desktop.ini", ".DS_Store")
    Write-Host "  + src/Sidecar  : $($sidecarStats.Total) files ($($sidecarStats.Copied) updated, $($sidecarStats.Removed) removed)" -ForegroundColor Gray

    # 4. Sanitize local dev path in AssetResolver.cs & switch skin label to public display name
    Sanitize-AssetResolver -FilePath (Join-Path $repoRoot "src\XingmiPet\Shell\AssetResolver.cs")
    Set-PublicSkinDisplayName -ConsoleJsPath (Join-Path $repoRoot "src\XingmiPet\Web\js\console.js")

    # 5. Sync optional greenscreen conversion tool into tools/
    Sync-GreenScreenTool -SrcFile $SourceToolFile -DstFile (Join-Path $repoRoot "tools\greenscreen_to_webm.py")

    # 6. Sync finalized skins (only folders with manifest.json, excluding dev preview.html)
    $dstSkinsRoot = Join-Path $repoRoot "assets\skins"
    New-Item -ItemType Directory -Force -Path $dstSkinsRoot | Out-Null

    $validSkinNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($skinDir in (Get-ChildItem -LiteralPath $SourceSkinsDir -Directory -Force)) {
        $manifest = Join-Path $skinDir.FullName "manifest.json"
        if (-not (Test-Path -LiteralPath $manifest)) {
            Write-Host "  - Skipping incomplete skin (no manifest.json): $($skinDir.Name)" -ForegroundColor DarkYellow
            continue
        }
        [void]$validSkinNames.Add($skinDir.Name)
        $skinStats = Sync-DirectoryMirror `
            -SrcDir $skinDir.FullName `
            -DstDir (Join-Path $dstSkinsRoot $skinDir.Name) `
            -ExcludeDirNames @(".git", "tmp", "cache") `
            -ExcludeFilePatterns @("preview.html", "*.log", "*.tmp", "Thumbs.db", "desktop.ini", ".DS_Store")
        Write-Host "  + assets/skins/$($skinDir.Name): $($skinStats.Total) files ($($skinStats.Copied) updated, $($skinStats.Removed) removed)" -ForegroundColor Gray
    }

    # Remove stale skin directories no longer finalized in source
    foreach ($existingSkin in (Get-ChildItem -LiteralPath $dstSkinsRoot -Directory -Force)) {
        if (-not $validSkinNames.Contains($existingSkin.Name)) {
            Remove-Item -LiteralPath $existingSkin.FullName -Recurse -Force
            Write-Host "  - Removed stale skin folder: $($existingSkin.Name)" -ForegroundColor DarkYellow
        }
    }
}

Invoke-PrivacyAudit -RootDir $repoRoot
Write-Host "[Sync] Done!" -ForegroundColor Green
