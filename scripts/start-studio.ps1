#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Boots the Android Emulator (with Quick Boot snapshot), launches Muse Hands Studio,
  starts app-shim (:7420) and hands-mcp (:7422), and waits until READY.
#>
param(
  [string]$AvdName = 'Medium_Phone_API_36.1',
  [string]$Snapshot = 'muse-ready',
  [string]$Serial = 'emulator-5554',
  [int]$ApiPort = 7430,
  [string]$StudioBin = '',
  [switch]$Headless
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$RepoSlash = $RepoRoot -replace '\\', '/'

# 1. Clear stale Android Emulator crashpad consent folders so Qt never blocks boot.
$crashDir = Join-Path $env:TEMP 'AndroidEmulator'
if (Test-Path $crashDir) {
  Get-ChildItem -LiteralPath $crashDir -Filter 'emu-crash-*.db' -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

# 2. Boot emulator detached if not already running.
if (-not (Get-Process -Name 'qemu-system-x86_64','emulator' -ErrorAction SilentlyContinue)) {
  $emuExe = Join-Path $env:LOCALAPPDATA 'Android\Sdk\emulator\emulator.exe'
  if (-not (Test-Path $emuExe)) {
    $emuExe = (Get-Command emulator -ErrorAction Stop).Source
  }
  $emuArgs = @('-avd', $AvdName, '-no-boot-anim', '-gpu', 'auto', '-no-metrics')
  if ($Snapshot) { $emuArgs += @('-snapshot', $Snapshot) }
  Write-Host "Booting Android Emulator ($AvdName)..."
  Start-Process -FilePath $emuExe -ArgumentList $emuArgs -WindowStyle Normal
}

# 3. Wait for ADB device and verify Muse + Accessibility bridge.
$deadline = (Get-Date).AddSeconds(60)
$online = $false
while ((Get-Date) -lt $deadline) {
  $devs = & adb devices 2>&1
  if ($devs -match [regex]::Escape($Serial) + '\s+device') {
    $online = $true
    break
  }
  Start-Sleep -Seconds 2
}
if (-not $online) {
  throw "Android emulator ($Serial) did not come online within 60s."
}

& adb -s $Serial shell settings put secure stylus_handwriting_enabled 0 | Out-Null
& adb -s $Serial shell settings put secure show_ime_with_hard_keyboard 0 | Out-Null
$a11y = (& adb -s $Serial shell settings get secure enabled_accessibility_services 2>&1) -join ''
if ($a11y -notmatch 'com\.jethac\.musebridge/\.MuseBridgeAccessibilityService') {
  & adb -s $Serial shell settings put secure enabled_accessibility_services com.jethac.musebridge/.MuseBridgeAccessibilityService | Out-Null
  & adb -s $Serial shell settings put secure accessibility_enabled 1 | Out-Null
}
& adb -s $Serial shell am start -n com.facebook.aura/.main.AuraMainActivity | Out-Null

# 4. Launch Muse Hands Studio if not already listening.
$studioUp = $false
try {
  Invoke-RestMethod -Uri "http://127.0.0.1:$ApiPort/api/health" -TimeoutSec 2 | Out-Null
  $studioUp = $true
} catch {}

if (-not $studioUp) {
  if (-not $StudioBin) {
    $candidates = @(
      (Join-Path $RepoRoot 'desktop\target\release\muse-hands-studio.exe'),
      (Join-Path $RepoRoot 'desktop\target\debug\muse-hands-studio.exe')
    )
    if ($env:CARGO_TARGET_DIR) {
      $candidates = @(
        (Join-Path $env:CARGO_TARGET_DIR 'release\muse-hands-studio.exe'),
        (Join-Path $env:CARGO_TARGET_DIR 'debug\muse-hands-studio.exe')
      ) + $candidates
    }
    $StudioBin = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  }
  if (-not $StudioBin) {
    throw "muse-hands-studio.exe not found. Build it first: cargo build --manifest-path desktop/Cargo.toml --release"
  }
  $studioArgs = @('--api-port', "$ApiPort", '--repo', $RepoSlash, '--workspace', $RepoSlash)
  $studioArgs += if ($Headless) { '--headless' } else { '--dark' }
  Write-Host "Starting Muse Hands Studio ($StudioBin)..."
  Start-Process -FilePath $StudioBin -ArgumentList $studioArgs -WorkingDirectory $RepoRoot
}

$studioDeadline = (Get-Date).AddSeconds(25)
while ((Get-Date) -lt $studioDeadline) {
  try {
    Invoke-RestMethod -Uri "http://127.0.0.1:$ApiPort/api/health" -TimeoutSec 2 | Out-Null
    break
  } catch { Start-Sleep -Seconds 1 }
}

# 5. Start app-shim + hands-mcp via Studio Control API and wait for READY.
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$ApiPort/api/action" `
  -ContentType 'application/json' `
  -Body '{"type":"invoke_command","command_id":"daemon.start_all"}' `
  -TimeoutSec 10 | Out-Null

$shimDeadline = (Get-Date).AddSeconds(25)
while ((Get-Date) -lt $shimDeadline) {
  try {
    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:7420/health' -TimeoutSec 3
    if ($h.ok -and $h.screenState -eq 'READY') {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$ApiPort/api/action" `
        -ContentType 'application/json' `
        -Body '{"type":"emulator_action","operation":"refresh_health"}' `
        -TimeoutSec 10 | Out-Null
      Write-Host "READY: Muse Hands Studio (:7430), app-shim (:7420), hands-mcp (:7422), emulator ($Serial)"
      exit 0
    }
  } catch {}
  Start-Sleep -Seconds 2
}

Write-Warning "Muse Hands Studio started, but app-shim did not report READY within 25s (check login/foreground in emulator)."
exit 1
