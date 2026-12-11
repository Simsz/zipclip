mod audio_demux;
mod exporter;
mod ffmpeg;
mod media_server;
mod presets;
mod thumbnails;
mod types;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::RwLock;
use types::{
    AppState, AudioTrackStream, EncoderInfo, ExportRequest, ExportResult, GameConfig, MediaInfo,
    MediaRegistry, RegisteredMedia,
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
    let media_id = uuid::Uuid::new_v4().to_string();
    let port = {
        let reg = state.registry.read().await;
        reg.port
    };
    let path_buf = PathBuf::from(&path);
    let m_id_clone = media_id.clone();

    let info = tokio::task::spawn_blocking(move || ffmpeg::probe_media(&path_buf, &m_id_clone, port))
        .await
        .map_err(|e| format!("Probe task panic: {e}"))??;

    {
        let mut reg = state.registry.write().await;
        reg.items.insert(
            media_id,
            RegisteredMedia {
                path: PathBuf::from(&path),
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
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<Vec<AudioTrackStream>, String> {
    audio_demux::prepare_audio_tracks(state.inner().clone(), &media_id).await
}

#[tauri::command]
async fn remux_media_for_preview(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<String, String> {
    audio_demux::remux_for_preview(state.inner().clone(), &media_id).await
}

#[tauri::command]
async fn preview_output_filename(
    source_path: String,
    output_dir: Option<String>,
) -> Result<String, String> {
    let src = PathBuf::from(&source_path);
    let out_dir = output_dir.map(PathBuf::from);
    let out = exporter::build_output_path(&src, out_dir.as_deref());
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
        let mut cmd = std::process::Command::new("explorer.exe");
        cmd.arg(format!("/select,{path}"));
        cmd.spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    }
    Ok(())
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
    });

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state.clone())
        .setup(move |app| {
            let reg_clone = registry.clone();
            let enc_state = state.clone();
            tauri::async_runtime::spawn(async move {
                let _ = media_server::start_media_server(reg_clone).await;
                let probed = tokio::task::spawn_blocking(ffmpeg::probe_gpu_encoder).await;
                if let Ok(enc) = probed {
                    let mut guard = enc_state.encoder.write().await;
                    *guard = Some(enc);
                }
            });

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("ZippyClip");
            }
            Ok(())
        })
        .on_window_event(move |_win, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let _ = std::fs::remove_dir_all(&session_dir);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_encoder_info,
            open_media,
            request_thumbnails,
            request_thumbnail_times,
            prepare_audio,
            remux_media_for_preview,
            preview_output_filename,
            start_export,
            cancel_export,
            reveal_in_explorer,
            list_game_configs,
            save_game_config,
            delete_game_config,
            encode_share_code,
            decode_share_code,
            export_config_file,
            import_config_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ZippyClip");
}
