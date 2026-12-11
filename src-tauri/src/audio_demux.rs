use crate::ffmpeg::{configure_tokio_command, resolve_binary};
use crate::types::{AppState, AudioTrackStream};
use std::sync::Arc;

pub async fn prepare_audio_tracks(
    state: Arc<AppState>,
    media_id: &str,
) -> Result<Vec<AudioTrackStream>, String> {
    let (source_path, info, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(media_id)
            .ok_or_else(|| "Media not found".to_string())?;
        (
            media.path.clone(),
            media.info.clone(),
            reg.session_dir.clone(),
            reg.port,
        )
    };

    if info.audio_tracks.is_empty() {
        return Ok(Vec::new());
    }

    // Fast path: 1 track with browser-compatible codec and container
    if info.audio_tracks.len() == 1 && !info.needs_remux {
        let codec = info.audio_tracks[0].codec.as_str();
        if matches!(codec, "aac" | "mp3" | "opus" | "vorbis") {
            return Ok(vec![AudioTrackStream {
                index: 0,
                url: None,
                use_video_element: true,
            }]);
        }
    }

    let audio_dir = session_dir.join("audio").join(media_id);
    tokio::fs::create_dir_all(&audio_dir)
        .await
        .map_err(|e| format!("Failed to create audio demux dir: {e}"))?;

    // Single-pass multi-output ffmpeg extraction for instant demuxing of all tracks
    let ffmpeg = resolve_binary("ffmpeg");
    let mut cmd = tokio::process::Command::new(&ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]);
    cmd.arg(&source_path);

    let mut out_paths = Vec::with_capacity(info.audio_tracks.len());
    for track in &info.audio_tracks {
        let out_file = audio_dir.join(format!("track_{}.m4a", track.index));
        cmd.arg("-vn")
            .arg("-map")
            .arg(format!("0:a:{}", track.index));
        if track.codec == "aac" {
            cmd.args(["-c:a", "copy"]);
        } else {
            cmd.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
        }
        cmd.arg(&out_file);
        out_paths.push((track.index, out_file));
    }

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to demux audio tracks: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Audio demux failed: {stderr}"));
    }

    let mut streams = Vec::with_capacity(out_paths.len());
    {
        let mut reg = state.registry.write().await;
        if let Some(media) = reg.items.get_mut(media_id) {
            for (idx, path) in &out_paths {
                media.audio_files.insert(*idx, path.clone());
                streams.push(AudioTrackStream {
                    index: *idx,
                    url: Some(format!("http://127.0.0.1:{port}/audio/{media_id}/{idx}")),
                    use_video_element: false,
                });
            }
        }
    }

    Ok(streams)
}

pub async fn remux_for_preview(state: Arc<AppState>, media_id: &str) -> Result<String, String> {
    let (source_path, info, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(media_id)
            .ok_or_else(|| "Media not found".to_string())?;
        (
            media.path.clone(),
            media.info.clone(),
            reg.session_dir.clone(),
            reg.port,
        )
    };

    let remux_dir = session_dir.join("remux");
    tokio::fs::create_dir_all(&remux_dir)
        .await
        .map_err(|e| format!("Failed to create remux dir: {e}"))?;

    let remux_path = remux_dir.join(format!("{media_id}.mp4"));
    let ffmpeg = resolve_binary("ffmpeg");
    let mut cmd = tokio::process::Command::new(&ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]);
    cmd.arg(&source_path);

    // If video codec is already h264, stream-copy video for near-instant remuxing!
    if info.video_codec == "h264" {
        cmd.args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
        ]);
    } else {
        let enc = {
            let guard = state.encoder.read().await;
            guard
                .as_ref()
                .map(|e| e.encoder.clone())
                .unwrap_or_else(|| "libx264".to_string())
        };
        cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-c:v", &enc]);
        if enc == "h264_nvenc" {
            cmd.args(["-preset", "p1", "-cq", "24"]);
        } else {
            cmd.args(["-preset", "ultrafast", "-crf", "24"]);
        }
        cmd.args(["-c:a", "aac", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
    }
    cmd.arg(&remux_path);

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Remux failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Remux failed: {stderr}"));
    }

    {
        let mut reg = state.registry.write().await;
        if let Some(media) = reg.items.get_mut(media_id) {
            media.path = remux_path;
            media.info.needs_remux = false;
        }
    }

    Ok(format!("http://127.0.0.1:{port}/media/{media_id}"))
}
