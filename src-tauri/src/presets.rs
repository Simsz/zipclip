use crate::types::{AppSettings, GameConfig};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use directories::ProjectDirs;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn get_presets_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let portable = dir.join("presets");
            if portable.is_dir() {
                return portable;
            }
        }
    }
    if let Some(proj) = ProjectDirs::from("com", "ZippyClip", "ZippyClip") {
        let dir = proj.data_dir().join("presets");
        let _ = std::fs::create_dir_all(&dir);
        return dir;
    }
    let fallback = std::env::temp_dir().join("ZippyClip").join("presets");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

fn sanitize_id(id: &str) -> String {
    let cleaned: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        Uuid::new_v4().to_string()
    } else {
        cleaned
    }
}

pub fn list_configs_in_dir(dir: &Path) -> Vec<GameConfig> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut configs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(cfg) = serde_json::from_str::<GameConfig>(&text) {
                    configs.push(cfg);
                }
            }
        }
    }
    configs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    configs
}

pub fn save_config_to_dir(dir: &Path, mut config: GameConfig) -> Result<GameConfig, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Failed to create presets dir: {e}"))?;
    let now = Utc::now().to_rfc3339();
    if config.id.trim().is_empty() {
        config.id = Uuid::new_v4().to_string();
    } else {
        config.id = sanitize_id(&config.id);
    }
    if config.created_at.trim().is_empty() {
        config.created_at = now.clone();
    }
    config.updated_at = now;
    if config.version == 0 {
        config.version = 1;
    }

    let file_path = dir.join(format!("{}.json", config.id));
    let json = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    std::fs::write(&file_path, json).map_err(|e| format!("Failed to write config: {e}"))?;
    Ok(config)
}

pub fn delete_config_in_dir(dir: &Path, id: &str) -> Result<(), String> {
    let safe = sanitize_id(id);
    let file_path = dir.join(format!("{safe}.json"));
    if file_path.is_file() {
        std::fs::remove_file(&file_path).map_err(|e| format!("Failed to delete config: {e}"))?;
    }
    Ok(())
}

pub fn encode_share_code(config: &GameConfig) -> Result<String, String> {
    let json = serde_json::to_vec(config).map_err(|e| format!("Serialize error: {e}"))?;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    encoder
        .write_all(&json)
        .map_err(|e| format!("Compression error: {e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Compression finish error: {e}"))?;
    Ok(format!("ZC1:{}", URL_SAFE_NO_PAD.encode(compressed)))
}

pub fn decode_share_code(code: &str) -> Result<GameConfig, String> {
    let cleaned: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    let payload = cleaned
        .strip_prefix("ZC1:")
        .ok_or_else(|| "Invalid share code: must start with ZC1:".to_string())?;
    let compressed = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|e| format!("Invalid base64 in share code: {e}"))?;
    let mut decoder = ZlibDecoder::new(&compressed[..]);
    let mut json_bytes = Vec::new();
    decoder
        .read_to_end(&mut json_bytes)
        .map_err(|e| format!("Corrupt compressed share code: {e}"))?;
    let mut cfg: GameConfig = serde_json::from_slice(&json_bytes)
        .map_err(|e| format!("Invalid config JSON in share code: {e}"))?;
    if cfg.id.trim().is_empty() {
        cfg.id = Uuid::new_v4().to_string();
    }
    Ok(cfg)
}

pub fn get_settings_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("presets").is_dir() {
                return dir.join("settings.json");
            }
        }
    }
    if let Some(proj) = ProjectDirs::from("com", "ZippyClip", "ZippyClip") {
        let dir = proj.data_dir().to_path_buf();
        let _ = std::fs::create_dir_all(&dir);
        return dir.join("settings.json");
    }
    let fallback = std::env::temp_dir().join("ZippyClip");
    let _ = std::fs::create_dir_all(&fallback);
    fallback.join("settings.json")
}

fn sanitize_existing_dir(opt: Option<String>) -> Option<String> {
    opt.filter(|p| !p.trim().is_empty() && Path::new(p).is_dir())
}

pub fn load_app_settings_from_path(path: &Path) -> AppSettings {
    let Ok(text) = std::fs::read_to_string(path) else {
        return AppSettings::default();
    };
    let mut parsed = serde_json::from_str::<AppSettings>(&text).unwrap_or_default();
    parsed.last_open_dir = sanitize_existing_dir(parsed.last_open_dir);
    parsed.last_export_dir = sanitize_existing_dir(parsed.last_export_dir);
    parsed.last_watermark_dir = sanitize_existing_dir(parsed.last_watermark_dir);
    parsed
}

