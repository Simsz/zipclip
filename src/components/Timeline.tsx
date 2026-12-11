import React, { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { formatTimecode } from "../engine/playbackController";
import type {
  CutRange,
  ImageOverlay,
  SelectedTarget,
  TextOverlay,
  ThumbnailItem,
  VideoOverlayConfig,
} from "../types/project";

interface TimelineProps {
  duration: number;
  currentTime: number;
  effectiveDuration: number;
  trimIn: number;
  trimOut: number;
  cuts: CutRange[];
  selectedCutId: string | null;
  pendingCutStart: number | null;
  thumbnails: ThumbnailItem[];
  overlays: VideoOverlayConfig[];
  images: ImageOverlay[];
  texts: TextOverlay[];
  selected: SelectedTarget;
  onSelectTarget: (target: SelectedTarget) => void;
  onUpdateLayerTiming: (
    kind: "overlay" | "image" | "text",
    id: string,
    startTime: number | null,
    endTime: number | null
  ) => void;
  onSeek: (time: number) => void;
  onRequestThumbnailTimes: (times: number[]) => void;
  onChangeTrim: (trimIn: number, trimOut: number) => void;
  onChangeCuts: (cuts: CutRange[]) => void;
  onSelectCut: (cutId: string) => void;
}

const BASE_THUMB_SLOTS = 20;
const TILE_W = 96;

export const Timeline: React.FC<TimelineProps> = ({
  duration,
  currentTime,
  effectiveDuration,
  trimIn,
  trimOut,
  cuts,
  selectedCutId,
  pendingCutStart,
  thumbnails,
  overlays,
  images,
  texts,
  selected,
  onSelectTarget,
  onUpdateLayerTiming,
  onSeek,
  onRequestThumbnailTimes,
  onChangeTrim,
  onChangeCuts,
  onSelectCut,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const minimapRef = useRef<HTMLDivElement>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState(0);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [viewportWidth, setViewportWidth] = useState(900);
  const [scrollLeft, setScrollLeft] = useState(0);

  const pendingSeekRef = useRef<number | null>(null);
  const seekRafRef = useRef<number | null>(null);
  const thumbnailsRef = useRef<ThumbnailItem[]>(thumbnails);
  thumbnailsRef.current = thumbnails;
  const onRequestThumbnailTimesRef = useRef(onRequestThumbnailTimes);
  onRequestThumbnailTimesRef.current = onRequestThumbnailTimes;

  useEffect(() => {
    setZoom(1);
    setScrollLeft(0);
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = 0;
    }
  }, [duration]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) {
        setViewportWidth(el.clientWidth);
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (seekRafRef.current !== null) cancelAnimationFrame(seekRafRef.current);
    };
  }, []);

  const displayTime = scrubTime ?? currentTime;
  const safeDur = Math.max(duration, 0.1);
  const toPct = (t: number) => `${Math.max(0, Math.min(100, (t / safeDur) * 100))}%`;

  const applyZoom = useCallback(
    (nextZoomRaw: number, anchorTime?: number, anchorViewportFrac = 0.5) => {
      const nextZoom = Math.max(1, Math.min(20, Math.round(nextZoomRaw * 4) / 4));
      setZoom(nextZoom);
      const scroller = scrollRef.current;
      if (!scroller) return;
      requestAnimationFrame(() => {
        if (nextZoom <= 1.01) {
          scroller.scrollLeft = 0;
          setScrollLeft(0);
          return;
        }
        const focusFrac = (anchorTime ?? displayTime) / safeDur;
        const totalW = scroller.clientWidth * nextZoom;
        const nextLeft = Math.max(
          0,
          Math.min(
            totalW - scroller.clientWidth,
            focusFrac * totalW - scroller.clientWidth * anchorViewportFrac
          )
        );
        scroller.scrollLeft = nextLeft;
        setScrollLeft(nextLeft);
      });
    },
    [displayTime, safeDur]
  );

  // Virtualized non-stretched tiles when zoomed > 1.05
  const isZoomed = zoom > 1.05 && duration > 0;
  const trackWidthPx = Math.max(viewportWidth, viewportWidth * zoom);
  const totalTiles = Math.max(1, Math.ceil(trackWidthPx / TILE_W));
  const startTile = Math.max(0, Math.floor((scrollLeft - 160) / TILE_W));
  const endTile = Math.min(
    totalTiles - 1,
    Math.ceil((scrollLeft + viewportWidth + 160) / TILE_W)
  );

  // Debounced on-demand extraction of exact frames for zoomed viewport (runs quietly in background)
  useEffect(() => {
    if (!isZoomed || duration <= 0) return;
    const timer = setTimeout(() => {
      const tileDur = (TILE_W / trackWidthPx) * safeDur;
      const currentThumbs = thumbnailsRef.current;
      const missing: number[] = [];
      for (let k = startTile; k <= endTile; k++) {
        const tileTime = Math.min(
          safeDur - 0.05,
          Math.max(0, ((k + 0.5) * TILE_W / trackWidthPx) * safeDur)
        );
        let nearest = Infinity;
        for (const th of currentThumbs) {
          const d = Math.abs(th.time - tileTime);
          if (d < nearest) nearest = d;
        }
        if (nearest > tileDur * 0.45) {
          missing.push(tileTime);
          if (missing.length >= 10) break;
        }
      }
      if (missing.length > 0) {
        onRequestThumbnailTimesRef.current(missing);
      }
    }, 280);
    return () => clearTimeout(timer);
  }, [
    duration,
    endTile,
    isZoomed,
    safeDur,
    startTile,
    trackWidthPx,
  ]);

  const handleFitTrim = () => {
    if (duration <= 0) return;
    const span = Math.max(0.5, trimOut - trimIn);
    const targetZoom = Math.max(1, Math.min(20, (duration / span) * 0.9));
    const mid = (trimIn + trimOut) * 0.5;
    applyZoom(targetZoom, mid, 0.5);
  };

  const clientXToTime = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return frac * safeDur;
  };

  const scheduleSeek = (t: number) => {
    setScrubTime(t);
    pendingSeekRef.current = t;
    if (seekRafRef.current === null) {
      seekRafRef.current = requestAnimationFrame(() => {
        seekRafRef.current = null;
        if (pendingSeekRef.current !== null) {
          onSeek(pendingSeekRef.current);
          pendingSeekRef.current = null;
        }
      });
    }
  };

  const handleTrackPointerDown = (e: React.PointerEvent) => {
    if (!trackRef.current || duration <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    scheduleSeek(clientXToTime(e.clientX));
  };

  const handleTrackPointerMove = (e: React.PointerEvent) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (rect) {
      setHoverX(e.clientX - rect.left);
      setHoverTime(clientXToTime(e.clientX));
    }
    if (e.buttons === 1 && duration > 0) {
      scheduleSeek(clientXToTime(e.clientX));
    }
  };

  const handleTrackPointerUp = () => {
    setScrubTime(null);
  };

  // Direct scroll wheel zooms timeline around cursor; Shift+Wheel pans horizontally
  const handleWheelZoom = (e: React.WheelEvent) => {
    if (!duration) return;
    const scroller = scrollRef.current;
    if (e.shiftKey && scroller) {
      e.preventDefault();
      scroller.scrollLeft += e.deltaY;
      setScrollLeft(scroller.scrollLeft);
      return;
    }
    e.preventDefault();
    const anchor = clientXToTime(e.clientX);
    const sRect = scroller?.getBoundingClientRect();
    const vpFrac =
      sRect && sRect.width > 0
        ? Math.max(0, Math.min(1, (e.clientX - sRect.left) / sRect.width))
        : 0.5;
    const factor = e.deltaY < 0 ? 1.28 : 1 / 1.28;
    applyZoom(zoom * factor, anchor, vpFrac);
  };

  // Dragging or clicking the overview minimap bar pans the zoomed viewport
  const panFromMinimapClientX = (clientX: number) => {
    const mRect = minimapRef.current?.getBoundingClientRect();
    const scroller = scrollRef.current;
    if (!mRect || !scroller || mRect.width <= 0) return;
    const frac = Math.max(0, Math.min(1, (clientX - mRect.left) / mRect.width));
    const totalW = scroller.clientWidth * zoom;
    const nextLeft = Math.max(
      0,
      Math.min(totalW - scroller.clientWidth, frac * totalW - scroller.clientWidth * 0.5)
    );
    scroller.scrollLeft = nextLeft;
    setScrollLeft(nextLeft);
  };

  const startMinimapDrag = (e: React.PointerEvent) => {
    if (duration <= 0 || zoom <= 1.01) return;
    e.preventDefault();
    panFromMinimapClientX(e.clientX);
    const onMove = (ev: PointerEvent) => panFromMinimapClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startTrimDrag = (edge: "in" | "out", e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const onMove = (ev: PointerEvent) => {
      const t = clientXToTime(ev.clientX);
      if (edge === "in") {
        onChangeTrim(Math.max(0, Math.min(trimOut - 0.1, t)), trimOut);
      } else {
        onChangeTrim(trimIn, Math.min(safeDur, Math.max(trimIn + 0.1, t)));
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startCutEdgeDrag = (
    cutId: string,
    edge: "start" | "end",
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    e.preventDefault();
    const onMove = (ev: PointerEvent) => {
      const t = clientXToTime(ev.clientX);
      onChangeCuts(
        cuts.map((c) => {
          if (c.id !== cutId) return c;
          if (edge === "start") {
            return { ...c, start: Math.max(trimIn, Math.min(c.end - 0.1, t)) };
          }
          return { ...c, end: Math.min(trimOut, Math.max(c.start + 0.1, t)) };
        })
      );
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  interface TimedBarItem {
    kind: "overlay" | "image" | "text";
    id: string;
    name: string;
    startTime: number | null;
    endTime: number | null;
    barStart: number;
    barEnd: number;
  }

  const timedBars: TimedBarItem[] = [];
  if (duration > 0) {
    for (const t of texts) {
      if (!t.enabled || (t.startTime == null && t.endTime == null)) continue;
      timedBars.push({
        kind: "text",
        id: t.id,
        name: t.name,
        startTime: t.startTime ?? null,
        endTime: t.endTime ?? null,
        barStart: Math.max(0, t.startTime ?? 0),
        barEnd: Math.min(safeDur, t.endTime ?? safeDur),
      });
    }
    for (const im of images) {
      if (!im.enabled || (!im.isAnimated && im.startTime == null && im.endTime == null)) {
        continue;
      }
      timedBars.push({
        kind: "image",
        id: im.id,
        name: im.name,
        startTime: im.startTime ?? null,
        endTime: im.endTime ?? null,
        barStart: Math.max(0, im.startTime ?? 0),
        barEnd: Math.min(safeDur, im.endTime ?? safeDur),
      });
    }
    for (const ov of overlays) {
      if (!ov.enabled || (ov.startTime == null && ov.endTime == null)) continue;
      timedBars.push({
        kind: "overlay",
        id: ov.id,
        name: ov.name,
        startTime: ov.startTime ?? null,
        endTime: ov.endTime ?? null,
        barStart: Math.max(0, ov.startTime ?? 0),
        barEnd: Math.min(safeDur, ov.endTime ?? safeDur),
      });
    }
  }

  const startTimingBarDrag = (
    item: TimedBarItem,
    mode: "start" | "end" | "move",
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    e.preventDefault();
    onSelectTarget({ kind: item.kind, id: item.id });
    const anchorTime = clientXToTime(e.clientX);
    const origStart = item.barStart;
    const origEnd = Math.max(item.barStart + 0.1, item.barEnd);
    const span = origEnd - origStart;
    const round2 = (v: number) => Math.round(v * 100) / 100;

    const onMove = (ev: PointerEvent) => {
      const t = clientXToTime(ev.clientX);
      if (mode === "start") {
        const nextS = round2(Math.max(0, Math.min(origEnd - 0.1, t)));
        onUpdateLayerTiming(item.kind, item.id, nextS, item.endTime);
      } else if (mode === "end") {
        const nextE = round2(Math.min(safeDur, Math.max(origStart + 0.1, t)));
        onUpdateLayerTiming(item.kind, item.id, item.startTime, nextE);
      } else {
        const delta = t - anchorTime;
        const clampedStart = Math.max(0, Math.min(safeDur - span, origStart + delta));
        const nextS = round2(clampedStart);
        const nextE = round2(Math.min(safeDur, clampedStart + span));
        onUpdateLayerTiming(item.kind, item.id, nextS, nextE);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const baseThumbByIndex = new Map<number, ThumbnailItem>();
  for (const th of thumbnails) {
    if (th.index < 10_000) baseThumbByIndex.set(th.index, th);
  }

  const findNearestThumb = (targetTime: number): ThumbnailItem | null => {
    if (thumbnails.length === 0) return null;
    let best = thumbnails[0];
    let bestDist = Math.abs(best.time - targetTime);
    for (let i = 1; i < thumbnails.length; i++) {
      const d = Math.abs(thumbnails[i].time - targetTime);
      if (d < bestDist) {
        best = thumbnails[i];
        bestDist = d;
      }
    }
    return best;
  };

  const pendingRange =
    pendingCutStart !== null
      ? {
          start: Math.min(pendingCutStart, displayTime),
          end: Math.max(pendingCutStart, displayTime),
        }
      : null;

  const vpLeftPct = trackWidthPx > 0 ? (scrollLeft / trackWidthPx) * 100 : 0;
  const vpWidthPct =
    trackWidthPx > 0 ? Math.min(100, (viewportWidth / trackWidthPx) * 100) : 100;

  return (
    <div className="h-[132px] shrink-0 bg-[#0d1018] border-t border-slate-800/80 flex flex-col select-none">
      {/* Flat Metro Timeline Ruler & Zoom Controls */}
      <div className="h-8 px-3 border-b border-slate-800/70 flex items-center justify-between gap-2 text-xs text-slate-300">
        <div className="flex items-center gap-3 min-w-0 truncate">
          <span className="whitespace-nowrap">
            Clip Start:{" "}
            <strong className="font-mono text-indigo-300">
              {formatTimecode(trimIn)}
            </strong>
          </span>
          <span className="whitespace-nowrap">
            Clip End:{" "}
            <strong className="font-mono text-indigo-300">
              {formatTimecode(trimOut)}
            </strong>
          </span>
          {duration > 0 && (
            <span className="whitespace-nowrap">
              Final Length:{" "}
              <strong className="font-mono text-emerald-300">
                {formatTimecode(effectiveDuration)}
              </strong>
            </span>
          )}
          {cuts.length > 0 && (
            <span className="text-rose-300 whitespace-nowrap">
              {cuts.length} middle cut{cuts.length > 1 ? "s" : ""}
            </span>
          )}
          {pendingCutStart !== null && (
            <span className="text-amber-300 font-medium animate-pulse whitespace-nowrap">
              Marking Cut from {formatTimecode(pendingCutStart)} → Cut End (C)
            </span>
          )}
        </div>

        {/* Zoom Toolbar */}
        <div className="flex items-center border border-slate-800 bg-[#11151f] rounded-[2px] shrink-0 overflow-hidden">
          <button
            onClick={() => applyZoom(zoom / 1.5)}
            disabled={duration <= 0 || zoom <= 1}
            title="Zoom out timeline (Scroll Down)"
            aria-label="Zoom out timeline"
            className="h-6 px-2 hover:bg-slate-800 text-slate-300 hover:text-white disabled:opacity-35 border-r border-slate-800 flex items-center"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <div className="flex items-center gap-1.5 px-2 border-r border-slate-800">
            <input
              type="range"
              min={1}
              max={20}
              step={0.25}
              value={zoom}
              disabled={duration <= 0}
              onChange={(e) => applyZoom(Number(e.target.value))}
              aria-label="Timeline zoom level"
              title="Timeline zoom level (Scroll on timeline to zoom)"
              className="w-20 h-1 cursor-pointer disabled:opacity-40"
            />
            <span className="font-mono text-[11px] text-slate-200 w-9 text-right">
              {zoom.toFixed(1)}×
            </span>
          </div>
          <button
            onClick={() => applyZoom(zoom * 1.5)}
            disabled={duration <= 0 || zoom >= 20}
            title="Zoom in timeline (Scroll Up)"
            aria-label="Zoom in timeline"
            className="h-6 px-2 hover:bg-slate-800 text-slate-300 hover:text-white disabled:opacity-35 border-r border-slate-800 flex items-center"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={handleFitTrim}
            disabled={duration <= 0}
            title="Zoom to fit your trimmed Clip Start → Clip End range"
            className="h-6 px-2 hover:bg-slate-800 text-slate-200 hover:text-white disabled:opacity-35 border-r border-slate-800 flex items-center gap-1 text-xs font-medium"
          >
            <Maximize2 className="w-3 h-3 text-indigo-400" />
            <span>Fit Trim</span>
          </button>
          <button
            onClick={() => applyZoom(1)}
            disabled={duration <= 0 || zoom <= 1.01}
            title="Reset timeline zoom back to full clip (1.0×)"
            className="h-6 px-2 hover:bg-slate-800 text-slate-200 hover:text-white disabled:opacity-35 flex items-center gap-1 text-xs font-medium"
          >
            <RotateCcw className="w-3 h-3 text-emerald-400" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Overarching Overview Minimap Bar (Shows Full Video & Draggable Zoom Window) */}
      <div className="px-3 pt-1">
        <div
          ref={minimapRef}
          onPointerDown={startMinimapDrag}
          title={
            zoom > 1.05
              ? "Drag highlighted window to pan zoomed timeline"
              : "Overview of full video (scroll on timeline to zoom in)"
          }
          className={`relative h-3.5 rounded-[2px] bg-[#0a0d14] border border-slate-800/90 overflow-hidden ${
            zoom > 1.05 ? "cursor-grab active:cursor-grabbing" : "cursor-default"
          }`}
        >
          {/* Full clip baseline */}
          <div className="absolute top-1/2 left-0 right-0 h-px bg-slate-800 pointer-events-none" />
          {/* Trimmed range */}
          {duration > 0 && (
            <div
              style={{
                left: toPct(trimIn),
                width: `${Math.max(0.5, ((trimOut - trimIn) / safeDur) * 100)}%`,
              }}
              className="absolute inset-y-0.5 bg-indigo-500/25 border-x border-indigo-400/60 pointer-events-none"
            />
          )}
          {/* Interior cut ticks */}
          {cuts.map((c) => (
            <div
              key={c.id}
              style={{
                left: toPct(c.start),
                width: `${Math.max(0.4, ((c.end - c.start) / safeDur) * 100)}%`,
              }}
              className="absolute inset-y-0.5 bg-rose-500/70 pointer-events-none"
            />
          ))}
          {/* Playhead tick */}
          {duration > 0 && (
            <div
              style={{ left: toPct(displayTime) }}
              className="absolute inset-y-0 w-0.5 bg-white pointer-events-none z-10"
            />
          )}
          {/* Draggable Zoom Window */}
          {duration > 0 && (
            <div
              style={{ left: `${vpLeftPct}%`, width: `${vpWidthPct}%` }}
              className={`absolute inset-y-0 border pointer-events-none ${
                zoom > 1.05
                  ? "bg-white/15 border-cyan-400/90"
                  : "border-slate-600/50 bg-white/[0.03]"
              }`}
            />
          )}
        </div>
      </div>

      {/* Scrollable Zoomed Filmstrip Container */}
      <div
        ref={scrollRef}
        onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
        onWheel={handleWheelZoom}
        className="flex-1 overflow-x-auto overflow-y-hidden px-3 py-1.5"
      >
        <div
          ref={trackRef}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerUp}
          onPointerCancel={handleTrackPointerUp}
          onPointerLeave={() => setHoverTime(null)}
          style={{ width: `${zoom * 100}%`, minWidth: "100%" }}
          className="relative h-full rounded-[2px] bg-[#141926] border border-slate-800 overflow-hidden cursor-pointer"
        >
          {/* Filmstrip: 20 slots at 1x, crisp fixed-width virtualized tiles when zoomed */}
          {duration > 0 ? (
            isZoomed ? (
              <div className="absolute inset-0 pointer-events-none">
                {Array.from({ length: Math.max(0, endTile - startTile + 1) }).map(
                  (_, offset) => {
                    const k = startTile + offset;
                    const leftPx = k * TILE_W;
                    const wPx = Math.min(TILE_W, trackWidthPx - leftPx);
                    const tileTime = ((k + 0.5) * TILE_W / trackWidthPx) * safeDur;
                    const thumb = findNearestThumb(tileTime);
                    return thumb ? (
                      <img
                        key={k}
                        src={thumb.url}
                        alt=""
                        draggable={false}
                        style={{ left: leftPx, width: wPx }}
                        className="absolute inset-y-0 object-cover border-r border-black/30"
                      />
                    ) : (
                      <div
                        key={k}
                        style={{ left: leftPx, width: wPx }}
                        className="zc-skeleton absolute inset-y-0 border-r border-black/30"
                      />
                    );
                  }
                )}
              </div>
            ) : (
              <div className="absolute inset-0 flex">
                {Array.from({ length: BASE_THUMB_SLOTS }).map((_, idx) => {
                  const th = baseThumbByIndex.get(idx);
                  return th ? (
                    <img
                      key={idx}
                      src={th.url}
                      alt=""
                      draggable={false}
                      className="zc-thumb-enter h-full flex-1 min-w-0 object-cover border-r border-black/30 last:border-r-0 pointer-events-none"
                    />
                  ) : (
                    <div
                      key={idx}
                      className="zc-skeleton h-full flex-1 min-w-0 border-r border-black/30 last:border-r-0 pointer-events-none"
                    />
                  );
                })}
              </div>
            )
          ) : (
            <div className="w-full h-full flex items-center justify-center text-xs text-slate-400">
              No clip loaded
            </div>
          )}

          {/* Dimmed trimmed-out regions */}
          <div
            style={{ width: toPct(trimIn) }}
            className="absolute inset-y-0 left-0 bg-black/75 pointer-events-none"
          />
          <div
            style={{ left: toPct(trimOut), right: 0 }}
            className="absolute inset-y-0 bg-black/75 pointer-events-none"
          />

          {/* Live Pending Cut Selection Preview */}
          {pendingRange && (
            <div
              style={{
                left: `${(pendingRange.start / safeDur) * 100}%`,
                width: `${Math.max(0.25, ((pendingRange.end - pendingRange.start) / safeDur) * 100)}%`,
              }}
              className="absolute inset-y-0 bg-amber-500/35 border-x-2 border-amber-400 pointer-events-none z-10"
            >
              <span className="absolute top-0.5 left-1 px-1 bg-amber-500 text-[11px] font-bold text-slate-950 uppercase rounded-[2px]">
                Cut Preview
              </span>
            </div>
          )}

          {pendingCutStart !== null && (
            <div
              style={{ left: toPct(pendingCutStart) }}
              className="absolute inset-y-0 -translate-x-1/2 w-0.5 bg-amber-400 pointer-events-none z-20"
            />
          )}

          {/* Timed Overlay / GIF / Text Bars */}
          {timedBars.length > 0 && (
            <div className="absolute top-1 left-0 right-0 flex flex-col gap-0.5 pointer-events-none z-[15]">
              {timedBars.slice(0, 3).map((bar) => {
                const leftPct = (bar.barStart / safeDur) * 100;
                const widthPct = Math.max(
                  0.6,
                  ((Math.max(bar.barStart + 0.05, bar.barEnd) - bar.barStart) / safeDur) * 100
                );
                const isSel =
                  "id" in selected &&
                  selected.kind === bar.kind &&
                  selected.id === bar.id;
                const colorCls =
                  bar.kind === "text"
                    ? "bg-violet-600/80 border-violet-300 text-violet-100"
                    : bar.kind === "image"
                    ? "bg-emerald-600/80 border-emerald-300 text-emerald-100"
                    : "bg-cyan-600/80 border-cyan-300 text-cyan-100";
                return (
                  <div key={`${bar.kind}-${bar.id}`} className="relative h-3.5 w-full">
                    <div
                      onPointerDown={(e) => startTimingBarDrag(bar, "move", e)}
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      title={`${bar.name}: ${formatTimecode(bar.barStart)} → ${formatTimecode(bar.barEnd)} (drag to slide, edges to resize)`}
                      className={`pointer-events-auto absolute inset-y-0 px-1.5 flex items-center cursor-grab active:cursor-grabbing border rounded-[2px] text-[10px] font-semibold truncate ${colorCls} ${
                        isSel ? "ring-1 ring-white" : "opacity-85 hover:opacity-100"
                      }`}
                    >
                      <div
                        onPointerDown={(e) => startTimingBarDrag(bar, "start", e)}
                        className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-white/40"
                      />
                      <span className="truncate pointer-events-none">{bar.name}</span>
                      <div
                        onPointerDown={(e) => startTimingBarDrag(bar, "end", e)}
                        className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize hover:bg-white/40"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Interior Cut Ranges */}
          {cuts.map((cut) => {
            const leftPct = (cut.start / safeDur) * 100;
            const widthPct = Math.max(0.3, ((cut.end - cut.start) / safeDur) * 100);
            const isSel = selectedCutId === cut.id;
            return (
              <div
                key={cut.id}
                data-timeline-cut-id={cut.id}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectCut(cut.id);
                }}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                title={`Cut ${formatTimecode(cut.start)} → ${formatTimecode(cut.end)} (${cut.transition}) — click to inspect & edit`}
                className={`group absolute inset-y-0 flex items-center justify-center ${
                  isSel
                    ? "bg-rose-500/60 border-2 border-amber-300 z-10"
                    : "bg-rose-600/45 border-x-2 border-rose-400"
                }`}
              >
                <div
                  onPointerDown={(e) => startCutEdgeDrag(cut.id, "start", e)}
                  className="absolute inset-y-0 left-0 w-2 cursor-ew-resize hover:bg-rose-300/60"
                />
                <div
                  onPointerDown={(e) => startCutEdgeDrag(cut.id, "end", e)}
                  className="absolute inset-y-0 right-0 w-2 cursor-ew-resize hover:bg-rose-300/60"
                />
                <span className="px-1.5 py-0.5 bg-black/80 text-[11px] font-semibold text-rose-200 uppercase truncate max-w-[90%] pointer-events-none rounded-[2px]">
                  {cut.transition.replace("_", " ")}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onChangeCuts(cuts.filter((c) => c.id !== cut.id));
                  }}
                  title="Remove cut"
                  aria-label="Remove cut"
                  className="opacity-0 group-hover:opacity-100 absolute top-0.5 right-0.5 w-4 h-4 bg-rose-950/90 text-rose-200 flex items-center justify-center hover:bg-rose-600"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })}

          {/* Active Trim Bracket Box */}
          <div
            style={{
              left: toPct(trimIn),
              width: `${Math.max(0.3, ((trimOut - trimIn) / safeDur) * 100)}%`,
            }}
            className="absolute inset-y-0 border-y-2 border-indigo-400 pointer-events-none"
          />

          {/* Clip Start Handle */}
          <div
            onPointerDown={(e) => startTrimDrag("in", e)}
            style={{ left: toPct(trimIn) }}
            title="Drag to change where the clip starts"
            className="absolute inset-y-0 -translate-x-1/2 w-2.5 bg-indigo-500 hover:bg-indigo-400 cursor-ew-resize flex items-center justify-center shadow-lg z-10"
          >
            <div className="w-0.5 h-6 bg-white/80" />
          </div>

          {/* Clip End Handle */}
          <div
            onPointerDown={(e) => startTrimDrag("out", e)}
            style={{ left: toPct(trimOut) }}
            title="Drag to change where the clip ends"
            className="absolute inset-y-0 -translate-x-1/2 w-2.5 bg-indigo-500 hover:bg-indigo-400 cursor-ew-resize flex items-center justify-center shadow-lg z-10"
          >
            <div className="w-0.5 h-6 bg-white/80" />
          </div>

          {/* Playhead */}
          <div
            style={{ left: toPct(displayTime) }}
            className="absolute inset-y-0 -translate-x-1/2 w-0.5 bg-white shadow-[0_0_8px_rgba(255,255,255,0.9)] pointer-events-none z-20"
          >
            <div className="w-2 h-2 -ml-[3px] bg-white rotate-45 -mt-1" />
          </div>

          {/* Hover Timecode */}
          {hoverTime !== null && duration > 0 && (
            <div
              style={{ left: Math.max(24, hoverX) }}
              className="absolute bottom-0.5 -translate-x-1/2 px-1.5 py-0.5 bg-black/90 text-[11px] font-mono text-slate-200 pointer-events-none z-30 rounded-[2px]"
            >
              {formatTimecode(hoverTime)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
