import type {
  AudioTrackState,
  BaseTransform,
  CutRange,
  ImageOverlay,
  MediaInfo,
  TextOverlay,
  VideoOverlayConfig,
} from "../types/project";

export function checkFastCopyEligible(params: {
  media: MediaInfo | null;
  outWidth: number;
  outHeight: number;
  cuts: CutRange[];
  baseTransform: BaseTransform;
  overlays: VideoOverlayConfig[];
  images?: ImageOverlay[];
  texts: TextOverlay[];
  audioTracks: AudioTrackState[];
  masterGain: number;
  mixdownAudio: boolean;
}): boolean {
  const {
    media,
    outWidth,
    outHeight,
    cuts,
    baseTransform,
    overlays,
    images = [],
    texts,
    audioTracks,
    masterGain,
    mixdownAudio,
  } = params;

  if (!media) return false;
  if (cuts.length > 0) return false;
  if (outWidth !== media.width || outHeight !== media.height) return false;
  if (
    Math.abs(baseTransform.scaleX - 1) > 0.002 ||
    Math.abs(baseTransform.scaleY - 1) > 0.002 ||
    Math.abs(baseTransform.offsetX) > 0.002 ||
    Math.abs(baseTransform.offsetY) > 0.002
  ) {
    return false;
  }
  if (overlays.some((o) => o.enabled)) return false;
  if (images.some((i) => i.enabled)) return false;
  if (texts.some((t) => t.enabled && t.text.trim().length > 0)) return false;
  if (Math.abs(masterGain - 1.0) > 0.01) return false;
  if (mixdownAudio && audioTracks.length > 1) return false;

  const anySolo = audioTracks.some((t) => t.solo && t.enabled && !t.muted);
  for (const t of audioTracks) {
    const active = t.enabled && !t.muted && (!anySolo || t.solo);
    if (!active || Math.abs(t.gain - 1.0) > 0.01) {
      return false;
    }
  }
  return true;
}

export function checkSmartHybridEligible(params: {
  media: MediaInfo | null;
  outWidth: number;
  outHeight: number;
  cuts: CutRange[];
  baseTransform: BaseTransform;
  overlays: VideoOverlayConfig[];
  images?: ImageOverlay[];
  texts: TextOverlay[];
}): boolean {
  const {
    media,
    outWidth,
    outHeight,
    cuts,
    baseTransform,
    overlays,
    images = [],
    texts,
  } = params;

  if (!media) return false;
  if (cuts.length === 0) return false;
  if (outWidth !== media.width || outHeight !== media.height) return false;
  if (
    Math.abs(baseTransform.scaleX - 1) > 0.002 ||
    Math.abs(baseTransform.scaleY - 1) > 0.002 ||
    Math.abs(baseTransform.offsetX) > 0.002 ||
    Math.abs(baseTransform.offsetY) > 0.002
  ) {
    return false;
  }
  if (overlays.some((o) => o.enabled)) return false;
  if (images.some((i) => i.enabled)) return false;
  if (texts.some((t) => t.enabled && t.text.trim().length > 0)) return false;
  return true;
}

export function getExportEffectiveDuration(
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): number {
  const tIn = Math.max(0, trimIn);
  const tOut = Math.max(tIn, trimOut);
  const valid = cuts
    .map((c) => ({
      start: Math.max(tIn, Math.min(tOut, c.start)),
      end: Math.max(tIn, Math.min(tOut, c.end)),
      transition: c.transition,
      transitionMs: c.transitionMs,
    }))
    .filter((c) => c.end - c.start > 0.04)
    .sort((a, b) => a.start - b.start);

  const segments: { duration: number; transition: string; transitionSec: number }[] = [];
  let cursor = tIn;
  for (const c of valid) {
    if (c.start - cursor > 0.04) {
      segments.push({
        duration: c.start - cursor,
        transition: c.transition,
        transitionSec: c.transitionMs / 1000,
      });
    }
    cursor = Math.max(cursor, c.end);
  }
  if (tOut - cursor > 0.04) {
    segments.push({
      duration: tOut - cursor,
      transition: "hard",
      transitionSec: 0,
    });
  }
  if (segments.length === 0) return 0;

  let total = segments.reduce((s, seg) => s + seg.duration, 0);
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].transition !== "hard") {
      const maxD = Math.min(segments[i].duration, segments[i + 1].duration) * 0.45;
      const d = Math.max(0, Math.min(maxD, segments[i].transitionSec));
      if (d >= 0.04) total -= d;
    }
  }
  return Math.max(0.1, total);
}

function cqToBpp(cq: number): number {
  if (cq <= 15) return 0.155;
  if (cq <= 18) {
    const t = (cq - 15) / 3;
    return 0.155 + (0.095 - 0.155) * t;
  }
  if (cq <= 23) {
    const t = (cq - 18) / 5;
    return 0.095 + (0.046 - 0.095) * t;
  }
  return Math.max(0.025, 0.046 - (cq - 23) * 0.004);
}

export function estimateExportSizeBytes(params: {
  media: MediaInfo | null;
  effectiveDuration: number;
  outWidth: number;
  outHeight: number;
  qualityCrf: number;
  isFastCopy: boolean;
  enabledAudioTrackCount: number;
  mixdownAudio: boolean;
}): number {
  const {
    media,
    effectiveDuration,
    outWidth,
    outHeight,
    qualityCrf,
    isFastCopy,
    enabledAudioTrackCount,
    mixdownAudio,
  } = params;

  if (!media || effectiveDuration <= 0) return 0;

  if (isFastCopy) {
    return Math.round(
      media.fileSize * (effectiveDuration / Math.max(media.duration, 0.1))
    );
  }

  const srcBps = (media.fileSize * 8) / Math.max(media.duration, 0.1);
  const pixRatio =
    (outWidth * outHeight) / Math.max(media.width * media.height, 1);
  const bpp = cqToBpp(qualityCrf);
  const targetVideoBps =
    outWidth * outHeight * Math.min(Math.max(media.fps, 24), 120) * bpp;
  const complexityCap = Math.max(srcBps * pixRatio * 1.45, 2_500_000);
  const videoBps = Math.min(targetVideoBps, complexityCap);

  const audioOutTracks =
    enabledAudioTrackCount === 0
      ? 0
      : mixdownAudio
      ? 1
      : enabledAudioTrackCount;
  const audioBps = audioOutTracks * 192_000;

  return Math.round(((videoBps + audioBps) / 8) * effectiveDuration * 1.015);
}
