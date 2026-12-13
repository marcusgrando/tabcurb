param(
    [Parameter(Position = 0)]
    [string]$ExtensionId,
    [switch]$FromSource,
    [switch]$Test,
    [switch]$Uninstall,
    [switch]$Yes,
    [string]$Version = "latest",
    [string]$Repo = "marcusgrando/tabcurb"
)

$ErrorActionPreference = "Stop"

$InstallDir = Join-Path $env:LOCALAPPDATA "TabCurb"
$ConfigDir = Join-Path $env:APPDATA "TabCurb"
$BinPath = Join-Path $InstallDir "tabcurb-host.exe"
$ManifestPath = Join-Path $InstallDir "com.tabcurb.host.json"

$RegistryKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.tabcurb.host",
    "HKCU:\Software\Chromium\NativeMessagingHosts\com.tabcurb.host",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.tabcurb.host"
)

function Find-ChromiumBrowser {
    $Bases = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $Specs = @(
        @{ Name = "Google Chrome"; RelPath = "Google\Chrome\Application\chrome.exe" },
        @{ Name = "Brave"; RelPath = "BraveSoftware\Brave-Browser\Application\brave.exe" },
        @{ Name = "Chromium"; RelPath = "Chromium\Application\chrome.exe" }
    )
    foreach ($Spec in $Specs) {
        foreach ($Base in $Bases) {
            $Candidate = Join-Path $Base $Spec.RelPath
            if (Test-Path $Candidate) {
                return @{ Name = $Spec.Name; Path = $Candidate }
            }
        }
    }
    return $null
}

function Assert-TabCurbDirectory([string]$Directory) {
    if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return }
    if ((Get-Item -LiteralPath $Directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to change a linked directory: $Directory"
    }
}

function Remove-TabCurbFiles([string]$Directory, [string[]]$Names) {
    Assert-TabCurbDirectory $Directory
    if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return }
    foreach ($Name in $Names) {
        $File = Join-Path $Directory $Name
        if (Test-Path -LiteralPath $File -PathType Leaf) { Remove-Item -LiteralPath $File -Force }
    }
    if (-not (Get-ChildItem -LiteralPath $Directory -Force)) { [IO.Directory]::Delete($Directory) }
}

function Remove-TabCurbExtensionFiles([string]$Directory) {
    Assert-TabCurbDirectory (Split-Path -Parent $Directory)
    Assert-TabCurbDirectory $Directory
    Remove-TabCurbFiles (Join-Path $Directory "icons") @("icon16.png", "icon48.png", "icon128.png")
    Remove-TabCurbFiles $Directory @(
        "manifest.json", "background.js", "form-observer.js", "ui.css", "ui.svg",
        "popup.html", "popup.css", "popup.js", "options.html", "options.css", "options.js"
    )
}

if ($Uninstall) {
    foreach ($Key in $RegistryKeys) {
        if (Test-Path $Key) {
            Remove-Item -Path $Key -Recurse -Force
        }
    }
    Remove-TabCurbExtensionFiles (Join-Path $InstallDir "extension")
    Remove-TabCurbFiles $InstallDir @("tabcurb-host.exe", "com.tabcurb.host.json", "com.tabcurb.host.json.lock")
    Remove-TabCurbFiles $ConfigDir @("host.json", "host.lock", "update-state.json", "update.lock")
    Write-Host "TabCurb Local Companion removed." -ForegroundColor Green
    Write-Host "Removed companion binary, local settings, and browser registrations."
    Write-Host "Your cloud backup folder (if Folder Sync was enabled) was left untouched."
    $Interactive = $false
    if (-not $Yes -and [Environment]::UserInteractive) {
        try {
            $null = $Host.UI.RawUI
            $Interactive = $true
        } catch {}
    }
    $Browser = if ($Interactive) { Find-ChromiumBrowser } else { $null }
    if ($Browser) {
        Start-Process -FilePath $Browser.Path -ArgumentList "chrome://extensions"
        Write-Host "Opened $($Browser.Name) at chrome://extensions. Click Remove on TabCurb to finish removing the extension."
    } else {
        Write-Host "Open chrome://extensions in Chrome and click Remove on TabCurb to finish removing the extension."
    }
    exit 0
}

