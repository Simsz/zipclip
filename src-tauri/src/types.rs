use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderInfo {
    pub encoder: String,
    pub display_name: String,
    pub is_hardware: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackInfo {
    pub index: usize,
    pub stream_index: usize,
    pub title: String,
    pub language: String,
    pub codec: String,
    pub channels: u32,
    pub sample_rate: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub media_id: String,
    pub path: String,
    pub file_name: String,
    pub file_size: u64,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub video_codec: String,
    pub container_format: String,
    pub stream_url: String,
    pub needs_remux: bool,
    pub audio_tracks: Vec<AudioTrackInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackStream {
    pub index: usize,
    pub url: Option<String>,
    pub use_video_element: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailEvent {
    pub media_id: String,
    pub index: usize,
    pub time: f64,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DestRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub rotation_deg: f64,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoOverlayConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub source_crop: NormRect,
    pub dest: DestRect,
    pub border_width: f64,
    pub border_color: String,
    pub border_radius: f64,
    pub opacity: f64,
    #[serde(default = "default_true")]
    pub lock_aspect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseTransform {
    pub scale_x: f64,
    pub scale_y: f64,
    pub offset_x: f64,
    pub offset_y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasPresetSpec {
    pub out_width: u32,
    pub out_height: u32,
    pub base_transform: BaseTransform,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameConfig {
    pub version: u32,
    pub id: String,
    pub name: String,
    pub game: String,
    pub created_at: String,
    pub updated_at: String,
    pub canvas_preset: Option<CanvasPresetSpec>,
    pub overlays: Vec<VideoOverlayConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutRange {
    pub id: String,
    pub start: f64,
    pub end: f64,
    pub transition: String,
    pub transition_ms: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackMix {
    pub index: usize,
    pub enabled: bool,
    pub gain: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub source_path: String,
    pub output_dir: Option<String>,
    pub src_width: u32,
    pub src_height: u32,
    pub out_width: u32,
    pub out_height: u32,
    pub fps: f64,
    pub trim_in: f64,
    pub trim_out: f64,
    pub cuts: Vec<CutRange>,
    pub base_transform: BaseTransform,
    pub overlays: Vec<VideoOverlayConfig>,
    pub text_layer_png_base64: Option<String>,
    pub audio_tracks: Vec<AudioTrackMix>,
    pub master_gain: f64,
    pub mixdown_audio: bool,
    pub allow_fast_copy: bool,
    pub quality_crf: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub percent: f64,
    pub fps: f64,
    pub speed: String,
    pub elapsed_sec: f64,
    pub eta_sec: f64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output_path: String,
    pub elapsed_sec: f64,
    pub file_size: u64,
    pub used_fast_copy: bool,
    pub encoder_used: String,
}

#[derive(Debug, Clone)]
pub struct RegisteredMedia {
    pub path: PathBuf,
    pub info: MediaInfo,
    pub audio_files: HashMap<usize, PathBuf>,
    pub thumbs: HashMap<usize, PathBuf>,
}

pub struct MediaRegistry {
    pub port: u16,
    pub items: HashMap<String, RegisteredMedia>,
    pub session_dir: PathBuf,
}

pub struct AppState {
    pub registry: Arc<RwLock<MediaRegistry>>,
    pub encoder: Arc<RwLock<Option<EncoderInfo>>>,
    pub export_cancel: Arc<AtomicBool>,
    pub export_child_pid: Arc<tokio::sync::Mutex<Option<u32>>>,
}
