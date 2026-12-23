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

    & npm.cmd run tauri:build
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri production build failed with exit code $LASTEXITCODE."
    }

    Write-Host "Production installers are in $(Join-Path $repoRoot 'src-tauri\target\release\bundle')."
}
finally {
    Pop-Location
}
