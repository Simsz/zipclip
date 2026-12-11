$ErrorActionPreference = "Stop"

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root

try {
    $ffmpegSrc = Join-Path $root "src-tauri\binaries\ffmpeg-x86_64-pc-windows-msvc.exe"
    $ffprobeSrc = Join-Path $root "src-tauri\binaries\ffprobe-x86_64-pc-windows-msvc.exe"
    if (-not ((Test-Path $ffmpegSrc) -and (Test-Path $ffprobeSrc))) {
        Write-Host "FFmpeg sidecars missing; fetching..."
        & (Join-Path $PSScriptRoot "fetch-ffmpeg.ps1")
        if ($LASTEXITCODE -ne 0) {
            throw "fetch-ffmpeg.ps1 failed with exit code $LASTEXITCODE"
        }
    }

    Write-Host "Building ZippyClip release & NSIS installer..."
    npm run tauri build
    if ($LASTEXITCODE -ne 0) {
        throw "tauri build failed with exit code $LASTEXITCODE"
    }

    $portableDir = Join-Path $root "dist-portable"
    if (Test-Path $portableDir) {
        Remove-Item $portableDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $portableDir | Out-Null

    $exeSrc = Join-Path $root "src-tauri\target\release\zippyclip.exe"
    if (-not (Test-Path $exeSrc)) {
        throw "Expected release executable not found at $exeSrc"
    }
    Copy-Item $exeSrc -Destination (Join-Path $portableDir "ZippyClip.exe") -Force
    Copy-Item $ffmpegSrc -Destination (Join-Path $portableDir "ffmpeg.exe") -Force
    Copy-Item $ffprobeSrc -Destination (Join-Path $portableDir "ffprobe.exe") -Force

    Write-Host ""
    Write-Host "Portable build ready at: $portableDir"
    Get-ChildItem $portableDir | Format-Table Name, Length
}
finally {
    Pop-Location
}
