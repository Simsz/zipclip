import { invoke } from "@tauri-apps/api/core";
import type {
  AppSettings,
  AudioTrackStream,
  EncoderInfo,
  ExportRequest,
  ExportResult,
  GameConfig,
  MediaInfo,
} from "../types/project";

export async function getEncoderInfo(): Promise<EncoderInfo> {
  return invoke("get_encoder_info");
}

export async function openMedia(path: string): Promise<MediaInfo> {
  return invoke("open_media", { path });
}

export async function requestThumbnails(mediaId: string, count = 20): Promise<void> {
  return invoke("request_thumbnails", { mediaId, count });
}

export async function requestThumbnailTimes(
  mediaId: string,
  times: number[]
): Promise<void> {
  return invoke("request_thumbnail_times", { mediaId, times });
}

export async function prepareAudio(mediaId: string): Promise<AudioTrackStream[]> {
  return invoke("prepare_audio", { mediaId });
}

export async function remuxMediaForPreview(
  mediaId: string,
  forceTranscode = false
): Promise<string> {
  return invoke("remux_media_for_preview", { mediaId, forceTranscode });
}

export async function cancelMediaLoad(): Promise<void> {
  return invoke("cancel_media_load");
}

export async function openDebugLog(): Promise<string> {
  return invoke("open_debug_log");
}

export async function previewOutputFilename(
  sourcePath: string,
  outputDir: string | null,
  customFileName?: string | null
): Promise<string> {
  return invoke("preview_output_filename", {
    sourcePath,
    outputDir,
    customFileName: customFileName ?? null,
  });
}

export async function startExport(request: ExportRequest): Promise<ExportResult> {
  return invoke("start_export", { request });
}

export async function cancelExport(): Promise<void> {
  return invoke("cancel_export");
}

export async function revealInExplorer(path: string): Promise<void> {
  return invoke("reveal_in_explorer", { path });
}

export async function copyFileToClipboard(path: string): Promise<void> {
  return invoke("copy_file_to_clipboard", { path });
}

export async function readImageDataUrl(path: string): Promise<string> {
  return invoke("read_image_data_url", { path });
}

export async function getAppSettings(): Promise<AppSettings> {
  return invoke("get_app_settings");
}

export async function saveAppSettings(settings: AppSettings): Promise<void> {
  return invoke("save_app_settings", { settings });
}

export async function listGameConfigs(): Promise<GameConfig[]> {
  return invoke("list_game_configs");
}

export async function saveGameConfig(config: GameConfig): Promise<GameConfig> {
  return invoke("save_game_config", { config });
}

export async function deleteGameConfig(id: string): Promise<void> {
  return invoke("delete_game_config", { id });
}

export async function encodeShareCode(config: GameConfig): Promise<string> {
  return invoke("encode_share_code", { config });
}

export async function decodeShareCode(code: string): Promise<GameConfig> {
  return invoke("decode_share_code", { code });
}

export async function exportConfigFile(config: GameConfig, path: string): Promise<void> {
  return invoke("export_config_file", { config, path });
}

export async function importConfigFile(path: string): Promise<GameConfig> {
  return invoke("import_config_file", { path });
}
