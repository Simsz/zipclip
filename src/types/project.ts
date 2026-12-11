export type TransitionType =
  | "hard"
  | "fade_black"
  | "crossfade"
  | "checkerboard"
  | "glitch"
  | "whip_zoom"
  | "wipe";

export interface EncoderInfo {
  encoder: string;
  displayName: string;
  isHardware: boolean;
}

export interface AudioTrackInfo {
  index: number;
  streamIndex: number;
  title: string;
  language: string;
  codec: string;
  channels: number;
  sampleRate: number;
}

export interface MediaInfo {
  mediaId: string;
  path: string;
  fileName: string;
  fileSize: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  containerFormat: string;
  streamUrl: string;
  needsRemux: boolean;
  audioTracks: AudioTrackInfo[];
}

export interface AudioTrackStream {
  index: number;
  url: string | null;
  useVideoElement: boolean;
}

export interface AudioTrackState {
  info: AudioTrackInfo;
  enabled: boolean;
  muted: boolean;
  solo: boolean;
  gain: number; // 0.0 to 2.5
  streamUrl: string | null;
  useVideoElement: boolean;
}

export interface ThumbnailItem {
  index: number;
  time: number;
  url: string;
}

export interface ThumbnailEvent extends ThumbnailItem {
  mediaId: string;
}

export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DestRect {
  x: number; // center X in normalized canvas [0..1]
  y: number; // center Y in normalized canvas [0..1]
  w: number; // normalized width
  h: number; // normalized height
  rotationDeg: number;
}

export type OverlayShape = "rect" | "circle" | "triangle" | "star";

export interface VideoOverlayConfig {
  id: string;
  name: string;
  enabled: boolean;
  sourceCrop: NormRect;
  dest: DestRect;
  borderWidth: number;
  borderColor: string;
  borderRadius: number;
  opacity: number;
  lockAspect?: boolean;
  shape?: OverlayShape;
  shapeRotationDeg?: number;
  feather?: number;
  startTime?: number | null;
  endTime?: number | null;
}

export interface ImageOverlay {
  id: string;
  name: string;
  enabled: boolean;
  dataUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  opacity: number;
  lockAspect?: boolean;
  dest: DestRect;
  startTime?: number | null;
  endTime?: number | null;
  isAnimated?: boolean;
  loopAnimation?: boolean;
  animationDurationSec?: number;
}

export interface TextOverlay {
  id: string;
  name: string;
  enabled: boolean;
  text: string;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  color: string;
  strokeColor: string;
  strokeWidth: number;
  bgEnabled: boolean;
  bgColor: string;
  dest: DestRect; // w, h normalized to canvas
  naturalAspect: number; // naturalWidth / naturalHeight at 1:1
  startTime?: number | null;
  endTime?: number | null;
}

export interface BaseTransform {
  scaleX: number;
  scaleY: number;
  offsetX: number; // normalized shift from center
  offsetY: number;
}

export interface CanvasPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export interface CutRange {
  id: string;
  start: number;
  end: number;
  transition: TransitionType;
  transitionMs: number;
}

export interface AppSettings {
  lastOpenDir: string | null;
  lastExportDir: string | null;
  lastWatermarkDir: string | null;
}

export interface MediaPrepProgress {
  stage: string;
  detail: string;
  percent: number;
  speed: string;
  etaSec: number;
}

export interface CanvasPresetSpec {
  outWidth: number;
  outHeight: number;
  baseTransform: BaseTransform;
}

export interface GameConfig {
  version: number;
  id: string;
  name: string;
  game: string;
  createdAt: string;
  updatedAt: string;
  canvasPreset: CanvasPresetSpec | null;
  overlays: VideoOverlayConfig[];
}

export interface ExportProgress {
  percent: number;
  fps: number;
  speed: string;
  elapsedSec: number;
  etaSec: number;
  status: string;
}

export interface ExportResult {
  outputPath: string;
  elapsedSec: number;
  fileSize: number;
  usedFastCopy: boolean;
  encoderUsed: string;
}

export interface TimedOverlayLayer {
  id: string;
  kind: "png" | "gif";
  dataBase64: string;
  startTime: number | null;
  endTime: number | null;
  loopAnimation: boolean;
  xPx: number;
  yPx: number;
  widthPx: number;
  heightPx: number;
  rotationDeg: number;
  opacity: number;
}

export interface ExportRequest {
  sourcePath: string;
  outputDir: string | null;
  customFileName?: string | null;
  srcWidth: number;
  srcHeight: number;
  outWidth: number;
  outHeight: number;
  fps: number;
  trimIn: number;
  trimOut: number;
  cuts: CutRange[];
  baseTransform: BaseTransform;
  overlays: VideoOverlayConfig[];
  textLayerPngBase64: string | null;
  timedOverlays?: TimedOverlayLayer[];
  audioTracks: { index: number; enabled: boolean; gain: number }[];
  masterGain: number;
  mixdownAudio: boolean;
  allowFastCopy: boolean;
  qualityCrf: number;
}

export type SelectedTarget =
  | { kind: "none" }
  | { kind: "base" }
  | { kind: "overlay"; id: string }
  | { kind: "image"; id: string }
  | { kind: "text"; id: string };

export const RESOLUTION_PRESETS: CanvasPreset[] = [
  { id: "source", label: "Match Source", width: 0, height: 0 },
  { id: "1080p", label: "1080p (1920×1080)", width: 1920, height: 1080 },
  { id: "1440p", label: "1440p (2560×1440)", width: 2560, height: 1440 },
  { id: "4k", label: "4K (3840×2160)", width: 3840, height: 2160 },
  { id: "720p", label: "720p (1280×720)", width: 1280, height: 720 },
  { id: "stretched_4_3", label: "4:3 Stretched (1440×1080)", width: 1440, height: 1080 },
  {
    id: "social_vertical",
    label: "Social Vertical — TikTok / Reels / Shorts (1080×1920)",
    width: 1080,
    height: 1920,
  },
  {
    id: "social_square",
    label: "Social Square — Instagram / X (1080×1080)",
    width: 1080,
    height: 1080,
  },
  {
    id: "social_portrait",
    label: "Social Portrait 4:5 — IG Feed (1080×1350)",
    width: 1080,
    height: 1350,
  },
  { id: "custom", label: "Custom Resolution...", width: -1, height: -1 },
];

export const TRANSITION_OPTIONS: {
  id: TransitionType;
  label: string;
  desc: string;
}[] = [
  { id: "hard", label: "Hard Cut", desc: "Instant frame jump" },
  { id: "fade_black", label: "Fade to Black", desc: "Brief fade out & in" },
  { id: "crossfade", label: "Crossfade Blend", desc: "Smooth clip dissolve" },
  { id: "checkerboard", label: "OG Pixely", desc: "Retro PowerPoint block dissolve" },
  { id: "glitch", label: "Glitch RGB", desc: "Chromatic slice flash" },
  { id: "whip_zoom", label: "Whip Zoom", desc: "Fast punch-in transition" },
  { id: "wipe", label: "Slide Wipe", desc: "Clean directional sweep" },
];
