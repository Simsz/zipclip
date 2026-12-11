# ZippyClip

A fast, lightweight, hardware-accelerated Windows clip editor built with **Rust + Tauri v2 + React/TypeScript + WebGL2 + FFmpeg (NVENC/AMF/QSV)** — designed for opening 4–6 GB recordings instantly and rendering clean `ZIPCLIP_(date)_(original)` exports in seconds.

## Downloads

Prebuilt **Windows x64** binaries (with FFmpeg & FFprobe bundled) are published automatically on the **[Releases](../../releases)** page:

- **Portable (`.zip`)**: Unzip anywhere and run `ZippyClip.exe` — no installation required.
- **Installer (`setup.exe`)**: Standard Windows NSIS installer.

## Features

- **Instant 4–6 GB Video Streaming**: Local async HTTP range server (`axum`) streams byte-ranges directly from disk without buffering into RAM, with parallel fast-seek timeline thumbnails.
- **Zoomable Timeline & Trim**: Trim clip start/end, zoom up to `20×` with virtualized on-demand frame thumbnails, jump straight to **Start** (`Home`) or the **Last 4 Seconds** (`End`), and step frame-by-frame.
- **Middle Cuts & Transitions**: Two-step `Cut Start` → `Cut End` (`C`) removal with live WebGL2 transition previews (`Hard Cut`, `Fade to Black`, `Crossfade Blend`, `OG Pixely`, `Glitch RGB`, `Whip Zoom`, `Slide Wipe`).
- **Stretched Res, Social Media & Custom Output**: Match Source, `1080p`, `1440p`, `4K`, `4:3 Stretched`, TikTok/Reels/Shorts (`1080×1920`), Instagram Square/Portrait, or custom `W × H` — preserving aspect ratio automatically or stretching freely on the canvas.
- **HUD Zoom Overlays & Game Configs**: Crop and lock zoomed HUD elements (healthbar, minimap, etc.) in front with magnetic border/object snapping, aspect-ratio lock, local per-game config library, `.json` export, and `ZC1:...` share codes.
- **Multi-Track Audio Mixer**: Detects and demuxes multi-track recordings (e.g., Game + Discord + Mic) with live VU meters, per-track gain, mute/solo, and stereo mixdown or multi-track export.
- **Text Overlays**: Resizable/rotatable styled text with a one-click **Reset Aspect Ratio** button.
- **Hardware-Accelerated Export**: Automatic `h264_nvenc` / `h264_amf` / `h264_qsv` acceleration, dynamic output file size estimation, and lossless stream copy when trim-only.

## Building Locally (Windows)

**Prerequisites:** Node.js 20+, Rust (`stable` MSVC), Visual Studio C++ Build Tools, WebView2.

```powershell
# 1. Fetch static FFmpeg & FFprobe sidecars
powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1

# 2. Install JS dependencies
npm install

# 3. Run in dev mode
npm run tauri dev

# 4. Build both NSIS installer and dist-portable/
powershell -ExecutionPolicy Bypass -File scripts/build-portable.ps1
```
