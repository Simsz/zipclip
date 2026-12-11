mod audio_demux;
mod diag_log;
mod exporter;
mod ffmpeg;
mod media_server;
mod presets;
mod thumbnails;
mod types;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{RwLock, Semaphore};
use types::{
    AppSettings, AppState, AudioTrackStream, EncoderInfo, ExportRequest, ExportResult, GameConfig,
    MediaInfo, MediaRegistry, RegisteredMedia,
};

#[tauri::command]
async fn get_encoder_info(state: State<'_, Arc<AppState>>) -> Result<EncoderInfo, String> {
    {
        let guard = state.encoder.read().await;
        if let Some(enc) = guard.as_ref() {
            return Ok(enc.clone());
        }
    }
    let probed = tokio::task::spawn_blocking(ffmpeg::probe_gpu_encoder)
        .await
        .map_err(|e| format!("Encoder probe panic: {e}"))?;
    {
        let mut guard = state.encoder.write().await;
        *guard = Some(probed.clone());
    }
    Ok(probed)
}

#[tauri::command]
async fn open_media(
    path: String,
    state: State<'_, Arc<AppState>>,
) -> Result<MediaInfo, String> {
    // Cancel any leftover background thumbnail or remux jobs from the previous clip
    state.base_thumb_gen.fetch_add(1, Ordering::SeqCst);
    state.zoom_thumb_gen.fetch_add(1, Ordering::SeqCst);
    state.kill_prep_child();
    state.prep_cancel.store(false, Ordering::SeqCst);

    let media_id = uuid::Uuid::new_v4().to_string();
    let port = {
        let reg = state.registry.read().await;
        reg.port
    };
    let path_buf = PathBuf::from(&path);
    let m_id_clone = media_id.clone();

    let t0 = Instant::now();
    let info = tokio::task::spawn_blocking(move || ffmpeg::probe_media(&path_buf, &m_id_clone, port))
        .await
        .map_err(|e| format!("Probe task panic: {e}"))??;

    diag_log::log_info(
        "probe",
        &format!(
            "Opened '{}' ({}x{}, codec={}, container={}, dur={:.1}s, size={}B, audio_tracks={}, needs_remux={}) in {:.2}s",
            info.file_name,
            info.width,
            info.height,
            info.video_codec,
            info.container_format,
            info.duration,
            info.file_size,
            info.audio_tracks.len(),
            info.needs_remux,
            t0.elapsed().as_secs_f64()
        ),
    );

    {
        let mut reg = state.registry.write().await;
        reg.items.insert(
            media_id,
            RegisteredMedia {
                path: PathBuf::from(&path),
                preview_path: None,
                info: info.clone(),
                audio_files: HashMap::new(),
                thumbs: HashMap::new(),
            },
        );
    }

    Ok(info)
}

#[tauri::command]
async fn request_thumbnails(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_id: String,
    count: Option<usize>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::spawn(async move {
        let _ = thumbnails::extract_thumbnails(app, st, media_id, count.unwrap_or(20)).await;
    });
    Ok(())
}

#[tauri::command]
async fn request_thumbnail_times(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_id: String,
    times: Vec<f64>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::spawn(async move {
        let _ = thumbnails::extract_thumbnail_times(app, st, media_id, times).await;
    });
    Ok(())
}

