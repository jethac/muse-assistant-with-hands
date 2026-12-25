<#
.SYNOPSIS
    Builds, installs, and enables the Muse A11y Bridge companion APK (Mode B driver)
    on a connected Android emulator or device over ADB, and sets up localhost forwarding.

.PARAMETER Serial
    Optional ADB device serial (e.g. emulator-5554).

.PARAMETER Release
    Build release APK instead of debug APK.

.PARAMETER SkipInstall
    Only run the Gradle build and unit tests without calling adb install/forward.
#>
[CmdletBinding()]
param(
    [string]$Serial = "",
    [switch]$Release,
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $ProjectDir

try {
    # 1. Locate Android SDK
    $SdkRoot = $env:ANDROID_HOME
    if (-not $SdkRoot) { $SdkRoot = $env:ANDROID_SDK_ROOT }
    if (-not $SdkRoot -and $env:LOCALAPPDATA) {
        $Candidate = Join-Path $env:LOCALAPPDATA "Android\Sdk"
        if (Test-Path $Candidate) { $SdkRoot = $Candidate }
    }
    if (-not $SdkRoot -or -not (Test-Path $SdkRoot)) {
        throw "Android SDK not found. Set ANDROID_HOME or install the SDK at %LOCALAPPDATA%\Android\Sdk."
    }
    $env:ANDROID_HOME = $SdkRoot
    $env:ANDROID_SDK_ROOT = $SdkRoot
    Write-Host "Using Android SDK: $SdkRoot"

    # 2. Ensure local.properties points to SDK (do not fail if read-only)
    $LocalPropsPath = Join-Path $ProjectDir "local.properties"
    if (-not (Test-Path $LocalPropsPath)) {
        $EscapedSdk = $SdkRoot.Replace("\", "\\").Replace(":", "\:")
        "sdk.dir=$EscapedSdk" | Set-Content -Path $LocalPropsPath -Encoding ASCII
    }

    # 3. Prefer JDK 17/21 if JAVA_HOME is unset
    if (-not $env:JAVA_HOME) {
        $JavaCmd = Get-Command java -ErrorAction SilentlyContinue
        if ($JavaCmd) {
            $env:JAVA_HOME = Split-Path -Parent (Split-Path -Parent $JavaCmd.Source)
        }
    }
    if ($env:JAVA_HOME) {
        Write-Host "Using JAVA_HOME: $env:JAVA_HOME"
    }

    # 4. Locate Gradle runner (gradlew.bat > gradle on PATH > cached Gradle wrapper dist)
    $GradleExe = $null
    $WrapperPath = Join-Path $ProjectDir "gradlew.bat"
    if (Test-Path $WrapperPath) {
        $GradleExe = $WrapperPath
    } else {
        $GradleCmd = Get-Command gradle -ErrorAction SilentlyContinue
        if ($GradleCmd) {
            $GradleExe = $GradleCmd.Source
        } elseif ($env:USERPROFILE) {
            $DistsDir = Join-Path $env:USERPROFILE ".gradle\wrapper\dists"
            if (Test-Path $DistsDir) {
                $Found = Get-ChildItem -Path $DistsDir -Recurse -Filter "gradle.bat" -ErrorAction SilentlyContinue |
                    Sort-Object FullName |
                    Select-Object -First 1
                if ($Found) { $GradleExe = $Found.FullName }
            }
        }
    }

    if (-not $GradleExe) {
        Write-Host "No Gradle binary found. Install Gradle 8.11.1+ or add gradlew.bat, then run:"
        Write-Host "  gradle testDebugUnitTest assembleDebug"
        throw "Gradle not available on this workstation."
    }

    Write-Host "Using Gradle: $GradleExe"
    $AssembleTask = if ($Release) { "assembleRelease" } else { "assembleDebug" }
    $VariantDir = if ($Release) { "release" } else { "debug" }

    & $GradleExe --no-daemon testDebugUnitTest $AssembleTask
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle build failed with exit code $LASTEXITCODE"
    }

    $ApkDir = Join-Path $ProjectDir "app\build\outputs\apk\$VariantDir"
    $Apk = Get-ChildItem -Path $ApkDir -Filter "*.apk" -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $Apk) {
        throw "Expected APK not found under $ApkDir"
    }
    Write-Host "Built APK: $($Apk.FullName) ($([Math]::Round($Apk.Length / 1KB, 1)) KB)"

    if ($SkipInstall) {
        return
    }

    # 5. Locate adb
    $AdbExe = Join-Path $SdkRoot "platform-tools\adb.exe"
    if (-not (Test-Path $AdbExe)) {
        $AdbCmd = Get-Command adb -ErrorAction SilentlyContinue
        if ($AdbCmd) { $AdbExe = $AdbCmd.Source }
    }
    if (-not $AdbExe -or -not (Test-Path $AdbExe)) {
        throw "adb.exe not found in $SdkRoot\platform-tools or PATH."
    }

    $AdbArgs = @()
    if ($Serial) { $AdbArgs += @("-s", $Serial) }

    Write-Host "Installing APK via adb..."
    & $AdbExe @AdbArgs install -r $Apk.FullName
    if ($LASTEXITCODE -ne 0) { throw "adb install failed" }

    Write-Host "Enabling MuseBridgeAccessibilityService..."
    $ServiceComponent = "com.jethac.musebridge/.MuseBridgeAccessibilityService"
    & $AdbExe @AdbArgs shell settings put secure enabled_accessibility_services $ServiceComponent
    & $AdbExe @AdbArgs shell settings put secure accessibility_enabled 1

    Write-Host "Forwarding localhost WebSocket port 17420..."
    & $AdbExe @AdbArgs forward tcp:17420 tcp:17420
    if ($LASTEXITCODE -ne 0) { throw "adb forward failed" }

    Write-Host "Done! Bridge ready at ws://127.0.0.1:17420"
} finally {
    Pop-Location
}
