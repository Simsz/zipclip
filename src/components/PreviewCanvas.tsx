import React, { useEffect, useRef, useState } from "react";
import { Check, Crop, Film, Lock, RotateCcw, Upload, X } from "lucide-react";
import { WebGLCompositor } from "../engine/webglCompositor";
import { renderTextOverlays } from "../engine/textRenderer";
import type {
  BaseTransform,
  MediaInfo,
  NormRect,
  SelectedTarget,
  TextOverlay,
  TransitionType,
  VideoOverlayConfig,
} from "../types/project";

interface PreviewCanvasProps {
  media: MediaInfo | null;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  outWidth: number;
  outHeight: number;
  baseTransform: BaseTransform;
  onChangeBaseTransform: (bt: BaseTransform) => void;
  overlays: VideoOverlayConfig[];
  onChangeOverlays: (next: VideoOverlayConfig[]) => void;
  texts: TextOverlay[];
  onChangeTexts: (next: TextOverlay[]) => void;
  selected: SelectedTarget;
  onSelect: (target: SelectedTarget) => void;
  cropPickerMode: { active: boolean; editingOverlayId: string | null };
  onConfirmCrop: (crop: NormRect, editingOverlayId: string | null) => void;
  onCancelCrop: () => void;
  activeTransitionRef: React.MutableRefObject<{
    type: TransitionType;
    progress: number;
  } | null>;
  compositorRef: React.MutableRefObject<WebGLCompositor | null>;
  isDraggingFile: boolean;
  isLoadingMedia: boolean;
  actionFlash: { id: number; label: string } | null;
  onOpenFileDialog: () => void;
}

type DragHandle =
  | "move"
  | "nw"
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w"
  | "rotate";

interface ActiveBox {
  kind: "base" | "overlay" | "text";
  id?: string;
  cx: number; // px in canvas
  cy: number;
  w: number;
  h: number;
  rotDeg: number;
}

