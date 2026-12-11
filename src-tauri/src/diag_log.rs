use crate::presets::get_settings_path;
use chrono::Utc;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

fn log_mutex() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn get_log_path() -> PathBuf {
    let settings = get_settings_path();
    let dir = settings
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(std::env::temp_dir);
    let _ = std::fs::create_dir_all(&dir);
    dir.join("zippyclip-debug.log")
}

pub fn write_entry_to_path(path: &Path, level: &str, component: &str, msg: &str) {
    let Ok(_guard) = log_mutex().lock() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > MAX_LOG_BYTES {
            let prev = path.with_file_name("zippyclip-debug.prev.log");
            let _ = std::fs::remove_file(&prev);
            let _ = std::fs::rename(path, &prev);
        }
    }
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) else {
        return;
    };
    let ts = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
    let clean_msg = msg.replace(['\r', '\n'], " ");
    let _ = writeln!(file, "[{ts}] [{level}] [{component}] {clean_msg}");
}

pub fn ensure_log_exists() -> PathBuf {
    let path = get_log_path();
    if !path.is_file() {
        write_entry_to_path(&path, "INFO", "diag", "ZippyClip performance & debug log initialized");
    }
    path
}

pub fn log_info(component: &str, msg: &str) {
    let path = get_log_path();
    write_entry_to_path(&path, "INFO", component, msg);
}

pub fn log_warn(component: &str, msg: &str) {
    let path = get_log_path();
    write_entry_to_path(&path, "WARN", component, msg);
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn diag_log_writes_entries() {
        let dir = std::env::temp_dir().join(format!("zippyclip_diag_test_{}", Uuid::new_v4()));
        let path = dir.join("zippyclip-debug.log");
        write_entry_to_path(&path, "INFO", "probe", "Probed 4K MKV in 42ms");
        write_entry_to_path(&path, "WARN", "remux", "Fallback triggered\nnext line");

        let content = std::fs::read_to_string(&path).expect("log file should exist");
        assert!(content.contains("[INFO] [probe] Probed 4K MKV in 42ms"));
        assert!(content.contains("[WARN] [remux] Fallback triggered next line"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
