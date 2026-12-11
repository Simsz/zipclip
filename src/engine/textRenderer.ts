import type { TextOverlay } from "../types/project";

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
  // In normalized canvas coords, visual aspect = (dest.w * canvasW) / (dest.h * canvasH)
  // Keep current height fixed and recompute width so visual aspect === naturalAspect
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

export function renderTextOverlays(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  items: TextOverlay[]
) {
  ctx.clearRect(0, 0, canvasW, canvasH);
  for (const item of items) {
    if (!item.enabled || !item.text.trim()) continue;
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

export function renderTextLayerPngBase64(
  outW: number,
  outH: number,
  items: TextOverlay[]
): string | null {
  const active = items.filter((t) => t.enabled && t.text.trim().length > 0);
  if (active.length === 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  renderTextOverlays(ctx, outW, outH, active);
  return canvas.toDataURL("image/png");
}
