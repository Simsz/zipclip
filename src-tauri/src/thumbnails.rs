use crate::ffmpeg::{configure_tokio_background_command, resolve_binary};
use crate::types::{AppState, ThumbnailEvent};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub async fn extract_thumbnails(
    app: AppHandle,
    state: Arc<AppState>,
    media_id: String,
    count: usize,
) -> Result<(), String> {
    let count = count.clamp(4, 40);
    let my_gen = state.base_thumb_gen.fetch_add(1, Ordering::SeqCst) + 1;

    let (source_path, duration, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(&media_id)
            .ok_or_else(|| "Media not found".to_string())?;
        (
            media.path.clone(),
            media.info.duration,
            reg.session_dir.clone(),
            reg.port,
        )
    };

    let thumb_dir = session_dir.join("thumbs").join(&media_id);
    tokio::fs::create_dir_all(&thumb_dir)
        .await
        .map_err(|e| format!("Failed to create thumb dir: {e}"))?;

    let ffmpeg = resolve_binary("ffmpeg");
    let sem = state.thumb_sem.clone();
    let safe_dur = duration.max(0.1);

    let mut handles = Vec::with_capacity(count);
    for idx in 0..count {
        let frac = if count == 1 {
            0.0
        } else {
            idx as f64 / count as f64
        };
        let ts = (frac * safe_dur).min((safe_dur - 0.05).max(0.0));
        let out_path = thumb_dir.join(format!("thumb_{idx:03}.jpg"));
        let permit_sem = sem.clone();
        let ffmpeg_bin = ffmpeg.clone();
        let src = source_path.clone();
        let app_handle = app.clone();
        let state_ref = state.clone();
        let m_id = media_id.clone();

        handles.push(tokio::spawn(async move {
            if state_ref.base_thumb_gen.load(Ordering::Relaxed) != my_gen {
                return;
            }
            let Ok(_permit) = permit_sem.acquire_owned().await else {
                return;
            };
            if state_ref.base_thumb_gen.load(Ordering::Relaxed) != my_gen {
                return;
            }

            let mut cmd = tokio::process::Command::new(&ffmpeg_bin);
            configure_tokio_background_command(&mut cmd);
            cmd.kill_on_drop(true);
            cmd.args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-threads",
                "1",
                "-noaccurate_seek",
                "-ss",
                &format!("{ts:.3}"),
                "-i",
            ]);
            cmd.arg(&src);
            cmd.args(["-frames:v", "1", "-vf", "scale=160:-2", "-q:v", "6", "-y"]);
            cmd.arg(&out_path);
            cmd.stdout(std::process::Stdio::null());
            cmd.stderr(std::process::Stdio::null());

            let status_res = if let Ok(mut child) = cmd.spawn() {
                let pid = child.id();
                if let Some(p) = pid {
                    state_ref.register_pid(p);
                }
                let st = child.wait().await;
                if let Some(p) = pid {
                    state_ref.unregister_pid(p);
                }
                st
            } else {
                return;
            };

            if let Ok(status) = status_res {
                if status.success() && out_path.is_file() {
                    if state_ref.base_thumb_gen.load(Ordering::Relaxed) != my_gen {
                        return;
                    }
                    {
                        let mut reg = state_ref.registry.write().await;
                        if let Some(item) = reg.items.get_mut(&m_id) {
                            item.thumbs.insert(idx, out_path.clone());
                        }
                    }
                    let url = format!("http://127.0.0.1:{port}/thumb/{m_id}/{idx}");
                    let _ = app_handle.emit(
                        "thumbnail-ready",
                        ThumbnailEvent {
                            media_id: m_id,
                            index: idx,
                            time: ts,
                            url,
                        },
                    );
                }
            }
        }));
    }

    for h in handles {
        let _ = h.await;
    }

    Ok(())
}

