# Helpers for .github/workflows/windows-smoke.yml. Dot-source this file.

$ErrorActionPreference = 'Stop'
$script:ArtifactDir = Join-Path (Get-Location) 'smoke-artifacts'
New-Item -ItemType Directory -Force $script:ArtifactDir | Out-Null

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -Namespace Smoke -Name Input -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetCursorPos(int x, int y);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, System.UIntPtr dwExtraInfo);
'@

# ---- Starting and stopping the app

$script:DevToolsPort = 9222
$script:DevToolsArgs = "--remote-debugging-port=$script:DevToolsPort"
# WebView2 reads extra browser arguments from this environment variable, or,
# when it is not set, from this policy key (value name: the app's exe or *).
$script:PolicyKey = 'HKCU:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'

function Start-ClocksProcess([string]$name) {
  Write-Host "Launching $env:CLOCKS_EXE ($name)"
  # Logs of the latest launch: smoke-artifacts/<LogName>-stderr.log.
  $script:LogName = $name
  Start-Process -FilePath $env:CLOCKS_EXE -PassThru `
    -RedirectStandardOutput (Join-Path $script:ArtifactDir "$name-stdout.log") `
    -RedirectStandardError (Join-Path $script:ArtifactDir "$name-stderr.log")
}

function Test-DevToolsPort {
  [bool](Get-NetTCPConnection -State Listen -LocalPort $script:DevToolsPort -ErrorAction SilentlyContinue)
}

function Wait-DevTools([int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-DevToolsPort) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# What WebView2 was started with, and what it listens on.
function Show-DevToolsDiagnostics {
  Write-Host "--- DevTools diagnostics"
  Write-Host "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'"
  $browsers = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" |
    Where-Object { $_.CommandLine -notmatch '--type=' }
  foreach ($b in $browsers) { Write-Host "WebView2 browser process $($b.ProcessId): $($b.CommandLine)" }
  $ids = @((Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue).Id)
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $ids -contains $_.OwningProcess } |
    ForEach-Object { Write-Host "WebView2 listening on $($_.LocalAddress):$($_.LocalPort)" }
}

# Starts the installed app (CLOCKS_EXE), asking WebView2 to open its DevTools
# port on localhost, which windows-ui-smoke.mjs uses to drive the UI. When the
# port stays closed the checks fall back to the mouse (Test-BarWithMouse).
function Start-Clocks([string]$name) {
  if (-not (Test-Path $script:PolicyKey)) {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $script:DevToolsArgs
    $proc = Start-ClocksProcess $name
    if (Wait-DevTools 30) { return $proc }
    Show-DevToolsDiagnostics
    Write-Host "DevTools port not open with the environment variable; trying the WebView2 policy key"
    Stop-Clocks $proc
    Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
    New-Item -Path $script:PolicyKey -Force | Out-Null
    New-ItemProperty -Path $script:PolicyKey -Name '*' -Value $script:DevToolsArgs -PropertyType String -Force | Out-Null
    $name = "$name-policy"
  }
  $proc = Start-ClocksProcess $name
  if (-not (Wait-DevTools 30)) {
    Show-DevToolsDiagnostics
    Write-Host "DevTools port still not open; the UI checks will use the mouse"
  }
  return $proc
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

# True once the latest launch's stderr log has a line containing $text.
function Wait-Log([string]$text, [int]$seconds) {
  $log = Join-Path $script:ArtifactDir "$script:LogName-stderr.log"
  $deadline = (Get-Date).AddSeconds($seconds)
  do {
    if ((Test-Path $log) -and (Select-String -Path $log -SimpleMatch $text -Quiet)) { return $true }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  return $false
}

# ---- Windows (UI Automation) and input

# A visible top-level window, by title.
function Find-Window([string]$title, [int]$seconds) {
  $condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::NameProperty, $title)
  $deadline = (Get-Date).AddSeconds($seconds)
  do {
    $window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
      [System.Windows.Automation.TreeScope]::Children, $condition)
    if ($window) { return $window }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  return $null
}

function Wait-Until([scriptblock]$condition, [int]$seconds, [string]$what) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return }
    Start-Sleep -Milliseconds 250
  }
  throw "Timed out after $seconds s waiting for $what"
}

function Get-Width($window) { [math]::Round($window.Current.BoundingRectangle.Width) }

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

# ---- Bar checks with the mouse, for when DevTools is not available

# Bar buttons, in CSS px from the main window's top-left corner, measured from
# the built UI (src/pages/app/index.tsx). The bar is 600 px wide (BAR_WIDTH)
# and stays at the window's left edge when the shared screen panel opens.
$script:BarWidth = 600
$script:BarButtons = @{
  'Open Dev Space'                   = @(449, 27)
  'Show AI answer only'              = @(492, 27)
  'Show AI answer and shared screen' = @(522, 27)
}

# Clicks a bar button with the real mouse, the way a user does, so the click
# also goes through click-through: the window only takes clicks while the
# cursor is over its visible UI.
function Invoke-BarButton($main, [string]$name, [double]$scale) {
  $offset = $script:BarButtons[$name]
  $rect = $main.Current.BoundingRectangle
  $x = [int]($rect.Left + $offset[0] * $scale)
  $y = [int]($rect.Top + $offset[1] * $scale)
  [void][Smoke.Input]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 500 # click-through checks the cursor every 33 ms near the UI
  [Smoke.Input]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero) # left button down
  Start-Sleep -Milliseconds 60
  [Smoke.Input]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero) # left button up
  Write-Host "Clicked '$name' at $x,$y"
}

# Opens the dashboard from the Dev Space button (Windows creates it on first
# open), then switches view modes, which resize the window through IPC calls.
# A frozen app fails one of the waits.
function Test-BarWithMouse($proc) {
  $main = Find-Window 'Clocks - AI Assistant' 30
  if (-not $main) { throw "Main window not found" }
  $barWidth = Get-Width $main
  $scale = $barWidth / $script:BarWidth
  Write-Host "Main window at $($main.Current.BoundingRectangle) (scale $scale)"

  Invoke-BarButton $main 'Open Dev Space' $scale
  if (-not (Find-Window 'Clocks - Dashboard' 30)) {
    # Frozen, or did the click go nowhere? A view mode button resizes the
    # window if the app still handles clicks.
    $responding = (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue).Responding
    $reacts = 'unknown'
    try {
      Invoke-BarButton $main 'Show AI answer and shared screen' $scale
      Start-Sleep -Seconds 5
      $reacts = (Get-Width $main) -ne $barWidth
    } catch {
      $reacts = "could not check ($($_.Exception.Message))"
    }
    throw "The dashboard did not open within 30 s of clicking Open Dev Space (window messages answered: $responding; bar still reacts to clicks: $reacts)"
  }
  Write-Host "Dashboard window is open"

  Invoke-BarButton $main 'Show AI answer and shared screen' $scale
  Wait-Until { (Get-Width $main) -gt $barWidth } 10 'the window to widen for the shared screen panel'
  Write-Host "Answer + screen view: width $barWidth -> $(Get-Width $main)"
  Invoke-BarButton $main 'Show AI answer only' $scale
  Wait-Until { (Get-Width $main) -eq $barWidth } 10 'the window to shrink back to the bar'
  Write-Host "Answer-only view: width $(Get-Width $main)"
}
