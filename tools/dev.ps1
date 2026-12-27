# Rebuilds Tint and starts it in dev mode: the UI is served straight from wwwroot (edit, then
# reload with F5), DevTools opens with F12, and tools\eval.mjs can script the page.
#
# Never closes Tint by surprise: if any Tint is running this stops with a message unless
# -StopRunning is passed. -DataDir <path> runs this dev copy against a scratch TINT_DATA folder.
param(
    [switch]$NoBuild,
    [switch]$StopRunning,
    [string]$DataDir
)

$root = Split-Path -Parent $PSScriptRoot
$running = @(Get-Process Tint -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
    if (-not $StopRunning) {
        $pids = ($running | ForEach-Object { $_.Id }) -join ', '
        [Console]::Error.WriteLine("Tint is running (PID $pids). Refusing to close it or rebuild over it.")
        [Console]::Error.WriteLine('Close Tint first, or pass -StopRunning to close it explicitly.')
        exit 1
    }
    $running | ForEach-Object {
        $_.CloseMainWindow() | Out-Null
        if (-not $_.WaitForExit(3000)) { $_ | Stop-Process -Force; $_.WaitForExit(3000) | Out-Null }
    }
    if (@(Get-Process Tint -ErrorAction SilentlyContinue).Count -gt 0) {
        [Console]::Error.WriteLine('Tint is still running after -StopRunning. Close it and try again.')
        exit 1
    }
}

if (-not $NoBuild) {
    dotnet build (Join-Path $root 'Tint.csproj') -f net10.0-windows -c Debug -nologo -v q | Select-Object -Last 4
    if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
}

$exe = Join-Path $root 'bin\Debug\net10.0-windows\Tint.exe'
if (-not (Test-Path $exe)) { throw "Tint.exe was not found at $exe. Run again without -NoBuild." }

if ($DataDir) {
    $full = [IO.Path]::GetFullPath($DataDir)
    $previous = $env:TINT_DATA
    $env:TINT_DATA = $full
    try { Start-Process $exe -ArgumentList '--dev' } finally { $env:TINT_DATA = $previous }
    "Started dev Tint with TINT_DATA=$full"
} else {
    Start-Process $exe -ArgumentList '--dev'
}
