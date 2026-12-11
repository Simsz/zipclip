param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$binDir = Join-Path $root "src-tauri\binaries"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

$ffmpegDest = Join-Path $binDir "ffmpeg-x86_64-pc-windows-msvc.exe"
$ffprobeDest = Join-Path $binDir "ffprobe-x86_64-pc-windows-msvc.exe"

if ((-not $Force) -and (Test-Path $ffmpegDest) -and (Test-Path $ffprobeDest)) {
    Write-Host "FFmpeg sidecars already present in src-tauri/binaries/."
    exit 0
}

$zipPath = Join-Path $env:TEMP "ffmpeg-win64-gpl.zip"
$extractDir = Join-Path $env:TEMP "ffmpeg-win64-extract"

if (Test-Path $extractDir) {
    Remove-Item $extractDir -Recurse -Force
}

Write-Host "Downloading static Windows x64 FFmpeg (BtbN GPL build)..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest `
    -Uri "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" `
    -OutFile $zipPath `
    -UseBasicParsing

Write-Host "Extracting ffmpeg.exe and ffprobe.exe..."
Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

$ffmpegSrc = Get-ChildItem -Path $extractDir -Filter "ffmpeg.exe" -Recurse | Select-Object -First 1
$ffprobeSrc = Get-ChildItem -Path $extractDir -Filter "ffprobe.exe" -Recurse | Select-Object -First 1

if (-not $ffmpegSrc -or -not $ffprobeSrc) {
    throw "ffmpeg.exe or ffprobe.exe not found inside downloaded archive."
}

Copy-Item $ffmpegSrc.FullName -Destination $ffmpegDest -Force
Copy-Item $ffprobeSrc.FullName -Destination $ffprobeDest -Force

Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue

Write-Host "FFmpeg sidecars ready at: $binDir"
