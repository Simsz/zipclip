import type { ImageOverlay, TextOverlay, TimedOverlayLayer } from "../types/project";
import { getAnimatedFrameAtTime } from "./animatedImageCache";

export function isLayerVisibleAtTime(
  layer: { enabled: boolean; startTime?: number | null; endTime?: number | null },
  timeSec: number | null | undefined
): boolean {
  if (!layer.enabled) return false;
  if (timeSec == null || !Number.isFinite(timeSec)) return true;
  if (layer.startTime != null && Number.isFinite(layer.startTime) && timeSec + 1e-4 < layer.startTime) {
    return false;
  }
  if (layer.endTime != null && Number.isFinite(layer.endTime) && timeSec - 1e-4 > layer.endTime) {
    return false;
  }
  return true;
}

const imageCache = new Map<string, HTMLImageElement>();

export function getCachedImage(
  dataUrl: string,
  onLoad?: () => void
): HTMLImageElement | null {
  let img = imageCache.get(dataUrl);
  if (!img) {
    img = new Image();
    img.src = dataUrl;
    if (onLoad) {
      img.onload = onLoad;
    }
    imageCache.set(dataUrl, img);
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

function loadImageAsync(dataUrl: string): Promise<HTMLImageElement> {
  const existing = imageCache.get(dataUrl);
  if (existing && existing.complete && existing.naturalWidth > 0) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const img = existing ?? new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode watermark image"));
    img.src = dataUrl;
    imageCache.set(dataUrl, img);
  });
}

function buildFontString(item: TextOverlay, baseFontPx: number): string {
  const weight = item.bold ? "700" : "500";
  const style = item.italic ? "italic" : "normal";
  return `${style} ${weight} ${baseFontPx}px ${item.fontFamily}, sans-serif`;
}

export function measureNaturalTextMetrics(item: TextOverlay): {
  naturalWidth: number;
  naturalHeight: number;
  naturalAspect: number;
  lines: string[];
  lineHeight: number;
  baseFontPx: number;
} {
  const baseFontPx = 64;
  const lineHeight = baseFontPx * 1.18;
  const lines = (item.text || "Text").split("\n");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return {
      naturalWidth: 240,
      naturalHeight: lineHeight * lines.length + 16,
      naturalAspect: 240 / (lineHeight * lines.length + 16),
      lines,
      lineHeight,
      baseFontPx,
    };
  }
  ctx.font = buildFontString(item, baseFontPx);
  let maxW = 40;
  for (const line of lines) {
    const m = ctx.measureText(line || " ");
    if (m.width > maxW) maxW = m.width;
  }
  const padX = item.bgEnabled ? 36 : 16;
  const padY = item.bgEnabled ? 24 : 12;
  const naturalWidth = maxW + padX;
  const naturalHeight = lines.length * lineHeight + padY;
  return {
    naturalWidth,
    naturalHeight,
    naturalAspect: naturalWidth / Math.max(naturalHeight, 1),
    lines,
    lineHeight,
    baseFontPx,
  };
}

export function resetTextAspectRatio(
  item: TextOverlay,
  canvasW: number,
  canvasH: number
): TextOverlay {
  const { naturalAspect } = measureNaturalTextMetrics(item);
  const canvasAspect = canvasW / Math.max(canvasH, 1);
  const newW = (item.dest.h * naturalAspect) / canvasAspect;
  return {
    ...item,
    naturalAspect,
    dest: {
      ...item.dest,
      w: Math.max(0.03, Math.min(1.5, newW)),
    },
  };
}

export function renderOverlayCanvas2D(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  texts: TextOverlay[],
  images: ImageOverlay[],
  onImageLoaded?: () => void,
  currentTimeSec?: number | null
) {
  ctx.clearRect(0, 0, canvasW, canvasH);

  // 1. Watermark Image & Animated GIF Overlays (below text, above HUD/video)
  for (const imgItem of images) {
    if (!isLayerVisibleAtTime(imgItem, currentTimeSec)) continue;
    let source: CanvasImageSource | null = null;
    if (imgItem.isAnimated) {
      const localElapsed =
        currentTimeSec != null
          ? Math.max(0, currentTimeSec - (imgItem.startTime ?? 0))
          : 0;
      const anim = getAnimatedFrameAtTime(
        imgItem.dataUrl,
        localElapsed,
        imgItem.loopAnimation ?? true,
        onImageLoaded
      );
      if (anim.status === "done") continue;
      if (anim.status === "frame") {
        source = anim.bitmap;
      } else {
        source = getCachedImage(imgItem.dataUrl, onImageLoaded);
      }
    } else {
      source = getCachedImage(imgItem.dataUrl, onImageLoaded);
    }
    if (!source) continue;

    const boxW = imgItem.dest.w * canvasW;
    const boxH = imgItem.dest.h * canvasH;
    const cx = imgItem.dest.x * canvasW;
    const cy = imgItem.dest.y * canvasH;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, imgItem.opacity));
    ctx.translate(cx, cy);
    ctx.rotate((imgItem.dest.rotationDeg * Math.PI) / 180);
    ctx.drawImage(source, -boxW / 2, -boxH / 2, boxW, boxH);
    ctx.restore();
  }

  // 2. Text Overlays
  for (const item of texts) {
    if (!isLayerVisibleAtTime(item, currentTimeSec) || !item.text.trim()) continue;
    const metrics = measureNaturalTextMetrics(item);
    const boxW = item.dest.w * canvasW;
    const boxH = item.dest.h * canvasH;
    const cx = item.dest.x * canvasW;
    const cy = item.dest.y * canvasH;

    const scaleX = boxW / metrics.naturalWidth;
    const scaleY = boxH / metrics.naturalHeight;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((item.dest.rotationDeg * Math.PI) / 180);
    ctx.scale(scaleX, scaleY);

    if (item.bgEnabled) {
      ctx.fillStyle = item.bgColor;
      const r = 14;
      const x0 = -metrics.naturalWidth / 2;
      const y0 = -metrics.naturalHeight / 2;
      ctx.beginPath();
      ctx.roundRect(x0, y0, metrics.naturalWidth, metrics.naturalHeight, r);
      ctx.fill();
    }

    ctx.font = buildFontString(item, metrics.baseFontPx);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";

    const totalTextH = metrics.lines.length * metrics.lineHeight;
    const startY = -totalTextH / 2 + metrics.lineHeight / 2;

    metrics.lines.forEach((line, idx) => {
      const y = startY + idx * metrics.lineHeight;
      if (item.strokeWidth > 0) {
        ctx.strokeStyle = item.strokeColor;
        ctx.lineWidth = item.strokeWidth * 2;
        ctx.strokeText(line, 0, y);
      }
      ctx.fillStyle = item.color;
      ctx.fillText(line, 0, y);
    });

    ctx.restore();
  }
}