if (-not $ExtensionId) {
    Write-Error "Usage: install.ps1 [-FromSource] [-Test] <chrome-extension-id>`n       install.ps1 -Uninstall [-Yes]`nCopy the full 32-character Extension ID from chrome://extensions or TabCurb Settings."
    exit 1
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Error "Invalid Chrome extension ID '$ExtensionId' (got $($ExtensionId.Length) chars; expected 32 lowercase letters a-p)."
    exit 1
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { "" }
$CargoToml = if ($ScriptDir) { Join-Path $ScriptDir "Cargo.toml" } else { "" }

function Get-WindowsArch {
    $arch = $null
    try {
        $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    } catch {}
    switch ($arch) {
        "arm64" { return "arm64" }
        "x64"   { return "x86_64" }
        "x86"   { return "x86" }
        default {
            if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { return "arm64" }
            if ([Environment]::Is64BitOperatingSystem) { return "x86_64" }
            return "x86"
        }
    }
}

function Get-ReleaseUrl([string]$Asset) {
    if ($Version -eq "latest") {
        return "https://github.com/$Repo/releases/latest/download/$Asset"
    }
    return "https://github.com/$Repo/releases/download/$Version/$Asset"
}

function Test-AssetChecksum([string]$SumsPath, [string]$AssetName, [string]$FilePath) {
    $Expected = $null
    foreach ($Line in Get-Content -Path $SumsPath) {
        if ($Line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            if ($Matches[2] -eq $AssetName) {
                $Expected = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $Expected) {
        throw "Checksum for $AssetName not found in SHA256SUMS.txt."
    }
    $Actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($Actual -ne $Expected) {
        throw "SHA-256 mismatch for $AssetName (expected $Expected, got $Actual)."
    }
}

function Build-FromSource {
    if (-not $CargoToml -or -not (Test-Path $CargoToml)) {
        throw "Local Cargo.toml not found for -FromSource build."
    }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
        throw "cargo not found. Install Rust from https://rustup.rs or omit -FromSource to download a prebuilt binary."
    }
    $TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $env:LOCALAPPDATA "TabCurb\target" }
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    Write-Host "Building tabcurb-host (release)..."
    $env:CARGO_TARGET_DIR = $TargetDir
    Remove-Item Env:TABCURB_UPDATE_REPO -ErrorAction SilentlyContinue
    cargo build --release --manifest-path $CargoToml
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed." }
    Copy-Item -Force (Join-Path $TargetDir "release\tabcurb-host.exe") $BinPath
}

function Download-Prebuilt {
    $Asset = "tabcurb-host-windows-$(Get-WindowsArch).exe"
    $TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("tabcurb-host-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
    try {
        $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"
        $TmpBin = Join-Path $TmpDir $Asset

        Write-Host "Downloading release checksums..."
        Invoke-WebRequest -Uri (Get-ReleaseUrl "SHA256SUMS.txt") -OutFile $SumsPath -UseBasicParsing

        Write-Host "Downloading $Asset from GitHub Releases..."
        Invoke-WebRequest -Uri (Get-ReleaseUrl $Asset) -OutFile $TmpBin -UseBasicParsing

        Test-AssetChecksum $SumsPath $Asset $TmpBin
        Move-Item -Path $TmpBin -Destination $BinPath -Force
    } finally {
        Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($FromSource) {
    Build-FromSource
} else {
    Download-Prebuilt
}

$VersionOut = ""
try { $VersionOut = (& $BinPath --version 2>$null | Out-String).Trim() } catch {}
if ($VersionOut -match '^tabcurb-host \d+\.\d+\.\d+$') {
    & $BinPath --write-manifest $ManifestPath $BinPath $ExtensionId
    if ($LASTEXITCODE -ne 0) { throw "Failed to write native host manifest." }
} else {
    $Manifest = @{
        name            = "com.tabcurb.host"
        description     = "TabCurb exact Chrome memory reporter"
        path            = $BinPath
        type            = "stdio"
        allowed_origins = @("chrome-extension://$ExtensionId/")
    } | ConvertTo-Json -Depth 3
    Set-Content -Path $ManifestPath -Value $Manifest -Encoding UTF8
}

foreach ($Key in $RegistryKeys) {
    New-Item -Path $Key -Force | Out-Null
    Set-ItemProperty -Path $Key -Name "(default)" -Value $ManifestPath
    Write-Host "Registered native host at $Key"
}

if ($Test) {
    Write-Host "Self-test (--once):"
    & $BinPath --once
}

Write-Host ""
Write-Host "Local Companion installed. Return to TabCurb Settings in Chrome and click Connect." -ForegroundColor Green
