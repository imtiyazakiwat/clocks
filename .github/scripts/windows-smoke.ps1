# Helpers for .github/workflows/windows-smoke.yml. Dot-source this file.

$ErrorActionPreference = 'Stop'
$script:ArtifactDir = Join-Path (Get-Location) 'smoke-artifacts'
New-Item -ItemType Directory -Force $script:ArtifactDir | Out-Null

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

# Starts the installed app (CLOCKS_EXE) with WebView2's DevTools port open on
# localhost, which windows-ui-smoke.mjs uses to drive the UI. The app's
# stdout and stderr go to smoke-artifacts/<name>-*.log.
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
    Write-Host "DevTools port still not open; the UI checks will use UI Automation"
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

# ---- UI Automation: clicks buttons the way assistive tech does, so the UI
# checks also run where WebView2's DevTools port is not available.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$script:Uia = [System.Windows.Automation.AutomationElement]
$script:Scope = [System.Windows.Automation.TreeScope]

function Find-UiElement($parent, [string]$name, $scope, [int]$seconds) {
  $condition = [System.Windows.Automation.PropertyCondition]::new($script:Uia::NameProperty, $name)
  $deadline = (Get-Date).AddSeconds($seconds)
  do {
    $element = $parent.FindFirst($scope, $condition)
    if ($element) { return $element }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  return $null
}

# A visible top-level window, by title.
function Find-Window([string]$title, [int]$seconds) {
  Find-UiElement $script:Uia::RootElement $title $script:Scope::Children $seconds
}

function Wait-Until([scriptblock]$condition, [int]$seconds, [string]$what) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return }
    Start-Sleep -Milliseconds 250
  }
  throw "Timed out after $seconds s waiting for $what"
}

function Invoke-UiButton($window, [string]$name) {
  $button = Find-UiElement $window $name $script:Scope::Descendants 30
  if (-not $button) { throw "Button '$name' not found" }
  $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  Write-Host "Clicked '$name'"
}

function Get-Width($window) { [math]::Round($window.Current.BoundingRectangle.Width) }

# The bar checks without DevTools: open the dashboard from the Dev Space
# button (Windows creates it on first open), then switch view modes, which
# resize the window through IPC calls. A stuck app fails one of the waits.
function Test-BarWithUiAutomation {
  $main = Find-Window 'Clocks - AI Assistant' 30
  if (-not $main) { throw "Main window not found" }
  Invoke-UiButton $main 'Open Dev Space'
  if (-not (Find-Window 'Clocks - Dashboard' 30)) {
    throw "The dashboard did not open within 30 s of clicking Open Dev Space"
  }
  Write-Host "Dashboard window is open"
  $barWidth = Get-Width $main
  Invoke-UiButton $main 'Show shared screen only'
  Wait-Until { (Get-Width $main) -ne $barWidth } 10 'the window to resize for the screen-only view'
  Write-Host "Screen-only view: width $barWidth -> $(Get-Width $main)"
  # Its accessible name is its text, "Back" (the title is only a tooltip).
  Invoke-UiButton $main 'Back'
  Wait-Until { (Get-Width $main) -eq $barWidth } 10 'the window to resize back to the bar'
  Write-Host "Back to the bar: width $(Get-Width $main)"
}

# True once the app's stderr log (Start-Clocks) has a line containing $text.
function Wait-Log([string]$name, [string]$text, [int]$seconds) {
  $log = Join-Path $script:ArtifactDir "$name-stderr.log"
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if ((Test-Path $log) -and (Select-String -Path $log -SimpleMatch $text -Quiet)) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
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
