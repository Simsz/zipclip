import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Crop, Film, Lock, RotateCcw, Upload, X, ZoomIn, ZoomOut } from "lucide-react";
import gooseLoaderUrl from "../assets/goose-loader.webp";
import { WebGLCompositor } from "../engine/webglCompositor";
import { isLayerVisibleAtTime, renderOverlayCanvas2D } from "../engine/textRenderer";
import type {
  BaseTransform,
  ImageOverlay,
  MediaInfo,
  MediaPrepProgress,
  NormRect,
  SelectedTarget,
  TextOverlay,
  TransitionType,
  VideoOverlayConfig,
} from "../types/project";

interface PreviewCanvasProps {
  media: MediaInfo | null;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  isPlaying: boolean;
  currentTime: number;
  outWidth: number;
  outHeight: number;
  baseTransform: BaseTransform;
  onChangeBaseTransform: (bt: BaseTransform) => void;
  overlays: VideoOverlayConfig[];
  onChangeOverlays: (next: VideoOverlayConfig[]) => void;
  images: ImageOverlay[];
  onChangeImages: (next: ImageOverlay[]) => void;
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
  mediaPrepProgress: MediaPrepProgress | null;
  onCancelMediaLoad: () => void;
  actionFlash: { id: number; label: string } | null;
  onOpenFileDialog: () => void;
  onOpenContextMenu: (x: number, y: number, target: SelectedTarget) => void;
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
  kind: "base" | "overlay" | "image" | "text";
  id?: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  rotDeg: number;
  label?: string;
}

const LOADING_SLOGANS = [
  "Zipping frames into formation...",
  "Honking at the codec until it cooperates...",
  "Herding keyframes into a neat line...",
  "Convincing FFmpeg to move at goose speed...",
  "Negotiating with container headers...",
  "Unpacking pixels without spilling any...",
  "Teaching a goose to scrub 60fps...",
  "Warming up the NVENC engines...",
  "Squeezing 4K through a very polite straw...",
  "Checking if your SSD cache is awake...",
];

function formatPrepSpeed(raw: string): string {
  const n = Number(raw.trim().replace(/x$/i, ""));
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 100) return `${Math.round(n)}x`;
  if (n >= 10) return `${n.toFixed(1)}x`;
  return `${n.toFixed(2)}x`;
}

function getPrepMetricsText(progress: MediaPrepProgress): string {
  const parts: string[] = [];
  const speed = formatPrepSpeed(progress.speed);
  if (speed) parts.push(speed);
  if (progress.etaSec >= 1) parts.push(`ETA ${Math.ceil(progress.etaSec)}s`);
  return parts.join(" • ");
}

