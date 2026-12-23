$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

Push-Location $repoRoot
try {
    & npm.cmd run lint
    if ($LASTEXITCODE -ne 0) {
        throw "TypeScript checks failed with exit code $LASTEXITCODE."
    }

    & npm.cmd run tauri:dev
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri development run failed with exit code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}
