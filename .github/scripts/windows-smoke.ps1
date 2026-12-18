# Helpers for .github/workflows/windows-smoke.yml. Dot-source this file.

$ErrorActionPreference = 'Stop'
$script:ArtifactDir = Join-Path (Get-Location) 'smoke-artifacts'
New-Item -ItemType Directory -Force $script:ArtifactDir | Out-Null

# Starts the installed app (CLOCKS_EXE) with WebView2's DevTools port open on
# localhost, which windows-ui-smoke.mjs uses to drive the UI. The app's
# stdout and stderr go to smoke-artifacts/<name>-*.log.
function Start-Clocks([string]$name) {
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
  Write-Host "Launching $env:CLOCKS_EXE ($name)"
  Start-Process -FilePath $env:CLOCKS_EXE -PassThru `
    -RedirectStandardOutput (Join-Path $script:ArtifactDir "$name-stdout.log") `
    -RedirectStandardError (Join-Path $script:ArtifactDir "$name-stderr.log")
}

# Samples the app every 2 s for $seconds. Fails if it exits, or if its UI
# thread stops answering window messages for 10 s.
function Watch-Responding($proc, [int]$seconds) {
  $notResponding = 0
  for ($i = 0; $i -lt [math]::Ceiling($seconds / 2); $i++) {
    Start-Sleep -Seconds 2
    $p = Get-Process -Id $proc.Id -ErrorAction SilentlyContinue
    if (-not $p) { throw "App exited (exit code $($proc.ExitCode))" }
    if (-not $p.Responding) { $notResponding++ } else { $notResponding = 0 }
    if ($notResponding -ge 5) { throw "App UI thread not responding for 10 s" }
    $ws = [math]::Round($p.WorkingSet64 / 1MB)
    Write-Host ("t={0,3}s responding={1} mem={2} MB cpu={3:N1}s" -f ($i * 2), $p.Responding, $ws, $p.CPU)
  }
}

# Kills the app and its WebView2 processes, then prints its logs.
function Stop-Clocks($proc) {
  if (-not $proc) { return }
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
  }
  Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Get-ChildItem $script:ArtifactDir -Filter '*.log' | ForEach-Object {
    Write-Host "----- $($_.Name)"
    Get-Content $_.FullName -Tail 60 | Write-Host
  }
}

Add-Type -Namespace Smoke -Name Input -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);
'@

# Presses the virtual keys in order, then releases them in reverse order.
function Send-Keys([int[]]$keys) {
  foreach ($key in $keys) {
    [Smoke.Input]::keybd_event([byte]$key, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
  }
  [array]::Reverse($keys)
  foreach ($key in $keys) {
    [Smoke.Input]::keybd_event([byte]$key, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
  }
  Write-Host "Sent keys: $($keys -join ', ')"
}