export const PreviewCanvas: React.FC<PreviewCanvasProps> = ({
  media,
  videoRef,
  isPlaying,
  currentTime,
  outWidth,
  outHeight,
  baseTransform,
  onChangeBaseTransform,
  overlays,
  onChangeOverlays,
  images,
  onChangeImages,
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
  mediaPrepProgress,
  onCancelMediaLoad,
  actionFlash,
  onOpenFileDialog,
  onOpenContextMenu,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlay2DCanvasRef = useRef<HTMLCanvasElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);

  const [containerBox, setContainerBox] = useState({ w: 960, h: 540 });
  const [canvasZoom, setCanvasZoom] = useState(1.0);
  const [snapGuides, setSnapGuides] = useState<{ xs: number[]; ys: number[] }>({
    xs: [],
    ys: [],
  });
  const [hoveredTarget, setHoveredTarget] = useState<SelectedTarget>({ kind: "none" });
  const [showHudBadge, setShowHudBadge] = useState(false);
  const [sloganIdx, setSloganIdx] = useState(0);
  const hudTimerRef = useRef<number | null>(null);

  // Rotate quirky Zip loading slogans while indexing/remuxing
  useEffect(() => {
    if (!isLoadingMedia) return;
    setSloganIdx(Math.floor(Math.random() * LOADING_SLOGANS.length));
    const timer = window.setInterval(() => {
      setSloganIdx((i) => (i + 1) % LOADING_SLOGANS.length);
    }, 3200);
    return () => window.clearInterval(timer);
  }, [isLoadingMedia]);

  // Crop picker rect (normalized 0..1 on full uncropped source frame)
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

  // Reset canvas zoom when loading a new clip
  useEffect(() => {
    setCanvasZoom(1.0);
  }, [media?.mediaId]);

  const hasMedia = Boolean(media);

  // Measure outer workspace container
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      setContainerBox({ w: rect.width, h: rect.height });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasMedia]);

  // Base fit size for output canvas & unstretched source crop picker
  const fitDimensions = useCallback(
    (aspectW: number, aspectH: number, scale = 1.0) => {
      const padW = Math.max(240, containerBox.w - 64);
      const padH = Math.max(180, containerBox.h - 56);
      const targetAspect = aspectW / Math.max(aspectH, 1);
      let w = padW;
      let h = w / targetAspect;
      if (h > padH) {
        h = padH;
        w = h * targetAspect;
      }
      return {
        w: Math.max(120, Math.round(w * scale)),
        h: Math.max(80, Math.round(h * scale)),
      };
    },
    [containerBox]
  );

  const stageSize = fitDimensions(outWidth, outHeight, canvasZoom);
  const cropStageSize = fitDimensions(
    media?.width ?? 1920,
    media?.height ?? 1080,
    1.0
  );

  // Demand-driven rendering: zero idle CPU/GPU when paused & clean
  const dirtyRef = useRef(true);
  const rafActiveRef = useRef(false);
  const rafIdRef = useRef(0);

  const renderStateRef = useRef({
    baseTransform,
    overlays,
    images,
    texts,
    currentTime,
    stageSize,
    cropStageSize,
    cropPickerActive: cropPickerMode.active,
    isPlaying,
  });
  renderStateRef.current = {
    baseTransform,
    overlays,
    images,
    texts,
    currentTime,
    stageSize,
    cropStageSize,
    cropPickerActive: cropPickerMode.active,
    isPlaying,
  };

  const kickRender = useCallback(() => {
    dirtyRef.current = true;
    if (rafActiveRef.current || document.hidden) return;
    rafActiveRef.current = true;

    const tick = () => {
      if (document.hidden) {
        rafActiveRef.current = false;
        return;
      }
      const video = videoRef.current;
      const comp = compositorRef.current;
      const st = renderStateRef.current;

      const uploaded =
        video && comp ? comp.uploadVideoFrameIfNeeded(video) : false;

      const timeNow =
        video && video.readyState >= 1 ? video.currentTime : st.currentTime;
      const visibleOverlays = st.overlays.filter((ov) =>
        isLayerVisibleAtTime(ov, timeNow)
      );

      if (
        comp &&
        video &&
        video.readyState >= 2 &&
        (uploaded || dirtyRef.current || st.isPlaying || activeTransitionRef.current)
      ) {
        comp.render(
          st.stageSize.w,
          st.stageSize.h,
          st.baseTransform,
          visibleOverlays,
          activeTransitionRef.current
        );
      }

      const canvas2d = overlay2DCanvasRef.current;
      if (canvas2d && (dirtyRef.current || st.isPlaying || uploaded)) {
        const ctx = canvas2d.getContext("2d");
        if (ctx) {
          renderOverlayCanvas2D(
            ctx,
            st.stageSize.w,
            st.stageSize.h,
            st.texts,
            st.images,
            () => {
              dirtyRef.current = true;
              kickRender();
            },
            timeNow
          );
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

      dirtyRef.current = false;

      const shouldContinue =
        st.isPlaying || activeTransitionRef.current !== null;

      if (shouldContinue) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        rafActiveRef.current = false;
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [activeTransitionRef, compositorRef, videoRef]);

  // Initialize WebGL2 compositor once canvas mounts, and recover cleanly on GPU context loss/restore
  useEffect(() => {
    if (!hasMedia) return;
    const canvas = glCanvasRef.current;
    if (!canvas) return;

    const initCompositor = () => {
      if (compositorRef.current) {
        try {
          compositorRef.current.dispose();
        } catch {
          // ignore if context was already lost
        }
      }
      const comp = new WebGLCompositor(canvas);
      compositorRef.current = comp;
      const v = videoRef.current;
      if (v && v.readyState >= 2) {
        comp.uploadVideoFrameIfNeeded(v, true);
      }
      kickRender();
    };

    initCompositor();

    const onContextLost = (e: Event) => {
      e.preventDefault();
      cancelAnimationFrame(rafIdRef.current);
      rafActiveRef.current = false;
    };

    const onContextRestored = () => {
      initCompositor();
    };

    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    return () => {
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      cancelAnimationFrame(rafIdRef.current);
      rafActiveRef.current = false;
      if (compositorRef.current) {
        try {
          compositorRef.current.dispose();
        } catch {
          // ignore
        }
        compositorRef.current = null;
      }
    };
  }, [hasMedia, compositorRef, kickRender, videoRef]);

  // Re-render on any state or video frame change
  useEffect(() => {
    kickRender();
  }, [
    baseTransform,
    overlays,
    images,
    texts,
    stageSize.w,
    stageSize.h,
    currentTime,
    cropPickerMode.active,
    cropStageSize.w,
    cropStageSize.h,
    isPlaying,
    kickRender,
  ]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const forceUploadAndRender = () => {
      const canvas = glCanvasRef.current;
      if (
        canvas &&
        hasMedia &&
        (!compositorRef.current || compositorRef.current.isContextLost())
      ) {
        try {
          compositorRef.current?.dispose();
        } catch {
          // ignore
        }
        try {
          compositorRef.current = new WebGLCompositor(canvas);
        } catch {
          // Wait for webglcontextrestored if GPU is still resetting
        }
      }
      if (compositorRef.current && !compositorRef.current.isContextLost() && v.readyState >= 2) {
        compositorRef.current.uploadVideoFrameIfNeeded(v, true);
      }
      kickRender();
    };
    const onVisOrFocus = () => {
      if (!document.hidden) {
        forceUploadAndRender();
      }
    };
    v.addEventListener("seeked", forceUploadAndRender);
    v.addEventListener("loadeddata", forceUploadAndRender);
    v.addEventListener("canplay", forceUploadAndRender);
    document.addEventListener("visibilitychange", onVisOrFocus);
    window.addEventListener("focus", onVisOrFocus);
    return () => {
      v.removeEventListener("seeked", forceUploadAndRender);
      v.removeEventListener("loadeddata", forceUploadAndRender);
      v.removeEventListener("canplay", forceUploadAndRender);
      document.removeEventListener("visibilitychange", onVisOrFocus);
      window.removeEventListener("focus", onVisOrFocus);
    };
  }, [hasMedia, videoRef, compositorRef, kickRender]);

  // Auto-hide resolution badge when idle > 3.5s or mouse leaves canvas
  const bumpHudBadge = useCallback(() => {
    setShowHudBadge(true);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setShowHudBadge(false);
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, []);

  const getBoxForTarget = (target: SelectedTarget): ActiveBox | null => {
    const { w, h } = stageSize;
    if (target.kind === "base") {
      return {
        kind: "base",
        cx: (0.5 + baseTransform.offsetX) * w,
        cy: (0.5 + baseTransform.offsetY) * h,
        w: baseTransform.scaleX * w,
        h: baseTransform.scaleY * h,
        rotDeg: 0,
        label: "Base Video",
      };
    }
    if (target.kind === "overlay") {
      const ov = overlays.find((o) => o.id === target.id);
      if (!ov) return null;
      return {
        kind: "overlay",
        id: ov.id,
        cx: ov.dest.x * w,
        cy: ov.dest.y * h,
        w: ov.dest.w * w,
        h: ov.dest.h * h,
        rotDeg: ov.dest.rotationDeg,
        label: ov.name,
      };
    }
    if (target.kind === "image") {
      const im = images.find((i) => i.id === target.id);
      if (!im) return null;
      return {
        kind: "image",
        id: im.id,
        cx: im.dest.x * w,
        cy: im.dest.y * h,
        w: im.dest.w * w,
        h: im.dest.h * h,
        rotDeg: im.dest.rotationDeg,
        label: im.name,
      };
    }
    if (target.kind === "text") {
      const tx = texts.find((t) => t.id === target.id);
      if (!tx) return null;
      return {
        kind: "text",
        id: tx.id,
        cx: tx.dest.x * w,
        cy: tx.dest.y * h,
        w: tx.dest.w * w,
        h: tx.dest.h * h,
        rotDeg: tx.dest.rotationDeg,
        label: tx.name,
      };
    }
    return null;
  };

  // Hit test overlays/watermarks/texts in reverse z-order (text > watermark > HUD overlay)
  const hitTestPoint = (px: number, py: number): SelectedTarget => {
    const { w, h } = stageSize;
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
      if (!isLayerVisibleAtTime(t, currentTime)) continue;
      if (hitRotatedBox(t.dest.x, t.dest.y, t.dest.w, t.dest.h, t.dest.rotationDeg)) {
        return { kind: "text", id: t.id };
      }
    }
    for (let i = images.length - 1; i >= 0; i--) {
      const im = images[i];
      if (!isLayerVisibleAtTime(im, currentTime)) continue;
      if (hitRotatedBox(im.dest.x, im.dest.y, im.dest.w, im.dest.h, im.dest.rotationDeg)) {
        return { kind: "image", id: im.id };
      }
    }
    for (let i = overlays.length - 1; i >= 0; i--) {
      const ov = overlays[i];
      if (!isLayerVisibleAtTime(ov, currentTime)) continue;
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
    if (e.button !== 0) return;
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

  const getSnapTargets = (
    excludeKind: "base" | "overlay" | "image" | "text",
    excludeId?: string
  ) => {
    const { w, h } = stageSize;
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
      if (!isLayerVisibleAtTime(o, currentTime)) continue;
      if (excludeKind === "overlay" && o.id === excludeId) continue;
      addAabb(o.dest.x * w, o.dest.y * h, o.dest.w * w, o.dest.h * h, o.dest.rotationDeg);
    }
    for (const im of images) {
      if (!isLayerVisibleAtTime(im, currentTime)) continue;
      if (excludeKind === "image" && im.id === excludeId) continue;
      addAabb(im.dest.x * w, im.dest.y * h, im.dest.w * w, im.dest.h * h, im.dest.rotationDeg);
    }
    for (const t of texts) {
      if (!isLayerVisibleAtTime(t, currentTime)) continue;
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
    const { w, h } = stageSize;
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
      } else if (b.kind === "image" && b.id) {
        const im = images.find((i) => i.id === b.id);
        lockAspect = (im?.lockAspect !== false) !== e.shiftKey;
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
    } else if (b.kind === "image" && b.id) {
      onChangeImages(
        images.map((im) =>
          im.id === b.id
            ? {
                ...im,
                dest: {
                  x: newCx / w,
                  y: newCy / h,
                  w: newW / w,
                  h: newH / h,
                  rotationDeg: newRot,
                },
              }
            : im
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

  // Crop picker dragging (on unstretched source frame)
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

  const isSelectedOutsideWindow = (() => {
    if (selected.kind === "overlay") {
      const ov = overlays.find((o) => o.id === selected.id);
      return Boolean(ov && ov.enabled && !isLayerVisibleAtTime(ov, currentTime));
    }
    if (selected.kind === "image") {
      const im = images.find((i) => i.id === selected.id);
      return Boolean(im && im.enabled && !isLayerVisibleAtTime(im, currentTime));
    }
    if (selected.kind === "text") {
      const t = texts.find((x) => x.id === selected.id);
      return Boolean(t && t.enabled && !isLayerVisibleAtTime(t, currentTime));
    }
    return false;
  })();

  const activeBox = getBoxForTarget(selected);
  const hoverBox =
    hoveredTarget.kind !== "none" &&
    !(
      hoveredTarget.kind === selected.kind &&
      ("id" in hoveredTarget ? hoveredTarget.id : undefined) ===
        ("id" in selected ? selected.id : undefined)
    )
      ? getBoxForTarget(hoveredTarget)
      : null;

  return (
    <div className="relative flex-1 min-h-0 flex bg-[#282C34] select-none">
      <div
        ref={containerRef}
        onClick={() => {
          if (didDragRef.current) {
            didDragRef.current = false;
            return;
          }
          if (selected.kind !== "base") {
            onSelect({ kind: "none" });
          }
        }}
        onContextMenu={(e) => {
          if (!media) return;
          e.preventDefault();
          e.stopPropagation();
          onOpenContextMenu(e.clientX, e.clientY, { kind: "none" });
        }}
        onWheel={(e) => {
          if (media && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            const next = canvasZoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15);
            setCanvasZoom(Math.max(0.25, Math.min(2.0, Math.round(next * 20) / 20)));
          }
        }}
        onMouseMove={bumpHudBadge}
        onMouseLeave={() => {
          setShowHudBadge(false);
          setHoveredTarget({ kind: "none" });
        }}
        className="relative flex-1 flex items-center justify-center overflow-auto"
      >
      {/* Empty State / Dropzone */}
      {!media && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            onOpenFileDialog();
          }}
          className="cursor-pointer group flex flex-col items-center justify-center gap-4 p-10 rounded-[2px] border-2 border-dashed border-slate-700/80 hover:border-indigo-500/80 bg-[#0f131d]/70 hover:bg-[#121726] transition-all max-w-lg text-center"
        >
          <div className="w-16 h-16 rounded-[2px] bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center group-hover:scale-105 transition-transform">
            <Film className="w-8 h-8 text-indigo-400" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">
              Drop a Clip Anywhere
            </h2>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              Instant playback without waiting to load into RAM.
              <br />
              Supports MP4, MKV, MOV, WebM & multi-track OBS recordings.
            </p>
          </div>
          <span className="px-4 py-2 rounded-[2px] bg-indigo-600 group-hover:bg-indigo-500 text-xs font-semibold text-white shadow-lg shadow-indigo-600/20">
            Browse Video File
          </span>
        </div>
      )}

      {/* Live Clip Indexing / Remux Progress + Goose Loader + Cancel */}
      {isLoadingMedia && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Loading clip"
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-[#11151f] border border-slate-700 rounded-[2px] shadow-2xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <img
                  src={gooseLoaderUrl}
                  alt="ZippyClip goose loading"
                  draggable={false}
                  className="w-16 h-16 object-contain shrink-0 select-none"
                />
                <div className="min-w-0 space-y-0.5">
                  <div className="text-sm font-semibold text-white truncate">
                    {LOADING_SLOGANS[sloganIdx]}
                  </div>
                  <div className="text-xs text-slate-300 truncate">
                    {mediaPrepProgress?.detail || "Indexing clip & GPU pipeline..."}
                  </div>
                </div>
              </div>
              <button
                onClick={onCancelMediaLoad}
                className="px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white rounded-[2px] shrink-0"
              >
                Cancel
              </button>
            </div>
            {mediaPrepProgress && mediaPrepProgress.percent > 0 && (
              <div className="space-y-1.5">
                <div className="h-1.5 bg-slate-800 overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, mediaPrepProgress.percent)}%` }}
                    className="h-full bg-indigo-500 transition-[width] duration-150"
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono text-slate-300 tabular-nums">
                  <span>{mediaPrepProgress.percent.toFixed(1)}%</span>
                  <span>{getPrepMetricsText(mediaPrepProgress)}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Instant Center-Screen Action HUD Flash */}
      {actionFlash && (
        <div
          key={actionFlash.id}
          className="zc-hud-flash absolute left-1/2 top-1/2 z-40 px-4 py-2 rounded-[2px] bg-black/85 border border-white/20 backdrop-blur-md text-xs font-semibold text-white shadow-2xl pointer-events-none"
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

      {/* Main Preview Stage (never unmount while Crop Picker is open so WebGL2 context stays alive!) */}
      {media && (
        <div
          style={{ width: stageSize.w, height: stageSize.h }}
          className="relative shadow-2xl shadow-black/75 ring-1 ring-slate-500/70 bg-[#202020] shrink-0"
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
            const rect = e.currentTarget.getBoundingClientRect();
            const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
            if (hit.kind === "none") {
              onSelect({ kind: "base" });
            }
          }}
          onMouseMove={(e) => {
            bumpHudBadge();
            if (dragRef.current) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
            setHoveredTarget(hit);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
            const target: SelectedTarget = hit.kind !== "none" ? hit : { kind: "base" };
            onSelect(target);
            onOpenContextMenu(e.clientX, e.clientY, target);
          }}
        >
          <canvas
            ref={glCanvasRef}
            width={stageSize.w}
            height={stageSize.h}
            className="block w-full h-full"
          />
          <canvas
            ref={overlay2DCanvasRef}
            width={stageSize.w}
            height={stageSize.h}
            className="absolute inset-0 w-full h-full pointer-events-none"
          />

          {/* Magnetic Snap Guides */}
          {snapGuides.xs.map((x, idx) => (
            <div
              key={`sx-${idx}`}
              style={{
                left: Math.max(0, Math.min(stageSize.w - 1, x)),
              }}
              className="absolute top-0 bottom-0 w-px bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.8)] pointer-events-none z-20"
            />
          ))}
          {snapGuides.ys.map((y, idx) => (
            <div
              key={`sy-${idx}`}
              style={{
                top: Math.max(0, Math.min(stageSize.h - 1, y)),
              }}
              className="absolute left-0 right-0 h-px bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.8)] pointer-events-none z-20"
            />
          ))}

          {/* Auto-Hide Top-Left Resolution & Edit Hint Badge */}
          <div
            className={`absolute top-2 left-2 px-2 py-0.5 rounded-[2px] bg-black/80 border border-slate-700/70 text-[11px] font-mono text-slate-200 pointer-events-none flex items-center gap-1.5 transition-opacity duration-300 ${
              showHudBadge || selected.kind === "base" ? "opacity-100" : "opacity-0"
            }`}
          >
            <span>{outWidth}×{outHeight}</span>
            {selected.kind === "base" ? (
              <span className="text-amber-300 font-sans font-semibold">EDITING BASE</span>
            ) : (
              <span className="text-slate-300 font-sans">Double-click to edit canvas</span>
            )}
          </div>

          {/* Base Canvas Confirm & Lock Floating Metro Bar */}
          {selected.kind === "base" && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2 right-2 z-30 flex items-center bg-[#11151f]/95 border border-amber-500/50 rounded-[2px] shadow-xl overflow-hidden"
            >
              <span className="px-2.5 py-1 text-xs font-medium text-amber-200 border-r border-slate-800 whitespace-nowrap">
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
                className="px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 border-r border-slate-800 flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset
              </button>
              <button
                onClick={() => onSelect({ kind: "none" })}
                title="Confirm changes and lock base canvas (Enter)"
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1 whitespace-nowrap"
              >
                <Lock className="w-3.5 h-3.5" />
                Confirm & Lock
              </button>
            </div>
          )}

          {/* Hover Border Indicator for Unselected Overlays / Watermarks / Texts */}
          {hoverBox && (
            <div
              style={{
                left: hoverBox.cx,
                top: hoverBox.cy,
                width: hoverBox.w,
                height: hoverBox.h,
                transform: `translate(-50%, -50%) rotate(${hoverBox.rotDeg}deg)`,
              }}
              className="absolute border border-dashed border-cyan-300/80 pointer-events-none z-20"
            >
              {hoverBox.label && (
                <span className="absolute -top-5 left-0 px-1.5 py-0.5 bg-black/85 text-[11px] font-medium text-cyan-200 whitespace-nowrap rounded-[2px]">
                  {hoverBox.label}
                </span>
              )}
            </div>
          )}

          {/* Canva / PowerPoint Transform Gizmo */}
          {activeBox && (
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
              className={`absolute cursor-move border-2 z-20 ${
                activeBox.kind === "base"
                  ? "border-amber-400/90 border-dashed"
                  : activeBox.kind === "text"
                  ? "border-violet-400"
                  : activeBox.kind === "image"
                  ? "border-emerald-400"
                  : "border-cyan-400"
              }`}
            >
              {/* Rotation Handle */}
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

              {isSelectedOutsideWindow && (
                <div className="absolute -bottom-6 left-1/2 -translate-x-1/2 px-1.5 py-0.5 bg-amber-950/90 border border-amber-500/70 text-[10px] font-semibold text-amber-200 whitespace-nowrap rounded-[2px] pointer-events-none">
                  Outside time window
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
                  className={`absolute w-3 h-3 rounded-[1px] bg-white border-2 border-indigo-600 shadow ${cls}`}
                />
              ))}
            </div>
          )}
        </div>
      )}
      </div>

      {/* Unstretched Source-Aspect Crop Picker (rendered in outer workspace!) */}
      {media && cropPickerMode.active && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-0 z-40 bg-black/90 flex items-center justify-center p-6"
        >
          <div
            style={{ width: cropStageSize.w, height: cropStageSize.h }}
            className="relative ring-1 ring-slate-700 bg-black shadow-2xl"
          >
            <canvas
              ref={cropCanvasRef}
              width={cropStageSize.w}
              height={cropStageSize.h}
              onPointerDown={(e) => startCropDrag(e, "new")}
              onPointerMove={moveCropDrag}
              onPointerUp={() => {
                cropDragRef.current = null;
              }}
              className="w-full h-full cursor-crosshair block"
            />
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
                  className={`absolute w-3.5 h-3.5 bg-emerald-400 border-2 border-slate-950 rounded-[1px] ${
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

            <div className="absolute top-3 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-[#11151f]/95 border border-slate-700 rounded-[2px] px-3 py-1.5 shadow-xl whitespace-nowrap">
              <Crop className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="text-xs font-medium text-slate-200">
                Select source region ({media.width}×{media.height})
              </span>
              <button
                onClick={() =>
                  onConfirmCrop(cropRect, cropPickerMode.editingOverlayId)
                }
                className="ml-2 px-2.5 py-1 rounded-[2px] bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1"
              >
                <Check className="w-3.5 h-3.5" />
                {cropPickerMode.editingOverlayId ? "Update Region" : "Add Overlay"}
              </button>
              <button
                onClick={onCancelCrop}
                className="px-2 py-1 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 flex items-center gap-1"
              >
                <X className="w-3.5 h-3.5" />
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Canvas Viewport Zoom Strip (Bottom-Right) */}
      {media && !cropPickerMode.active && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-3 right-3 z-30 flex items-center bg-[#11151f]/95 border border-slate-800 rounded-[2px] shadow-lg overflow-hidden text-xs"
        >
          <button
            onClick={() => setCanvasZoom((z) => Math.max(0.25, Math.round((z - 0.15) * 20) / 20))}
            title="Zoom out canvas view (Ctrl + Scroll Down) to grab handles outside canvas"
            aria-label="Zoom out canvas view"
            className="h-7 px-2 hover:bg-slate-800 text-slate-300 border-r border-slate-800 flex items-center"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setCanvasZoom(1.0)}
            title="Reset canvas view zoom to 100%"
            aria-label="Reset canvas zoom to 100%"
            className="h-7 px-2 hover:bg-slate-800 font-mono text-[11px] text-slate-200 border-r border-slate-800"
          >
            {Math.round(canvasZoom * 100)}%
          </button>
          <button
            onClick={() => setCanvasZoom((z) => Math.min(2.0, Math.round((z + 0.15) * 20) / 20))}
            title="Zoom in canvas view (Ctrl + Scroll Up)"
            aria-label="Zoom in canvas view"
            className="h-7 px-2 hover:bg-slate-800 text-slate-300 flex items-center"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