#[tauri::command]
async fn prepare_audio(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<Vec<AudioTrackStream>, String> {
    audio_demux::prepare_audio_tracks(app, state.inner().clone(), &media_id).await
}

#[tauri::command]
async fn remux_media_for_preview(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    media_id: String,
    force_transcode: Option<bool>,
) -> Result<String, String> {
    audio_demux::remux_for_preview(
        app,
        state.inner().clone(),
        media_id,
        force_transcode.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn cancel_media_load(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    diag_log::log_warn("load", "User cancelled active clip load / remux");
    state.kill_prep_child();
    Ok(())
}

#[tauri::command]
async fn open_debug_log() -> Result<String, String> {
    let path = diag_log::ensure_log_exists();
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("cmd");
        ffmpeg::configure_command(&mut cmd);
        cmd.args(["/C", "start", ""])
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to open debug log: {e}"))?;
    }
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
async fn preview_output_filename(
    source_path: String,
    output_dir: Option<String>,
    custom_file_name: Option<String>,
) -> Result<String, String> {
    let src = PathBuf::from(&source_path);
    let out_dir = output_dir.map(PathBuf::from);
    let out = exporter::build_output_path(&src, out_dir.as_deref(), custom_file_name.as_deref());
    Ok(out.to_string_lossy().to_string())
}

#[tauri::command]
async fn start_export(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: ExportRequest,
) -> Result<ExportResult, String> {
    let enc = get_encoder_info(state.clone()).await?;
    let st = state.inner().clone();
    exporter::run_export(request, enc, st, move |prog| {
        let _ = app.emit("export-progress", prog);
    })
    .await
}

#[tauri::command]
async fn cancel_export(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.export_cancel.store(true, Ordering::SeqCst);
    let pid_opt = { *state.export_child_pid.lock().await };
    if let Some(pid) = pid_opt {
        #[cfg(windows)]
        {
            let mut cmd = std::process::Command::new("taskkill");
            ffmpeg::configure_command(&mut cmd);
            let _ = cmd.args(["/PID", &pid.to_string(), "/F", "/T"]).output();
        }
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let normalized = path.replace('/', "\\");
        let mut cmd = std::process::Command::new("explorer.exe");
        cmd.raw_arg(format!("/select,\"{normalized}\""));
        cmd.spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn copy_file_to_clipboard(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let normalized = path.replace('/', "\\");
        if !std::path::Path::new(&normalized).exists() {
            return Err(format!("File not found: {normalized}"));
        }
        let mut cmd = std::process::Command::new("powershell.exe");
        ffmpeg::configure_command(&mut cmd);
        cmd.env("ZIPCLIP_CLIP_PATH", &normalized);
        cmd.args([
            "-NoProfile",
            "-STA",
            "-Command",
            "Add-Type -AssemblyName System.Windows.Forms; $col = New-Object System.Collections.Specialized.StringCollection; [void]$col.Add($env:ZIPCLIP_CLIP_PATH); [System.Windows.Forms.Clipboard]::SetFileDropList($col)",
        ]);
        let out = cmd
            .output()
            .map_err(|e| format!("Failed to copy file to clipboard: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("Clipboard copy failed: {err}"));
        }
    }
    Ok(())
}

#[tauri::command]
async fn read_image_data_url(path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.is_file() {
            return Err("Image file not found".to_string());
        }
        let meta = std::fs::metadata(&p).map_err(|e| format!("Stat failed: {e}"))?;
        if meta.len() > 25 * 1024 * 1024 {
            return Err("Watermark image exceeds 25 MB limit".to_string());
        }
        let bytes = std::fs::read(&p).map_err(|e| format!("Read failed: {e}"))?;
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_ascii_lowercase();
        let mime = match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            _ => "image/png",
        };
        Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
    })
    .await
    .map_err(|e| format!("Image load task failed: {e}"))?
}

#[tauri::command]
async fn get_app_settings() -> Result<AppSettings, String> {
    Ok(presets::load_app_settings())
}

#[tauri::command]
async fn save_app_settings(settings: AppSettings) -> Result<(), String> {
    presets::save_app_settings(&settings)
}

#[tauri::command]
async fn list_game_configs() -> Result<Vec<GameConfig>, String> {
    let dir = presets::get_presets_dir();
    Ok(presets::list_configs_in_dir(&dir))
}

#[tauri::command]
async fn save_game_config(config: GameConfig) -> Result<GameConfig, String> {
    let dir = presets::get_presets_dir();
    presets::save_config_to_dir(&dir, config)
}

#[tauri::command]
async fn delete_game_config(id: String) -> Result<(), String> {
    let dir = presets::get_presets_dir();
    presets::delete_config_in_dir(&dir, &id)
}

#[tauri::command]
async fn encode_share_code(config: GameConfig) -> Result<String, String> {
    presets::encode_share_code(&config)
}

#[tauri::command]
async fn decode_share_code(code: String) -> Result<GameConfig, String> {
    presets::decode_share_code(&code)
}

#[tauri::command]
async fn export_config_file(config: GameConfig, path: String) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Serialize error: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Write error: {e}"))
}

#[tauri::command]
async fn import_config_file(path: String) -> Result<GameConfig, String> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("Read error: {e}"))?;
    serde_json::from_str::<GameConfig>(&text).map_err(|e| format!("Invalid config JSON: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let session_dir = std::env::temp_dir().join(format!("zippyclip_session_{}", uuid::Uuid::new_v4()));
    let _ = std::fs::create_dir_all(&session_dir);

    let registry = Arc::new(RwLock::new(MediaRegistry {
        port: 0,
        items: HashMap::new(),
        session_dir: session_dir.clone(),
    }));

    let state = Arc::new(AppState {
        registry: registry.clone(),
        encoder: Arc::new(RwLock::new(None)),
        export_cancel: Arc::new(AtomicBool::new(false)),
        export_child_pid: Arc::new(tokio::sync::Mutex::new(None)),
        prep_cancel: Arc::new(AtomicBool::new(false)),
        prep_child_pid: Arc::new(std::sync::Mutex::new(None)),
        active_pids: Arc::new(std::sync::Mutex::new(HashSet::new())),
        thumb_sem: Arc::new(Semaphore::new(2)),
        base_thumb_gen: Arc::new(AtomicU64::new(0)),
        zoom_thumb_gen: Arc::new(AtomicU64::new(0)),
    });

    diag_log::log_info("app", "ZippyClip starting up");

    let state_for_setup = state.clone();
    let state_for_window = state.clone();
    let state_for_run = state.clone();
    let session_dir_win = session_dir.clone();
    let session_dir_run = session_dir.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state.clone())
        .setup(move |app| {
            let reg_clone = registry.clone();
            let enc_state = state_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                let _ = media_server::start_media_server(reg_clone).await;
                let t0 = Instant::now();
                let probed = tokio::task::spawn_blocking(ffmpeg::probe_gpu_encoder).await;
                if let Ok(enc) = probed {
                    diag_log::log_info(
                        "startup",
                        &format!(
                            "Encoder probe finished in {:.2}s: {} ({})",
                            t0.elapsed().as_secs_f64(),
                            enc.display_name,
                            enc.encoder
                        ),
                    );
                    let mut guard = enc_state.encoder.write().await;
                    *guard = Some(enc);
                }
            });

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("ZippyClip");
            }
            Ok(())
        })
        .on_window_event(move |win, event| {
            if let tauri::WindowEvent::Destroyed = event {
                diag_log::log_info("app", "Main window destroyed; killing child FFmpeg processes");
                state_for_window.kill_all_children();
                let _ = std::fs::remove_dir_all(&session_dir_win);
                win.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_encoder_info,
            open_media,
            request_thumbnails,
            request_thumbnail_times,
            prepare_audio,
            remux_media_for_preview,
            cancel_media_load,
            open_debug_log,
            preview_output_filename,
            start_export,
            cancel_export,
            reveal_in_explorer,
            copy_file_to_clipboard,
            read_image_data_url,
            get_app_settings,
            save_app_settings,
            list_game_configs,
            save_game_config,
            delete_game_config,
            encode_share_code,
            decode_share_code,
            export_config_file,
            import_config_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while building ZippyClip");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            state_for_run.kill_all_children();
            let _ = std::fs::remove_dir_all(&session_dir_run);
        }
    });
}