export const PreviewCanvas: React.FC<PreviewCanvasProps> = ({
  media,
  videoRef,
  outWidth,
  outHeight,
  baseTransform,
  onChangeBaseTransform,
  overlays,
  onChangeOverlays,
  texts,
  onChangeTexts,
  selected,
  onSelect,
  cropPickerMode,
  onConfirmCrop,
  onCancelCrop,
  activeTransitionRef,
  compositorRef,
  isDraggingFile,
  isLoadingMedia,
  actionFlash,
  onOpenFileDialog,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const textCanvasRef = useRef<HTMLCanvasElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);

  const [displaySize, setDisplaySize] = useState({ w: 960, h: 540 });
  const [snapGuides, setSnapGuides] = useState<{ xs: number[]; ys: number[] }>({
    xs: [],
    ys: [],
  });

  // Crop picker rect (normalized 0..1 on full source frame)
  const [cropRect, setCropRect] = useState<NormRect>({
    x: 0.05,
    y: 0.72,
    w: 0.25,
    h: 0.22,
  });

  useEffect(() => {
    if (cropPickerMode.active) {
      if (cropPickerMode.editingOverlayId) {
        const existing = overlays.find((o) => o.id === cropPickerMode.editingOverlayId);
        if (existing) {
          setCropRect({ ...existing.sourceCrop });
          return;
        }
      }
      setCropRect({ x: 0.05, y: 0.7, w: 0.24, h: 0.22 });
    }
  }, [cropPickerMode, overlays]);

  const hasMedia = Boolean(media);

  // Measure container to keep canvas crisp & centered
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const padW = Math.max(240, rect.width - 48);
      const padH = Math.max(180, rect.height - 40);
      const targetAspect = outWidth / Math.max(outHeight, 1);
      let w = padW;
      let h = w / targetAspect;
      if (h > padH) {
        h = padH;
        w = h * targetAspect;
      }
      setDisplaySize({
        w: Math.max(160, Math.round(w)),
        h: Math.max(90, Math.round(h)),
      });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasMedia, outWidth, outHeight]);

  // Initialize WebGL2 compositor once canvas mounts (when media is loaded)
  useEffect(() => {
    if (!hasMedia) return;
    const canvas = glCanvasRef.current;
    if (!canvas) return;
    const comp = new WebGLCompositor(canvas);
    compositorRef.current = comp;
    return () => {
      comp.dispose();
      compositorRef.current = null;
    };
  }, [hasMedia, compositorRef]);

  // Keep latest props in refs for smooth 60fps rAF loop
  const renderStateRef = useRef({
    baseTransform,
    overlays,
    texts,
    displaySize,
    cropPickerActive: cropPickerMode.active,
  });
  renderStateRef.current = {
    baseTransform,
    overlays,
    texts,
    displaySize,
    cropPickerActive: cropPickerMode.active,
  };

  // Continuous 60fps WebGL2 + Text2D render loop
  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const video = videoRef.current;
      const comp = compositorRef.current;
      const st = renderStateRef.current;

      if (video && comp && video.readyState >= 2) {
        comp.uploadVideoFrame(video);
        comp.render(
          st.displaySize.w,
          st.displaySize.h,
          st.baseTransform,
          st.overlays,
          activeTransitionRef.current
        );
      }

      const txtCanvas = textCanvasRef.current;
      if (txtCanvas) {
        const ctx = txtCanvas.getContext("2d");
        if (ctx) {
          renderTextOverlays(ctx, st.displaySize.w, st.displaySize.h, st.texts);
        }
      }

      if (st.cropPickerActive && video && video.readyState >= 2 && cropCanvasRef.current) {
        const cc = cropCanvasRef.current;
        const cctx = cc.getContext("2d");
        if (cctx) {
          cctx.clearRect(0, 0, cc.width, cc.height);
          cctx.drawImage(video, 0, 0, cc.width, cc.height);
        }
      }

      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [videoRef, compositorRef, activeTransitionRef]);

  // Compute active selected box in display pixel coordinates
  const getActiveBox = (): ActiveBox | null => {
    const { w, h } = displaySize;
    if (selected.kind === "base") {
      return {
        kind: "base",
        cx: (0.5 + baseTransform.offsetX) * w,
        cy: (0.5 + baseTransform.offsetY) * h,
        w: baseTransform.scaleX * w,
        h: baseTransform.scaleY * h,
        rotDeg: 0,
      };
    }
    if (selected.kind === "overlay") {
      const ov = overlays.find((o) => o.id === selected.id);
      if (!ov) return null;
      return {
        kind: "overlay",
        id: ov.id,
        cx: ov.dest.x * w,
        cy: ov.dest.y * h,
        w: ov.dest.w * w,
        h: ov.dest.h * h,
        rotDeg: ov.dest.rotationDeg,
      };
    }
    if (selected.kind === "text") {
      const tx = texts.find((t) => t.id === selected.id);
      if (!tx) return null;
      return {
        kind: "text",
        id: tx.id,
        cx: tx.dest.x * w,
        cy: tx.dest.y * h,
        w: tx.dest.w * w,
        h: tx.dest.h * h,
        rotDeg: tx.dest.rotationDeg,
      };
    }
    return null;
  };

  // Hit test overlays & text on canvas click (reverse z-order: texts on top of overlays)
  const hitTestPoint = (px: number, py: number): SelectedTarget => {
    const { w, h } = displaySize;
    const hitRotatedBox = (
      cxNorm: number,
      cyNorm: number,
      bwNorm: number,
      bhNorm: number,
      rotDeg: number
    ) => {
      const cx = cxNorm * w;
      const cy = cyNorm * h;
      const dx = px - cx;
      const dy = py - cy;
      const rad = (-rotDeg * Math.PI) / 180;
      const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
      return (
        Math.abs(lx) <= (bwNorm * w) / 2 + 4 &&
        Math.abs(ly) <= (bhNorm * h) / 2 + 4
      );
    };

    for (let i = texts.length - 1; i >= 0; i--) {
      const t = texts[i];
      if (!t.enabled) continue;
      if (hitRotatedBox(t.dest.x, t.dest.y, t.dest.w, t.dest.h, t.dest.rotationDeg)) {
        return { kind: "text", id: t.id };
      }
    }
    for (let i = overlays.length - 1; i >= 0; i--) {
      const ov = overlays[i];
      if (!ov.enabled) continue;
      if (hitRotatedBox(ov.dest.x, ov.dest.y, ov.dest.w, ov.dest.h, ov.dest.rotationDeg)) {
        return { kind: "overlay", id: ov.id };
      }
    }
    return { kind: "none" };
  };

  const dragRef = useRef<{
    handle: DragHandle;
    startX: number;
    startY: number;
    box: ActiveBox;
  } | null>(null);
  const didDragRef = useRef(false);

  const startGizmoDrag = (e: React.PointerEvent, handle: DragHandle, box: ActiveBox) => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    didDragRef.current = false;
    dragRef.current = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      box: { ...box },
    };
  };

  const getSnapTargets = (excludeKind: "base" | "overlay" | "text", excludeId?: string) => {
    const { w, h } = displaySize;
    const xs: number[] = [0, w / 2, w];
    const ys: number[] = [0, h / 2, h];

    const addAabb = (cx: number, cy: number, bw: number, bh: number, rotDeg: number) => {
      const rad = (rotDeg * Math.PI) / 180;
      const c = Math.abs(Math.cos(rad));
      const s = Math.abs(Math.sin(rad));
      const hw = (bw * c + bh * s) * 0.5;
      const hh = (bw * s + bh * c) * 0.5;
      xs.push(cx - hw, cx, cx + hw);
      ys.push(cy - hh, cy, cy + hh);
    };

    if (excludeKind !== "base") {
      addAabb(
        (0.5 + baseTransform.offsetX) * w,
        (0.5 + baseTransform.offsetY) * h,
        baseTransform.scaleX * w,
        baseTransform.scaleY * h,
        0
      );
    }
    for (const o of overlays) {
      if (!o.enabled) continue;
      if (excludeKind === "overlay" && o.id === excludeId) continue;
      addAabb(o.dest.x * w, o.dest.y * h, o.dest.w * w, o.dest.h * h, o.dest.rotationDeg);
    }
    for (const t of texts) {
      if (!t.enabled) continue;
      if (excludeKind === "text" && t.id === excludeId) continue;
      addAabb(t.dest.x * w, t.dest.y * h, t.dest.w * w, t.dest.h * h, t.dest.rotationDeg);
    }
    return { xs, ys };
  };

  const onGizmoPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (
      Math.abs(e.clientX - drag.startX) > 2 ||
      Math.abs(e.clientY - drag.startY) > 2
    ) {
      didDragRef.current = true;
    }
    const { w, h } = displaySize;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const b = drag.box;
    const SNAP_PX = 7;
    const snapEnabled = !e.altKey;

    let newCx = b.cx;
    let newCy = b.cy;
    let newW = b.w;
    let newH = b.h;
    let newRot = b.rotDeg;
    const activeXs: number[] = [];
    const activeYs: number[] = [];

    if (drag.handle === "move") {
      newCx = b.cx + dx;
      newCy = b.cy + dy;

      if (snapEnabled) {
        const targets = getSnapTargets(b.kind, b.id);
        const rad = (b.rotDeg * Math.PI) / 180;
        const c = Math.abs(Math.cos(rad));
        const s = Math.abs(Math.sin(rad));
        const halfW = (b.w * c + b.h * s) * 0.5;
        const halfH = (b.w * s + b.h * c) * 0.5;

        let bestDx = SNAP_PX + 1;
        let snappedXTarget: number | null = null;
        for (const anchor of [newCx - halfW, newCx, newCx + halfW]) {
          for (const tx of targets.xs) {
            const diff = tx - anchor;
            if (Math.abs(diff) < Math.abs(bestDx)) {
              bestDx = diff;
              snappedXTarget = tx;
            }
          }
        }
        if (snappedXTarget !== null && Math.abs(bestDx) <= SNAP_PX) {
          newCx += bestDx;
          activeXs.push(snappedXTarget);
        }

        let bestDy = SNAP_PX + 1;
        let snappedYTarget: number | null = null;
        for (const anchor of [newCy - halfH, newCy, newCy + halfH]) {
          for (const ty of targets.ys) {
            const diff = ty - anchor;
            if (Math.abs(diff) < Math.abs(bestDy)) {
              bestDy = diff;
              snappedYTarget = ty;
            }
          }
        }
        if (snappedYTarget !== null && Math.abs(bestDy) <= SNAP_PX) {
          newCy += bestDy;
          activeYs.push(snappedYTarget);
        }
      }
      setSnapGuides({ xs: activeXs, ys: activeYs });
    } else if (drag.handle === "rotate") {
      const stageRect = glCanvasRef.current?.getBoundingClientRect();
      if (stageRect) {
        const ptrX = e.clientX - stageRect.left;
        const ptrY = e.clientY - stageRect.top;
        const angle = (Math.atan2(ptrY - b.cy, ptrX - b.cx) * 180) / Math.PI + 90;
        newRot = e.shiftKey ? Math.round(angle / 15) * 15 : angle;
      }
      setSnapGuides({ xs: [], ys: [] });
    } else {
      // Transform pointer delta into local rotated space so edge/corner handles feel rock solid!
      const rad = (-b.rotDeg * Math.PI) / 180;
      const ldx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ldy = dx * Math.sin(rad) + dy * Math.cos(rad);

      const hasW = drag.handle.includes("w");
      const hasE = drag.handle.includes("e");
      const hasN = drag.handle.includes("n");
      const hasS = drag.handle.includes("s");
      const isCorner = (hasE || hasW) && (hasN || hasS);

      let dw = 0;
      let dh = 0;
      if (hasE) dw = ldx;
      if (hasW) dw = -ldx;
      if (hasS) dh = ldy;
      if (hasN) dh = -ldy;

      newW = Math.max(20, b.w + dw);
      newH = Math.max(16, b.h + dh);

      let lockAspect = false;
      if (b.kind === "overlay" && b.id) {
        const ov = overlays.find((o) => o.id === b.id);
        lockAspect = (ov?.lockAspect !== false) !== e.shiftKey;
      } else if (b.kind === "base") {
        lockAspect = isCorner && !e.shiftKey;
      } else {
        lockAspect = isCorner && e.shiftKey;
      }

      if (lockAspect) {
        const ratio = b.w / Math.max(b.h, 1);
        if (isCorner) {
          if (Math.abs(dw) > Math.abs(dh)) {
            newH = newW / ratio;
          } else {
            newW = newH * ratio;
          }
        } else if (hasE || hasW) {
          newH = newW / ratio;
        } else if (hasN || hasS) {
          newW = newH * ratio;
        }
      }

      // Edge snapping when axis-aligned
      if (snapEnabled && Math.abs(b.rotDeg) < 0.1) {
        const targets = getSnapTargets(b.kind, b.id);
        const curLeft = b.cx - b.w * 0.5;
        const curRight = b.cx + b.w * 0.5;
        const curTop = b.cy - b.h * 0.5;
        const curBottom = b.cy + b.h * 0.5;

        if (hasE) {
          const edge = curLeft + newW;
          for (const tx of targets.xs) {
            if (Math.abs(tx - edge) <= SNAP_PX && tx - curLeft >= 20) {
              newW = tx - curLeft;
              if (lockAspect) newH = newW / (b.w / Math.max(b.h, 1));
              activeXs.push(tx);
              break;
            }
          }
        } else if (hasW) {
          const edge = curRight - newW;
          for (const tx of targets.xs) {
            if (Math.abs(tx - edge) <= SNAP_PX && curRight - tx >= 20) {
              newW = curRight - tx;
              if (lockAspect) newH = newW / (b.w / Math.max(b.h, 1));
              activeXs.push(tx);
              break;
            }
          }
        }

        if (hasS) {
          const edge = curTop + newH;
          for (const ty of targets.ys) {
            if (Math.abs(ty - edge) <= SNAP_PX && ty - curTop >= 16) {
              newH = ty - curTop;
              if (lockAspect) newW = newH * (b.w / Math.max(b.h, 1));
              activeYs.push(ty);
              break;
            }
          }
        } else if (hasN) {
          const edge = curBottom - newH;
          for (const ty of targets.ys) {
            if (Math.abs(ty - edge) <= SNAP_PX && curBottom - ty >= 16) {
              newH = curBottom - ty;
              if (lockAspect) newW = newH * (b.w / Math.max(b.h, 1));
              activeYs.push(ty);
              break;
            }
          }
        }
      }

      setSnapGuides({ xs: activeXs, ys: activeYs });

      // Keep opposite edge anchored
      const shiftLocalX = (hasE ? 1 : hasW ? -1 : 0) * ((newW - b.w) / 2);
      const shiftLocalY = (hasS ? 1 : hasN ? -1 : 0) * ((newH - b.h) / 2);
      const fwdRad = (b.rotDeg * Math.PI) / 180;
      newCx = b.cx + shiftLocalX * Math.cos(fwdRad) - shiftLocalY * Math.sin(fwdRad);
      newCy = b.cy + shiftLocalX * Math.sin(fwdRad) + shiftLocalY * Math.cos(fwdRad);
    }

    if (b.kind === "base") {
      onChangeBaseTransform({
        scaleX: newW / w,
        scaleY: newH / h,
        offsetX: newCx / w - 0.5,
        offsetY: newCy / h - 0.5,
      });
    } else if (b.kind === "overlay" && b.id) {
      onChangeOverlays(
        overlays.map((o) =>
          o.id === b.id
            ? {
                ...o,
                dest: {
                  x: newCx / w,
                  y: newCy / h,
                  w: newW / w,
                  h: newH / h,
                  rotationDeg: newRot,
                },
              }
            : o
        )
      );
    } else if (b.kind === "text" && b.id) {
      onChangeTexts(
        texts.map((t) =>
          t.id === b.id
            ? {
                ...t,
                dest: {
                  x: newCx / w,
                  y: newCy / h,
                  w: newW / w,
                  h: newH / h,
                  rotationDeg: newRot,
                },
              }
            : t
        )
      );
    }
  };

  const endGizmoDrag = () => {
    dragRef.current = null;
    setSnapGuides({ xs: [], ys: [] });
  };

  // Crop picker dragging
  const cropDragRef = useRef<{
    mode: "move" | "nw" | "ne" | "sw" | "se" | "new";
    startX: number;
    startY: number;
    rect: NormRect;
  } | null>(null);

  const startCropDrag = (
    e: React.PointerEvent,
    mode: "move" | "nw" | "ne" | "sw" | "se" | "new"
  ) => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const box = cropCanvasRef.current?.getBoundingClientRect();
    if (!box) return;
    if (mode === "new") {
      const nx = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - box.top) / box.height));
      const initRect = { x: nx, y: ny, w: 0.02, h: 0.02 };
      setCropRect(initRect);
      cropDragRef.current = {
        mode: "new",
        startX: e.clientX,
        startY: e.clientY,
        rect: initRect,
      };
    } else {
      cropDragRef.current = {
        mode,
        startX: e.clientX,
        startY: e.clientY,
        rect: { ...cropRect },
      };
    }
  };

  const moveCropDrag = (e: React.PointerEvent) => {
    const d = cropDragRef.current;
    const box = cropCanvasRef.current?.getBoundingClientRect();
    if (!d || !box) return;
    const dx = (e.clientX - d.startX) / box.width;
    const dy = (e.clientY - d.startY) / box.height;
    const r = d.rect;

    if (d.mode === "move") {
      setCropRect({
        x: Math.max(0, Math.min(1 - r.w, r.x + dx)),
        y: Math.max(0, Math.min(1 - r.h, r.y + dy)),
        w: r.w,
        h: r.h,
      });
    } else if (d.mode === "new") {
      const curX = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
      const curY = Math.max(0, Math.min(1, (e.clientY - box.top) / box.height));
      const x = Math.min(r.x, curX);
      const y = Math.min(r.y, curY);
      setCropRect({
        x,
        y,
        w: Math.max(0.03, Math.abs(curX - r.x)),
        h: Math.max(0.03, Math.abs(curY - r.y)),
      });
    } else {
      let { x, y, w, h } = r;
      if (d.mode.includes("e")) w = Math.max(0.03, Math.min(1 - x, r.w + dx));
      if (d.mode.includes("s")) h = Math.max(0.03, Math.min(1 - y, r.h + dy));
      if (d.mode.includes("w")) {
        const nx = Math.max(0, Math.min(r.x + r.w - 0.03, r.x + dx));
        w = r.w + (r.x - nx);
        x = nx;
      }
      if (d.mode.includes("n")) {
        const ny = Math.max(0, Math.min(r.y + r.h - 0.03, r.y + dy));
        h = r.h + (r.y - ny);
        y = ny;
      }
      setCropRect({ x, y, w, h });
    }
  };

  const activeBox = getActiveBox();

  return (
    <div
      ref={containerRef}
      onClick={() => {
        if (didDragRef.current) {
          didDragRef.current = false;
          return;
        }
        // Base canvas stays unlocked until explicitly confirmed & locked
        if (selected.kind !== "base") {
          onSelect({ kind: "none" });
        }
      }}
      className="relative flex-1 bg-[#080a0f] flex items-center justify-center overflow-hidden select-none"
    >
      {/* Empty State / Dropzone */}
      {!media && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            onOpenFileDialog();
          }}
          className="cursor-pointer group flex flex-col items-center justify-center gap-4 p-10 rounded-2xl border-2 border-dashed border-slate-700/80 hover:border-indigo-500/80 bg-[#0f131d]/70 hover:bg-[#121726] transition-all max-w-lg text-center"
        >
          <div className="w-16 h-16 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center group-hover:scale-105 transition-transform">
            <Film className="w-8 h-8 text-indigo-400" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">
              Drop a 4–6 GB Clip Anywhere
            </h2>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              Instant byte-range playback without waiting to load into RAM.
              <br />
              Supports MP4, MKV, MOV, WebM & multi-track OBS recordings.
            </p>
          </div>
          <span className="px-4 py-2 rounded-lg bg-indigo-600 group-hover:bg-indigo-500 text-xs font-semibold text-white shadow-lg shadow-indigo-600/20">
            Browse Video File
          </span>
        </div>
      )}

      {/* Instant Loading Pulse while probing multi-GB file */}
      {isLoadingMedia && (
        <div className="absolute inset-0 z-40 bg-black/65 backdrop-blur-xs flex flex-col items-center justify-center gap-3 pointer-events-none">
          <div className="w-9 h-9 rounded-full border-2 border-indigo-400 border-t-transparent animate-spin" />
          <p className="text-xs font-semibold text-indigo-200 tracking-wide">
            Indexing clip & GPU pipeline...
          </p>
        </div>
      )}

      {/* Instant Center-Screen Action HUD Flash */}
      {actionFlash && (
        <div
          key={actionFlash.id}
          className="zc-hud-flash absolute left-1/2 top-1/2 z-40 px-4 py-2 rounded-full bg-black/80 border border-white/15 backdrop-blur-md text-xs font-semibold text-white shadow-2xl pointer-events-none"
        >
          {actionFlash.label}
        </div>
      )}

      {/* Dragging Over Window Overlay */}
      {isDraggingFile && (
        <div className="absolute inset-0 z-50 bg-indigo-950/75 backdrop-blur-sm border-4 border-dashed border-indigo-400 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <Upload className="w-12 h-12 text-indigo-300 animate-bounce" />
          <p className="text-lg font-bold text-white">Drop to open in ZippyClip</p>
        </div>
      )}

      {/* Main Preview Stage */}
      {media && (
        <div
          style={{ width: displaySize.w, height: displaySize.h }}
          className="relative shadow-2xl shadow-black/80 ring-1 ring-slate-700/80 bg-black"
          onClick={(e) => {
            e.stopPropagation();
            if (didDragRef.current) {
              didDragRef.current = false;
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
            if (hit.kind !== "none") {
              onSelect(hit);
            } else if (selected.kind !== "base") {
              onSelect({ kind: "none" });
            }
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (cropPickerMode.active) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
            if (hit.kind === "none") {
              onSelect({ kind: "base" });
            }
          }}
        >
          <canvas
            ref={glCanvasRef}
            width={displaySize.w}
            height={displaySize.h}
            className="block w-full h-full"
          />
          <canvas
            ref={textCanvasRef}
            width={displaySize.w}
            height={displaySize.h}
            className="absolute inset-0 w-full h-full pointer-events-none"
          />

          {/* Magnetic Snap Guides (Borders, Centers, Objects) */}
          {snapGuides.xs.map((x, idx) => (
            <div
              key={`sx-${idx}`}
              style={{
                left: Math.max(0, Math.min(displaySize.w - 1, x)),
              }}
              className="absolute top-0 bottom-0 w-px bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.8)] pointer-events-none z-20"
            />
          ))}
          {snapGuides.ys.map((y, idx) => (
            <div
              key={`sy-${idx}`}
              style={{
                top: Math.max(0, Math.min(displaySize.h - 1, y)),
              }}
              className="absolute left-0 right-0 h-px bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.8)] pointer-events-none z-20"
            />
          ))}

          {/* Subtle resolution & lock status badge */}
          <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded-[2px] bg-black/70 border border-slate-700/60 text-[10px] font-mono text-slate-300 pointer-events-none flex items-center gap-1.5">
            <span>{outWidth}×{outHeight}</span>
            {selected.kind === "base" ? (
              <span className="text-amber-300 font-sans font-semibold">EDITING BASE</span>
            ) : (
              <span className="text-slate-500 font-sans">Double-click to edit canvas</span>
            )}
          </div>

          {/* Base Canvas Confirm & Lock Floating Metro Bar */}
          {selected.kind === "base" && !cropPickerMode.active && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2 right-2 z-30 flex items-center bg-[#11151f]/95 border border-amber-500/50 rounded-[2px] shadow-xl overflow-hidden"
            >
              <span className="px-2.5 py-1 text-[11px] font-medium text-amber-200 border-r border-slate-800 whitespace-nowrap">
                Drag handles to stretch/zoom
              </span>
              <button
                onClick={() =>
                  onChangeBaseTransform({
                    scaleX: 1,
                    scaleY: 1,
                    offsetX: 0,
                    offsetY: 0,
                  })
                }
                title="Reset base canvas zoom and position"
                className="px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800 border-r border-slate-800 flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
              <button
                onClick={() => onSelect({ kind: "none" })}
                title="Confirm changes and lock base canvas (Enter)"
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-[11px] font-semibold text-white flex items-center gap-1 whitespace-nowrap"
              >
                <Lock className="w-3 h-3" />
                Confirm & Lock
              </button>
            </div>
          )}

          {/* Canva / PowerPoint Transform Gizmo */}
          {activeBox && !cropPickerMode.active && (
            <div
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => startGizmoDrag(e, "move", activeBox)}
              onPointerMove={onGizmoPointerMove}
              onPointerUp={endGizmoDrag}
              style={{
                left: activeBox.cx,
                top: activeBox.cy,
                width: activeBox.w,
                height: activeBox.h,
                transform: `translate(-50%, -50%) rotate(${activeBox.rotDeg}deg)`,
              }}
              className={`absolute cursor-move border-2 ${
                activeBox.kind === "base"
                  ? "border-amber-400/80 border-dashed"
                  : activeBox.kind === "text"
                  ? "border-violet-400"
                  : "border-cyan-400"
              }`}
            >
              {/* Rotation Handle (for overlays & text) */}
              {activeBox.kind !== "base" && (
                <div
                  onPointerDown={(e) => startGizmoDrag(e, "rotate", activeBox)}
                  title="Drag to rotate (hold Shift for 15° snap)"
                  className="absolute -top-7 left-1/2 -translate-x-1/2 flex flex-col items-center cursor-grab active:cursor-grabbing"
                >
                  <div className="w-3.5 h-3.5 rounded-full bg-white border-2 border-indigo-500 shadow" />
                  <div className="w-0.5 h-3.5 bg-indigo-400" />
                </div>
              )}

              {/* 8 Resize Handles */}
              {(
                [
                  { h: "nw", cls: "-top-1.5 -left-1.5 cursor-nwse-resize" },
                  { h: "n", cls: "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize" },
                  { h: "ne", cls: "-top-1.5 -right-1.5 cursor-nesw-resize" },
                  { h: "e", cls: "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize" },
                  { h: "se", cls: "-bottom-1.5 -right-1.5 cursor-nwse-resize" },
                  { h: "s", cls: "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize" },
                  { h: "sw", cls: "-bottom-1.5 -left-1.5 cursor-nesw-resize" },
                  { h: "w", cls: "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize" },
                ] as const
              ).map(({ h, cls }) => (
                <div
                  key={h}
                  onPointerDown={(e) => startGizmoDrag(e, h, activeBox)}
                  className={`absolute w-3 h-3 rounded-sm bg-white border-2 border-indigo-600 shadow ${cls}`}
                />
              ))}
            </div>
          )}

          {/* Source Crop Picker Overlay */}
          {cropPickerMode.active && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute inset-0 z-30 bg-black/85 flex flex-col items-center justify-center"
            >
              <canvas
                ref={cropCanvasRef}
                width={displaySize.w}
                height={displaySize.h}
                onPointerDown={(e) => startCropDrag(e, "new")}
                onPointerMove={moveCropDrag}
                onPointerUp={() => {
                  cropDragRef.current = null;
                }}
                className="w-full h-full cursor-crosshair"
              />
              {/* Dark mask around crop box */}
              <div
                onPointerDown={(e) => startCropDrag(e, "move")}
                onPointerMove={moveCropDrag}
                onPointerUp={() => {
                  cropDragRef.current = null;
                }}
                style={{
                  left: `${cropRect.x * 100}%`,
                  top: `${cropRect.y * 100}%`,
                  width: `${cropRect.w * 100}%`,
                  height: `${cropRect.h * 100}%`,
                  boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.62)",
                }}
                className="absolute border-2 border-emerald-400 cursor-move"
              >
                {(["nw", "ne", "sw", "se"] as const).map((corner) => (
                  <div
                    key={corner}
                    onPointerDown={(e) => startCropDrag(e, corner)}
                    className={`absolute w-3.5 h-3.5 bg-emerald-400 border-2 border-slate-950 rounded-sm ${
                      corner === "nw"
                        ? "-top-1.5 -left-1.5 cursor-nwse-resize"
                        : corner === "ne"
                        ? "-top-1.5 -right-1.5 cursor-nesw-resize"
                        : corner === "sw"
                        ? "-bottom-1.5 -left-1.5 cursor-nesw-resize"
                        : "-bottom-1.5 -right-1.5 cursor-nwse-resize"
                    }`}
                  />
                ))}
              </div>

              {/* Floating Crop Bar */}
              <div className="absolute top-3 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-slate-900/95 border border-slate-700 rounded-lg px-3 py-1.5 shadow-xl">
                <Crop className="w-4 h-4 text-emerald-400" />
                <span className="text-xs font-medium text-slate-200">
                  Drag to select HUD/element region to zoom & lock
                </span>
                <button
                  onClick={() =>
                    onConfirmCrop(cropRect, cropPickerMode.editingOverlayId)
                  }
                  className="ml-2 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" />
                  {cropPickerMode.editingOverlayId ? "Update Region" : "Add Overlay"}
                </button>
                <button
                  onClick={onCancelCrop}
                  className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" />
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
