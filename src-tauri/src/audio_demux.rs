use crate::diag_log;
use crate::ffmpeg::{configure_tokio_command, resolve_binary};
use crate::types::{AppState, AudioTrackStream, MediaPrepProgress};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

fn emit_prep(app: &AppHandle, stage: &str, detail: &str, percent: f64, speed: &str, eta_sec: f64) {
    let _ = app.emit(
        "media-prep-progress",
        MediaPrepProgress {
            stage: stage.to_string(),
            detail: detail.to_string(),
            percent,
            speed: speed.to_string(),
            eta_sec,
        },
    );
}

async fn run_tracked_ffmpeg(
    app: &AppHandle,
    state: &Arc<AppState>,
    mut cmd: tokio::process::Command,
    stage: &str,
    detail: &str,
    duration_sec: f64,
) -> Result<(), String> {
    cmd.kill_on_drop(true);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    emit_prep(app, stage, detail, 0.0, "", 0.0);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg ({stage}): {e}"))?;

    let pid = child.id();
    if let Some(p) = pid {
        state.register_pid(p);
        if let Ok(mut guard) = state.prep_child_pid.lock() {
            *guard = Some(p);
        }
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(err) = stderr {
            let mut reader = BufReader::new(err);
            let _ = reader.read_to_string(&mut buf).await;
        }
        buf
    });

    let started = Instant::now();
    let safe_dur = duration_sec.max(0.1);
    let mut last_emit = Instant::now();
    let mut cur_speed = String::new();
    let mut cur_time_sec = 0.0f64;

    if let Some(out) = stdout {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if state.prep_cancel.load(Ordering::SeqCst) {
                let _ = child.kill().await;
                break;
            }
            if let Some((k, v)) = line.split_once('=') {
                match k.trim() {
                    "speed" => cur_speed = crate::exporter::format_speed_label(v),
                    "out_time_us" => {
                        if let Ok(us) = v.trim().parse::<f64>() {
                            cur_time_sec = us / 1_000_000.0;
                        }
                    }
                    "progress" => {
                        if last_emit.elapsed().as_millis() >= 120 || v.trim() == "end" {
                            last_emit = Instant::now();
                            let pct = ((cur_time_sec / safe_dur) * 100.0).clamp(0.0, 99.5);
                            let elapsed = started.elapsed().as_secs_f64();
                            let eta = if pct > 1.0 {
                                elapsed * (100.0 - pct) / pct
                            } else {
                                0.0
                            };
                            emit_prep(
                                app,
                                stage,
                                detail,
                                if v.trim() == "end" { 100.0 } else { pct },
                                &cur_speed,
                                eta,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("FFmpeg wait failed ({stage}): {e}"))?;

    if let Some(p) = pid {
        state.unregister_pid(p);
        if let Ok(mut guard) = state.prep_child_pid.lock() {
            if *guard == Some(p) {
                *guard = None;
            }
        }
    }

    let stderr_text = stderr_handle.await.unwrap_or_default();

    if state.prep_cancel.load(Ordering::SeqCst) {
        return Err("Cancelled by user".to_string());
    }

    if !status.success() {
        return Err(format!("FFmpeg {stage} failed: {stderr_text}"));
    }

    Ok(())
}

pub async fn prepare_audio_tracks(
    app: AppHandle,
    state: Arc<AppState>,
    media_id: &str,
) -> Result<Vec<AudioTrackStream>, String> {
    let (source_path, has_preview, info, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(media_id)
            .ok_or_else(|| "Media not found".to_string())?;
        (
            media.path.clone(),
            media.preview_path.is_some(),
            media.info.clone(),
            reg.session_dir.clone(),
            reg.port,
        )
    };

    if info.audio_tracks.is_empty() {
        return Ok(Vec::new());
    }

    // Fast path: 1 track already inside a playable MP4/preview stream (remux already produced AAC/MP3 track 0)
    if info.audio_tracks.len() == 1 {
        let codec = info.audio_tracks[0].codec.as_str();
        if has_preview || (!info.needs_remux && matches!(codec, "aac" | "mp3" | "opus" | "vorbis")) {
            diag_log::log_info(
                "audio",
                &format!("Fast-path single audio track (codec={codec}, has_preview={has_preview})"),
            );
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

    let started = Instant::now();
    let ffmpeg = resolve_binary("ffmpeg");
    let mut cmd = tokio::process::Command::new(&ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]);
    cmd.arg(&source_path);
    cmd.args(["-progress", "pipe:1", "-nostats"]);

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

    if let Err(err) = run_tracked_ffmpeg(
        &app,
        &state,
        cmd,
        "audio",
        &format!("Extracting {} audio tracks...", info.audio_tracks.len()),
        info.duration,
    )
    .await
    {
        for (_, p) in &out_paths {
            let _ = tokio::fs::remove_file(p).await;
        }
        diag_log::log_warn("audio", &err);
        return Err(err);
    }

    diag_log::log_info(
        "audio",
        &format!(
            "Demuxed {} audio tracks in {:.2}s",
            out_paths.len(),
            started.elapsed().as_secs_f64()
        ),
    );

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

fn build_proxy_command(
    ffmpeg: &PathBuf,
    source_path: &PathBuf,
    remux_path: &PathBuf,
    enc: &str,
    use_hwaccel: bool,
) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
    if use_hwaccel {
        cmd.args(["-hwaccel", "auto"]);
    }
    cmd.arg("-i").arg(source_path);
    cmd.args(["-map", "0:v:0", "-map", "0:a:0?"]);
    // Fast 720p-capped proxy for smooth live preview; final export still reads full-res original!
    cmd.args(["-vf", "scale='min(1280,iw)':-2,format=yuv420p", "-c:v", enc]);
    match enc {
        "h264_nvenc" => {
            cmd.args(["-preset", "p1", "-cq", "26"]);
        }
        "h264_amf" => {
            cmd.args(["-quality", "speed", "-rc", "cqp", "-qp_i", "26", "-qp_p", "26"]);
        }
        "h264_qsv" => {
            cmd.args(["-preset", "veryfast", "-global_quality", "26"]);
        }
        _ => {
            cmd.args(["-preset", "ultrafast", "-crf", "26"]);
        }
    }
    cmd.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2", "-progress", "pipe:1", "-nostats"]);
    cmd.arg(remux_path);
    cmd
}

pub async fn remux_for_preview(
    app: AppHandle,
    state: Arc<AppState>,
    media_id: String,
    force_transcode: bool,
) -> Result<String, String> {
    state.prep_cancel.store(false, Ordering::SeqCst);

    let (source_path, info, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(&media_id)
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

    let suffix = if force_transcode { "proxy" } else { "remux" };
    let remux_path = remux_dir.join(format!("{media_id}_{suffix}.mp4"));
    let ffmpeg = resolve_binary("ffmpeg");
    let started = Instant::now();

    let copyable_codec = matches!(info.video_codec.as_str(), "h264" | "hevc" | "vp9" | "av1");

    let mut used_copy = false;
    if !force_transcode && copyable_codec {
        let mut cmd = tokio::process::Command::new(&ffmpeg);
        configure_tokio_command(&mut cmd);
        cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]);
        cmd.arg(&source_path);
        cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy"]);
        if info.video_codec == "hevc" {
            cmd.args(["-tag:v", "hvc1"]);
        }
        let first_audio_codec = info.audio_tracks.first().map(|a| a.codec.as_str()).unwrap_or("");
        if matches!(first_audio_codec, "aac" | "mp3") {
            cmd.args(["-c:a", "copy"]);
        } else {
            cmd.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
        }
        cmd.args(["-progress", "pipe:1", "-nostats"]);
        cmd.arg(&remux_path);

        diag_log::log_info(
            "remux",
            &format!(
                "Starting lossless container remux for '{}' (vcodec={}, acodec={})",
                info.file_name, info.video_codec, first_audio_codec
            ),
        );

        match run_tracked_ffmpeg(
            &app,
            &state,
            cmd,
            "remuxing",
            "Remuxing container...",
            info.duration,
        )
        .await
        {
            Ok(()) => {
                used_copy = true;
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&remux_path).await;
                if state.prep_cancel.load(Ordering::SeqCst) {
                    diag_log::log_warn("remux", "Lossless remux cancelled by user");
                    return Err(err);
                }
                diag_log::log_warn(
                    "remux",
                    &format!("Lossless container copy failed, falling back to GPU proxy: {err}"),
                );
            }
        }
    }

    if !used_copy {
        let enc = {
            let guard = state.encoder.read().await;
            guard
                .as_ref()
                .map(|e| e.encoder.clone())
                .unwrap_or_else(|| "libx264".to_string())
        };
        diag_log::log_info(
            "proxy",
            &format!(
                "Starting 720p preview proxy for '{}' (src_codec={}, enc={})",
                info.file_name, info.video_codec, enc
            ),
        );

        let hw_cmd = build_proxy_command(&ffmpeg, &source_path, &remux_path, &enc, true);
        if let Err(err) = run_tracked_ffmpeg(
            &app,
            &state,
            hw_cmd,
            "proxying",
            "Building fast 720p preview proxy (original 4K kept for export)...",
            info.duration,
        )
        .await
        {
            let _ = tokio::fs::remove_file(&remux_path).await;
            if state.prep_cancel.load(Ordering::SeqCst) {
                diag_log::log_warn("proxy", "Preview proxy cancelled by user");
                return Err(err);
            }
            diag_log::log_warn(
                "proxy",
                &format!("hwaccel proxy attempt failed ({err}), retrying with CPU decode"),
            );
            let sw_dec_cmd = build_proxy_command(&ffmpeg, &source_path, &remux_path, &enc, false);
            if let Err(err2) = run_tracked_ffmpeg(
                &app,
                &state,
                sw_dec_cmd,
                "proxying",
                "Building preview proxy (compatible mode)...",
                info.duration,
            )
            .await
            {
                let _ = tokio::fs::remove_file(&remux_path).await;
                diag_log::log_warn("proxy", &format!("Proxy failed: {err2}"));
                return Err(err2);
            }
        }
    }

    diag_log::log_info(
        if used_copy { "remux" } else { "proxy" },
        &format!(
            "Preview ready in {:.2}s (used_copy={}) -> '{}'",
            started.elapsed().as_secs_f64(),
            used_copy,
            remux_path.display()
        ),
    );

    {
        let mut reg = state.registry.write().await;
        if let Some(media) = reg.items.get_mut(&media_id) {
            // Keep `media.path` as the untouched original source for Export/Thumbnails!
            media.preview_path = Some(remux_path);
            media.info.needs_remux = false;
        }
    }

    Ok(format!("http://127.0.0.1:{port}/media/{media_id}"))
}
