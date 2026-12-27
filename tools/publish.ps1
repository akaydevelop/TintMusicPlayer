# Builds the release version of Tint into dist\ (Tint.exe plus its wwwroot folder).
#   .\tools\publish.ps1                        build only
#   .\tools\publish.ps1 -Shortcut              also add a Start menu shortcut pointing at dist\Tint.exe
#   .\tools\publish.ps1 -OutDir D:\Tint-build  publish elsewhere, leaving dist\ untouched
#
# Never closes Tint by surprise. Replacing dist\ is refused while any Tint is running; publishing
# to -OutDir is refused only when Tint runs from inside that folder. Close it, pass -StopRunning
# to close it explicitly, or pick another -OutDir.
param(
    [switch]$Shortcut,
    [string]$OutDir,
    [switch]$StopRunning
)

function Trim-Dir([string]$p) {
    $p = [IO.Path]::GetFullPath($p)
    $root = [IO.Path]::GetPathRoot($p)
    if ($p.Length -gt $root.Length) { $p = $p.TrimEnd('\', '/') }
    return $p
}

function Get-ProcessPath($process) {
    try { return $process.Path } catch { return $null }
}

function Test-Inside([string]$path, [string]$folder) {
    if (-not $path) { return $false }
    $prefix = $folder.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    return $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Close-Tint($processes) {
    $processes | ForEach-Object {
        $_.CloseMainWindow() | Out-Null
        if (-not $_.WaitForExit(3000)) { $_ | Stop-Process -Force; $_.WaitForExit(3000) | Out-Null }
    }
}

$root = Split-Path -Parent $PSScriptRoot
$defaultDist = Trim-Dir (Join-Path $root 'dist')
$dist = if ($OutDir) { Trim-Dir $OutDir } else { $defaultDist }
$isDefaultDist = [string]::Equals($dist, $defaultDist, [StringComparison]::OrdinalIgnoreCase)

$running = @(Get-Process Tint -ErrorAction SilentlyContinue)
if ($StopRunning -and $running.Count -gt 0) {
    Close-Tint $running
    $running = @(Get-Process Tint -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
        [Console]::Error.WriteLine('Tint is still running after -StopRunning. Close it and try again.')
        exit 1
    }
}

$inTarget = @($running | Where-Object { Test-Inside (Get-ProcessPath $_) $dist })
if ($inTarget.Count -gt 0 -or ($isDefaultDist -and $running.Count -gt 0)) {
    $blockers = if ($inTarget.Count -gt 0) { $inTarget } else { $running }
    $pids = ($blockers | ForEach-Object { $_.Id }) -join ', '
    if ($inTarget.Count -gt 0) {
        [Console]::Error.WriteLine("Tint is running from $dist (PID $pids). Refusing to replace it while in use.")
    } else {
        [Console]::Error.WriteLine("Tint is running (PID $pids). Refusing to replace $dist while it may be in use.")
    }
    [Console]::Error.WriteLine('Close Tint first, pass -StopRunning to close it explicitly, or publish to another folder with -OutDir <folder>.')
    exit 1
}

$distParent = Split-Path -Parent $dist
if (-not (Test-Path -LiteralPath $distParent)) { New-Item -ItemType Directory -Path $distParent -Force | Out-Null }
$staging = Join-Path $distParent ('.tint-publish-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
try {
    dotnet publish (Join-Path $root 'Tint.csproj') -f net10.0-windows -c Release -r win-x64 --self-contained false `
        -p:PublishSingleFile=true -p:DebugType=none -o $staging -nologo -v q
    if ($LASTEXITCODE -ne 0) { throw 'Publish failed.' }

    # API documentation files and a second copy of the WebView2 loader come along with the package; the app needs neither.
    Get-ChildItem $staging -Filter '*.xml' -File | Remove-Item
    $extra = Join-Path $staging 'runtimes'
    if (Test-Path -LiteralPath $extra) { Remove-Item -LiteralPath $extra -Recurse -Force }
    if (-not (Test-Path -LiteralPath (Join-Path $staging 'WebView2Loader.dll'))) { throw 'WebView2Loader.dll is missing from the published app.' }

    # Swap the finished build in place only after it succeeded, keeping the old folder until the new one lands.
    $backup = $null
    if (Test-Path -LiteralPath $dist) {
        $backup = Join-Path $distParent ('.tint-old-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
        Move-Item -LiteralPath $dist -Destination $backup
    }
    try {
        Move-Item -LiteralPath $staging -Destination $dist
    } catch {
        if ($backup -and (Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $dist)) {
            Move-Item -LiteralPath $backup -Destination $dist
        }
        throw
    }
    if ($backup -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -Recurse -Force }
} finally {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}

if ($Shortcut) {
    $link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Tint.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $s = $shell.CreateShortcut($link)
    $s.TargetPath = Join-Path $dist 'Tint.exe'
    $s.WorkingDirectory = $dist
    $s.Description = 'Tint music player'
    $s.Save()
    "Start menu shortcut: $link"
}

$size = (Get-ChildItem $dist -Recurse -File | Measure-Object Length -Sum).Sum
"Published to $dist ({0:N1} MB)" -f ($size / 1MB)