pub async fn extract_thumbnail_times(
    app: AppHandle,
    state: Arc<AppState>,
    media_id: String,
    times: Vec<f64>,
) -> Result<(), String> {
    let my_gen = state.zoom_thumb_gen.fetch_add(1, Ordering::SeqCst) + 1;

    let (source_path, duration, session_dir, port) = {
        let reg = state.registry.read().await;
        let media = reg
            .items
            .get(&media_id)
            .ok_or_else(|| "Media not found".to_string())?;
        (
            media.path.clone(),
            media.info.duration,
            reg.session_dir.clone(),
            reg.port,
        )
    };

    let thumb_dir = session_dir.join("thumbs").join(&media_id);
    tokio::fs::create_dir_all(&thumb_dir)
        .await
        .map_err(|e| format!("Failed to create thumb dir: {e}"))?;

    let ffmpeg = resolve_binary("ffmpeg");
    let sem = state.thumb_sem.clone();
    let safe_dur = duration.max(0.1);

    let mut handles = Vec::new();
    for raw_ts in times.into_iter().take(12) {
        let ts = raw_ts.clamp(0.0, (safe_dur - 0.05).max(0.0));
        let key = 10_000usize + (ts * 1000.0).round() as usize;

        // Fast cache check
        let already_cached = {
            let reg = state.registry.read().await;
            reg.items
                .get(&media_id)
                .and_then(|m| m.thumbs.get(&key))
                .is_some()
        };
        if already_cached {
            let url = format!("http://127.0.0.1:{port}/thumb/{media_id}/{key}");
            let _ = app.emit(
                "thumbnail-ready",
                ThumbnailEvent {
                    media_id: media_id.clone(),
                    index: key,
                    time: ts,
                    url,
                },
            );
            continue;
        }

        let out_path = thumb_dir.join(format!("thumb_t_{key}.jpg"));
        let permit_sem = sem.clone();
        let ffmpeg_bin = ffmpeg.clone();
        let src = source_path.clone();
        let app_handle = app.clone();
        let state_ref = state.clone();
        let m_id = media_id.clone();

        handles.push(tokio::spawn(async move {
            if state_ref.zoom_thumb_gen.load(Ordering::Relaxed) != my_gen {
                return;
            }
            let Ok(_permit) = permit_sem.acquire_owned().await else {
                return;
            };
            if state_ref.zoom_thumb_gen.load(Ordering::Relaxed) != my_gen {
                return;
            }

            // Re-check cache after waiting on semaphore
            {
                let reg = state_ref.registry.read().await;
                if reg
                    .items
                    .get(&m_id)
                    .and_then(|m| m.thumbs.get(&key))
                    .is_some()
                {
                    return;
                }
            }

            let mut cmd = tokio::process::Command::new(&ffmpeg_bin);
            configure_tokio_background_command(&mut cmd);
            cmd.kill_on_drop(true);
            cmd.args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-threads",
                "1",
                "-noaccurate_seek",
                "-ss",
                &format!("{ts:.3}"),
                "-i",
            ]);
            cmd.arg(&src);
            cmd.args(["-frames:v", "1", "-vf", "scale=160:-2", "-q:v", "6", "-y"]);
            cmd.arg(&out_path);
            cmd.stdout(std::process::Stdio::null());
            cmd.stderr(std::process::Stdio::null());

            let status_res = if let Ok(mut child) = cmd.spawn() {
                let pid = child.id();
                if let Some(p) = pid {
                    state_ref.register_pid(p);
                }
                let st = child.wait().await;
                if let Some(p) = pid {
                    state_ref.unregister_pid(p);
                }
                st
            } else {
                return;
            };

            if let Ok(status) = status_res {
                if status.success() && out_path.is_file() {
                    {
                        let mut reg = state_ref.registry.write().await;
                        if let Some(item) = reg.items.get_mut(&m_id) {
                            item.thumbs.insert(key, out_path.clone());
                        }
                    }
                    let url = format!("http://127.0.0.1:{port}/thumb/{m_id}/{key}");
                    let _ = app_handle.emit(
                        "thumbnail-ready",
                        ThumbnailEvent {
                            media_id: m_id,
                            index: key,
                            time: ts,
                            url,
                        },
                    );
                }
            }
        }));
    }

    for h in handles {
        let _ = h.await;
    }

    Ok(())
}