pub fn save_app_settings_to_path(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to serialize settings: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("Failed to write settings: {e}"))
}

pub fn load_app_settings() -> AppSettings {
    load_app_settings_from_path(&get_settings_path())
}

pub fn save_app_settings(settings: &AppSettings) -> Result<(), String> {
    save_app_settings_to_path(&get_settings_path(), settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BaseTransform, CanvasPresetSpec, DestRect, NormRect, VideoOverlayConfig};

    fn sample_config() -> GameConfig {
        GameConfig {
            version: 1,
            id: "deadlock-hud-1".to_string(),
            name: "Deadlock Health + Minimap".to_string(),
            game: "Deadlock".to_string(),
            created_at: "2026-12-11T00:00:00Z".to_string(),
            updated_at: "2026-12-11T00:00:00Z".to_string(),
            canvas_preset: Some(CanvasPresetSpec {
                out_width: 1920,
                out_height: 1080,
                base_transform: BaseTransform {
                    scale_x: 1.15,
                    scale_y: 1.0,
                    offset_x: 0.0,
                    offset_y: 0.0,
                },
            }),
            overlays: vec![VideoOverlayConfig {
                id: "ov-1".to_string(),
                name: "Healthbar".to_string(),
                enabled: true,
                source_crop: NormRect {
                    x: 0.05,
                    y: 0.85,
                    w: 0.25,
                    h: 0.1,
                },
                dest: DestRect {
                    x: 0.2,
                    y: 0.8,
                    w: 0.4,
                    h: 0.18,
                    rotation_deg: 5.0,
                },
                border_width: 2.0,
                border_color: "#6366f1".to_string(),
                border_radius: 4.0,
                opacity: 0.95,
                lock_aspect: true,
                shape: "rect".to_string(),
                shape_rotation_deg: 0.0,
                feather: 0.0,
                start_time: None,
                end_time: None,
            }],
        }
    }

    #[test]
    fn share_code_round_trip() {
        let cfg = sample_config();
        let code = encode_share_code(&cfg).expect("encode should succeed");
        assert!(code.starts_with("ZC1:"));
        let decoded = decode_share_code(&format!("  {}\n ", code)).expect("decode should succeed");
        assert_eq!(decoded.game, "Deadlock");
        assert_eq!(decoded.name, cfg.name);
        assert_eq!(decoded.overlays.len(), 1);
        assert_eq!(decoded.overlays[0].name, "Healthbar");
        assert!((decoded.overlays[0].dest.rotation_deg - 5.0).abs() < 1e-6);
    }

    #[test]
    fn save_list_delete_round_trip() {
        let dir = std::env::temp_dir().join(format!("zippyclip_presets_test_{}", Uuid::new_v4()));
        let cfg = sample_config();
        let saved = save_config_to_dir(&dir, cfg).expect("save should succeed");
        let list = list_configs_in_dir(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, saved.id);
        delete_config_in_dir(&dir, &saved.id).expect("delete should succeed");
        assert!(list_configs_in_dir(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_settings_round_trip() {
        let dir = std::env::temp_dir().join(format!("zippyclip_settings_test_{}", Uuid::new_v4()));
        let open_dir = dir.join("clips");
        let export_dir = dir.join("exports");
        let wm_dir = dir.join("watermarks");
        std::fs::create_dir_all(&open_dir).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();
        std::fs::create_dir_all(&wm_dir).unwrap();

        let settings_path = dir.join("settings.json");
        let settings = AppSettings {
            last_open_dir: Some(open_dir.to_string_lossy().to_string()),
            last_export_dir: Some(export_dir.to_string_lossy().to_string()),
            last_watermark_dir: Some(wm_dir.to_string_lossy().to_string()),
        };

        save_app_settings_to_path(&settings_path, &settings).expect("save settings");
        let loaded = load_app_settings_from_path(&settings_path);
        assert_eq!(loaded, settings);

        // Removing open_dir should gracefully sanitize it to None on load
        std::fs::remove_dir_all(&open_dir).unwrap();
        let reloaded = load_app_settings_from_path(&settings_path);
        assert_eq!(reloaded.last_open_dir, None);
        assert_eq!(reloaded.last_export_dir, settings.last_export_dir);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
