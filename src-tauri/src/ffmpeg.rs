use crate::types::{AudioTrackInfo, EncoderInfo, MediaInfo};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
pub const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x00004000;

pub fn configure_command(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

pub fn configure_tokio_command(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

pub fn configure_tokio_background_command(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
}

pub fn resolve_binary(name: &str) -> PathBuf {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            let candidates = [
                dir.join(format!("{name}.exe")),
                dir.join(format!("{name}-x86_64-pc-windows-msvc.exe")),
                dir.join("binaries")
                    .join(format!("{name}-x86_64-pc-windows-msvc.exe")),
                dir.join("binaries").join(format!("{name}.exe")),
            ];
            for c in candidates {
                if c.is_file() {
                    return c;
                }
            }
        }
    }

    let manifest_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join(format!("{name}-x86_64-pc-windows-msvc.exe"));
    if manifest_candidate.is_file() {
        return manifest_candidate;
    }

    let manifest_plain = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join(format!("{name}.exe"));
    if manifest_plain.is_file() {
        return manifest_plain;
    }

    PathBuf::from(name)
}

pub fn probe_gpu_encoder() -> EncoderInfo {
    let ffmpeg = resolve_binary("ffmpeg");
    let candidates = [
        ("h264_nvenc", "NVIDIA NVENC (GPU)", true),
        ("h264_amf", "AMD AMF (GPU)", true),
        ("h264_qsv", "Intel QuickSync (GPU)", true),
    ];

    for (enc, label, is_hw) in candidates {
        let mut cmd = Command::new(&ffmpeg);
        configure_command(&mut cmd);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=256x256:d=0.04",
            "-frames:v",
            "1",
            "-c:v",
            enc,
            "-f",
            "null",
            "-",
        ]);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                return EncoderInfo {
                    encoder: enc.to_string(),
                    display_name: label.to_string(),
                    is_hardware: is_hw,
                };
            }
        }
    }

    EncoderInfo {
        encoder: "libx264".to_string(),
        display_name: "x264 (CPU)".to_string(),
        is_hardware: false,
    }
}

fn parse_fps(rate_str: &str) -> f64 {
    if let Some((num_s, den_s)) = rate_str.split_once('/') {
        let num: f64 = num_s.parse().unwrap_or(0.0);
        let den: f64 = den_s.parse().unwrap_or(1.0);
        if den > 0.0 && num > 0.0 {
            return (num / den * 1000.0).round() / 1000.0;
        }
    }
    rate_str.parse::<f64>().unwrap_or(60.0)
}

pub fn probe_media(path: &Path, media_id: &str, port: u16) -> Result<MediaInfo, String> {
    if !path.is_file() {
        return Err(format!("File does not exist: {}", path.display()));
    }

    let ffprobe = resolve_binary("ffprobe");
    let mut cmd = Command::new(&ffprobe);
    configure_command(&mut cmd);
    cmd.args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ]);
    cmd.arg(path);

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to launch ffprobe: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe failed: {stderr}"));
    }

    let json: Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Failed to parse ffprobe JSON: {e}"))?;

    let format = json.get("format").cloned().unwrap_or(Value::Null);
    let streams = json
        .get("streams")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();

    let duration_format = format
        .get("duration")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);

    let container_format = format
        .get("format_name")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    let file_size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("clip.mp4")
        .to_string();

    let mut width = 1920u32;
    let mut height = 1080u32;
    let mut fps = 60.0f64;
    let mut video_codec = String::from("h264");
    let mut video_duration = 0.0f64;
    let mut found_video = false;
    let mut audio_tracks = Vec::new();
    let mut audio_idx = 0usize;

    for stream in &streams {
        let codec_type = stream
            .get("codec_type")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if codec_type == "video" && !found_video {
            found_video = true;
            width = stream.get("width").and_then(|v| v.as_u64()).unwrap_or(1920) as u32;
            height = stream
                .get("height")
                .and_then(|v| v.as_u64())
                .unwrap_or(1080) as u32;
            video_codec = stream
                .get("codec_name")
                .and_then(|v| v.as_str())
                .unwrap_or("h264")
                .to_string();
            let rate = stream
                .get("avg_frame_rate")
                .and_then(|v| v.as_str())
                .filter(|s| *s != "0/0")
                .or_else(|| stream.get("r_frame_rate").and_then(|v| v.as_str()))
                .unwrap_or("60/1");
            fps = parse_fps(rate);
            if fps <= 1.0 || fps > 240.0 {
                fps = 60.0;
            }
            video_duration = stream
                .get("duration")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(0.0);
        } else if codec_type == "audio" {
            let stream_index = stream.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let codec = stream
                .get("codec_name")
                .and_then(|v| v.as_str())
                .unwrap_or("aac")
                .to_string();
            let channels = stream.get("channels").and_then(|v| v.as_u64()).unwrap_or(2) as u32;
            let sample_rate = stream
                .get("sample_rate")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(48000);
            let tags = stream.get("tags");
            let title_tag = tags
                .and_then(|t| t.get("title").or_else(|| t.get("TITLE")))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let language = tags
                .and_then(|t| t.get("language").or_else(|| t.get("LANGUAGE")))
                .and_then(|v| v.as_str())
                .unwrap_or("und")
                .to_string();

            let title = if title_tag.is_empty() {
                format!("Track {}", audio_idx + 1)
            } else {
                title_tag
            };

            audio_tracks.push(AudioTrackInfo {
                index: audio_idx,
                stream_index,
                title,
                language,
                codec,
                channels,
                sample_rate,
            });
            audio_idx += 1;
        }
    }

    if !found_video {
        return Err("No video stream found in this file".to_string());
    }

    let duration = if duration_format > 0.0 {
        duration_format
    } else {
        video_duration
    };

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let browser_container = matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "webm");
    let browser_vcodec = matches!(video_codec.as_str(), "h264" | "hevc" | "vp8" | "vp9" | "av1");
    let needs_remux = !(browser_container && browser_vcodec);

    Ok(MediaInfo {
        media_id: media_id.to_string(),
        path: path.to_string_lossy().to_string(),
        file_name,
        file_size,
        duration,
        width,
        height,
        fps,
        video_codec,
        container_format,
        stream_url: format!("http://127.0.0.1:{port}/media/{media_id}"),
        needs_remux,
        audio_tracks,
    })
}