export async function renderOverlayLayerPngBase64(
  outW: number,
  outH: number,
  texts: TextOverlay[],
  images: ImageOverlay[]
): Promise<string | null> {
  const activeTexts = texts.filter((t) => t.enabled && t.text.trim().length > 0);
  const activeImages = images.filter((i) => i.enabled);
  if (activeTexts.length === 0 && activeImages.length === 0) return null;

  await Promise.all(activeImages.map((i) => loadImageAsync(i.dataUrl)));

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  renderOverlayCanvas2D(ctx, outW, outH, activeTexts, activeImages);
  return canvas.toDataURL("image/png");
}

function stripDataUrlBase64(dataUrl: string): string {
  const idx = dataUrl.indexOf("base64,");
  return idx >= 0 ? dataUrl.slice(idx + 7) : dataUrl;
}

function isLayerTimed(layer: { startTime?: number | null; endTime?: number | null }): boolean {
  return layer.startTime != null || layer.endTime != null;
}

export async function buildExportOverlayLayers(
  outW: number,
  outH: number,
  texts: TextOverlay[],
  images: ImageOverlay[]
): Promise<{
  staticLayerPngBase64: string | null;
  timedOverlays: TimedOverlayLayer[];
}> {
  const activeTexts = texts.filter((t) => t.enabled && t.text.trim().length > 0);
  const activeImages = images.filter((i) => i.enabled);

  const staticTexts = activeTexts.filter((t) => !isLayerTimed(t));
  const timedTexts = activeTexts.filter((t) => isLayerTimed(t));

  const isGifAnimated = (i: ImageOverlay) =>
    Boolean(i.isAnimated && i.dataUrl.toLowerCase().startsWith("data:image/gif"));

  const staticImages = activeImages.filter((i) => !isGifAnimated(i) && !isLayerTimed(i));
  const timedStaticImages = activeImages.filter((i) => !isGifAnimated(i) && isLayerTimed(i));
  const animatedGifImages = activeImages.filter((i) => isGifAnimated(i));

  await Promise.all(
    [...staticImages, ...timedStaticImages].map((i) => loadImageAsync(i.dataUrl))
  );

  let staticLayerPngBase64: string | null = null;
  if (staticTexts.length > 0 || staticImages.length > 0) {
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      renderOverlayCanvas2D(ctx, outW, outH, staticTexts, staticImages);
      staticLayerPngBase64 = canvas.toDataURL("image/png");
    }
  }

  const timedOverlays: TimedOverlayLayer[] = [];

  // Render timed static images first (preserving below-text z-order)
  for (const im of timedStaticImages) {
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    renderOverlayCanvas2D(ctx, outW, outH, [], [im]);
    timedOverlays.push({
      id: im.id,
      kind: "png",
      dataBase64: stripDataUrlBase64(canvas.toDataURL("image/png")),
      startTime: im.startTime ?? null,
      endTime: im.endTime ?? null,
      loopAnimation: true,
      xPx: 0,
      yPx: 0,
      widthPx: outW,
      heightPx: outH,
      rotationDeg: 0,
      opacity: 1,
    });
  }

  // Animated GIF overlays (may be full-clip or timed)
  for (const im of animatedGifImages) {
    timedOverlays.push({
      id: im.id,
      kind: "gif",
      dataBase64: stripDataUrlBase64(im.dataUrl),
      startTime: im.startTime ?? null,
      endTime: im.endTime ?? null,
      loopAnimation: im.loopAnimation ?? true,
      xPx: Math.round(im.dest.x * outW),
      yPx: Math.round(im.dest.y * outH),
      widthPx: Math.max(2, Math.round(im.dest.w * outW)),
      heightPx: Math.max(2, Math.round(im.dest.h * outH)),
      rotationDeg: im.dest.rotationDeg,
      opacity: Math.max(0, Math.min(1, im.opacity)),
    });
  }

  // Timed text overlays on top
  for (const t of timedTexts) {
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    renderOverlayCanvas2D(ctx, outW, outH, [t], []);
    timedOverlays.push({
      id: t.id,
      kind: "png",
      dataBase64: stripDataUrlBase64(canvas.toDataURL("image/png")),
      startTime: t.startTime ?? null,
      endTime: t.endTime ?? null,
      loopAnimation: true,
      xPx: 0,
      yPx: 0,
      widthPx: outW,
      heightPx: outH,
      rotationDeg: 0,
      opacity: 1,
    });
  }

  return { staticLayerPngBase64, timedOverlays };
}
