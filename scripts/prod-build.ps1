$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$releaseExecutable = Join-Path $repoRoot 'src-tauri\target\release\cadence-studio.exe'

if (Test-Path $releaseExecutable) {
    $runningReleaseApp = Get-CimInstance Win32_Process -Filter "Name = 'cadence-studio.exe'" |
        Where-Object { $_.ExecutablePath -eq $releaseExecutable }
    if ($runningReleaseApp) {
        throw "Close the running release app before rebuilding: $releaseExecutable"
    }
}

Push-Location $repoRoot
try {
    & npm.cmd run lint
    if ($LASTEXITCODE -ne 0) {
        throw "TypeScript checks failed with exit code $LASTEXITCODE."
    }

    $buildStartedAt = Get-Date
    & npm.cmd run tauri:build
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri production build failed with exit code $LASTEXITCODE."
    }

    $packageVersion = (Get-Content (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
    $tauriVersion = (Get-Content (Join-Path $repoRoot 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
    if ($packageVersion -ne $tauriVersion) {
        throw "Package version $packageVersion does not match Tauri version $tauriVersion after building."
    }

    $bundleRoot = Join-Path $repoRoot 'src-tauri\target\release\bundle'
    $installers = @(
        (Join-Path $bundleRoot "msi\Cadence Studio_${tauriVersion}_x64_en-US.msi"),
        (Join-Path $bundleRoot "nsis\Cadence Studio_${tauriVersion}_x64-setup.exe")
    )
    foreach ($installerPath in $installers) {
        if (!(Test-Path -LiteralPath $installerPath -PathType Leaf)) {
            throw "Expected installer for version $tauriVersion was not created: $installerPath"
        }

        $installer = Get-Item -LiteralPath $installerPath
        if ($installer.LastWriteTime -lt $buildStartedAt) {
            throw "Installer was not updated by this build: $installerPath"
        }
        Write-Host "Built installer: $installerPath"
    }
    Write-Host "Build version: $tauriVersion. Older versioned installers remain in the bundle folders."
}
finally {
    Pop-Location
}
