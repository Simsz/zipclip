import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Crop,
  Eye,
  EyeOff,
  Gamepad2,
  GripVertical,
  Image as ImageIcon,
  Layers,
  Lock,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Square,
  Star,
  Trash2,
  Triangle,
  Type,
  Unlock,
  Volume2,
  VolumeX,
} from "lucide-react";
import { formatTimecode } from "../engine/playbackController";
import { resetTextAspectRatio } from "../engine/textRenderer";
import {
  TRANSITION_OPTIONS,
  type AudioTrackState,
  type BaseTransform,
  type CutRange,
  type ImageOverlay,
  type OverlayShape,
  type SelectedTarget,
  type TextOverlay,
  type TransitionType,
  type VideoOverlayConfig,
} from "../types/project";

export type InspectorTab = "layers" | "cuts" | "audio";

interface InspectorPanelProps {
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  hasMedia: boolean;
  outWidth: number;
  outHeight: number;
  srcWidth: number;
  srcHeight: number;
  duration: number;
  currentTime: number;
  onSeek: (time: number) => void;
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
  onStartPickCrop: (editingOverlayId: string | null) => void;
  onAddWatermark: () => void;
  onAddText: () => void;
  onOpenPresets: () => void;
  renamingTargetId: string | null;
  onClearRenamingTarget: () => void;
  onOpenContextMenu: (x: number, y: number, target: SelectedTarget) => void;
  cuts: CutRange[];
  selectedCutId: string | null;
  onSelectCutId: (id: string | null) => void;
  pendingCutStart: number | null;
  onChangeCuts: (cuts: CutRange[]) => void;
  onMarkCutToggle: () => void;
  onCancelPendingCut: () => void;
  onPreviewCut: (cut: CutRange) => void;
  audioTracks: AudioTrackState[];
  onChangeAudioTracks: (next: AudioTrackState[]) => void;
  masterGain: number;
  onChangeMasterGain: (g: number) => void;
  mixdownAudio: boolean;
  onChangeMixdownAudio: (v: boolean) => void;
  trackLevels: Record<number, number>;
}

const SHAPE_OPTIONS: { id: OverlayShape; label: string; Icon: React.FC<{ className?: string }> }[] = [
  { id: "rect", label: "Rect", Icon: Square },
  { id: "circle", label: "Circle", Icon: Circle },
  { id: "triangle", label: "Triangle", Icon: Triangle },
  { id: "star", label: "Star", Icon: Star },
];

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  activeTab,
  onChangeTab,
  hasMedia,
  outWidth,
  outHeight,
  srcWidth,
  srcHeight,
  duration,
  currentTime,
  onSeek,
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
  onStartPickCrop,
  onAddWatermark,
  onAddText,
  onOpenPresets,
  renamingTargetId,
  onClearRenamingTarget,
  onOpenContextMenu,
  cuts,
  selectedCutId,
  onSelectCutId,
  pendingCutStart,
  onChangeCuts,
  onMarkCutToggle,
  onCancelPendingCut,
  onPreviewCut,
  audioTracks,
  onChangeAudioTracks,
  masterGain,
  onChangeMasterGain,
  mixdownAudio,
  onChangeMixdownAudio,
  trackLevels,
}) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [baseScaleLocked, setBaseScaleLocked] = useState(true);
  const [expandedCutId, setExpandedCutId] = useState<string | null>(null);
  const cutRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const layerRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [layerDrag, setLayerDrag] = useState<{
    kind: "text" | "image" | "overlay";
    id: string;
    label: string;
    active: boolean;
    pointerX: number;
    pointerY: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    targetIndex: number;
  } | null>(null);
  const layerDragRef = useRef(layerDrag);
  layerDragRef.current = layerDrag;
  const suppressNextRowClickRef = useRef(false);

  // Sync external rename trigger (e.g. from right-click context menu)
  useEffect(() => {
    if (!renamingTargetId) return;
    const ov = overlays.find((o) => o.id === renamingTargetId);
    const im = images.find((i) => i.id === renamingTargetId);
    const tx = texts.find((t) => t.id === renamingTargetId);
    const found = ov || im || tx;
    if (found) {
      setRenamingId(found.id);
      setRenameValue(found.name);
    }
    onClearRenamingTarget();
  }, [renamingTargetId, overlays, images, texts, onClearRenamingTarget]);

  // Auto-expand and scroll to cut when selected from the timeline
  useEffect(() => {
    if (!selectedCutId) return;
    setExpandedCutId(selectedCutId);
    requestAnimationFrame(() => {
      cutRowRefs.current
        .get(selectedCutId)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, [selectedCutId]);

  // Collapse expanded cut when clicking away or switching away from the Cuts tab
  useEffect(() => {
    if (activeTab !== "cuts") {
      setExpandedCutId(null);
      return;
    }
    if (!expandedCutId) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const expandedEl = cutRowRefs.current.get(expandedCutId);
      if (expandedEl && expandedEl.contains(target)) return;
      if (target.closest("[data-timeline-cut-id]")) return;
      setExpandedCutId(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [activeTab, expandedCutId]);

  const selectedOverlay =
    selected.kind === "overlay"
      ? overlays.find((o) => o.id === selected.id) || null
      : null;
  const selectedImage =
    selected.kind === "image"
      ? images.find((i) => i.id === selected.id) || null
      : null;
  const selectedText =
    selected.kind === "text"
      ? texts.find((t) => t.id === selected.id) || null
      : null;

  const startLayerDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    kind: "text" | "image" | "overlay",
    id: string,
    label: string
  ) => {
    if (e.button !== 0 || renamingId === id) return;
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest("button") || targetEl.closest("input")) return;

    const rowEl = e.currentTarget;
    const rowRect = rowEl.getBoundingClientRect();
    const startY = e.clientY;
    const orderedIdsTopToBottom =
      kind === "text"
        ? [...texts].reverse().map((x) => x.id)
        : kind === "image"
        ? [...images].reverse().map((x) => x.id)
        : [...overlays].reverse().map((x) => x.id);

    const startIdx = Math.max(0, orderedIdsTopToBottom.indexOf(id));
    const slotMids = orderedIdsTopToBottom.map((cid) => {
      const r = layerRowRefs.current.get(`${kind}:${cid}`)?.getBoundingClientRect();
      return r ? r.top + r.height / 2 : startY;
    });

    const initial = {
      kind,
      id,
      label,
      active: false,
      pointerX: e.clientX,
      pointerY: e.clientY,
      offsetX: e.clientX - rowRect.left,
      offsetY: e.clientY - rowRect.top,
      width: rowRect.width,
      height: rowRect.height,
      targetIndex: startIdx,
    };
    layerDragRef.current = initial;
    setLayerDrag(initial);

    const onMove = (ev: PointerEvent) => {
      const cur = layerDragRef.current;
      if (!cur) return;
      if (!cur.active && Math.abs(ev.clientY - startY) <= 4) return;

      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < slotMids.length; i++) {
        const dist = Math.abs(ev.clientY - slotMids[i]);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }

      const next = {
        ...cur,
        active: true,
        pointerX: ev.clientX,
        pointerY: ev.clientY,
        targetIndex: bestIdx,
      };
      layerDragRef.current = next;
      setLayerDrag(next);
    };

    const reorderByTargetIndex = <T extends { id: string }>(
      items: T[],
      draggedId: string,
      targetIndex: number
    ): T[] => {
      const topList = [...items].reverse();
      const fromIdx = topList.findIndex((x) => x.id === draggedId);
      if (fromIdx < 0) return items;
      const [moved] = topList.splice(fromIdx, 1);
      const clampedIdx = Math.max(0, Math.min(topList.length, targetIndex));
      topList.splice(clampedIdx, 0, moved);
      return [...topList].reverse();
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };

    const onUp = () => {
      cleanup();
      const cur = layerDragRef.current;
      layerDragRef.current = null;
      setLayerDrag(null);
      if (cur && cur.active) {
        suppressNextRowClickRef.current = true;
        requestAnimationFrame(() => {
          suppressNextRowClickRef.current = false;
        });
        if (cur.targetIndex !== startIdx) {
          if (cur.kind === "text") {
            onChangeTexts(reorderByTargetIndex(texts, cur.id, cur.targetIndex));
          } else if (cur.kind === "image") {
            onChangeImages(reorderByTargetIndex(images, cur.id, cur.targetIndex));
          } else {
            onChangeOverlays(reorderByTargetIndex(overlays, cur.id, cur.targetIndex));
          }
        }
        onSelect({ kind: cur.kind, id: cur.id });
      }
    };

    const onCancel = () => {
      cleanup();
      layerDragRef.current = null;
      setLayerDrag(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const cloneOverlay = (ov: VideoOverlayConfig) => {
    const copy: VideoOverlayConfig = {
      ...ov,
      id: crypto.randomUUID(),
      name: `${ov.name} Copy`,
      dest: {
        ...ov.dest,
        x: Math.min(0.9, ov.dest.x + 0.04),
        y: Math.min(0.9, ov.dest.y + 0.04),
      },
    };
    onChangeOverlays([...overlays, copy]);
    onSelect({ kind: "overlay", id: copy.id });
  };

  const resetAndLockOverlayAspect = (ov: VideoOverlayConfig) => {
    const cropPxW = ov.sourceCrop.w * srcWidth;
    const cropPxH = ov.sourceCrop.h * srcHeight;
    const cropAspect = cropPxW / Math.max(cropPxH, 1);
    const outAspect = outWidth / Math.max(outHeight, 1);
    const newW = (ov.dest.h * cropAspect) / outAspect;
    onChangeOverlays(
      overlays.map((o) =>
        o.id === ov.id
          ? { ...o, lockAspect: true, dest: { ...o.dest, w: Math.max(0.03, newW) } }
          : o
      )
    );
  };

  const resetAndLockImageAspect = (im: ImageOverlay) => {
    const imgAspect = im.naturalWidth / Math.max(im.naturalHeight, 1);
    const outAspect = outWidth / Math.max(outHeight, 1);
    const newW = (im.dest.h * imgAspect) / outAspect;
    onChangeImages(
      images.map((x) =>
        x.id === im.id
          ? { ...x, lockAspect: true, dest: { ...x.dest, w: Math.max(0.03, newW) } }
          : x
      )
    );
  };

  const renderRotationControl = (
    deg: number,
    onChangeDeg: (next: number) => void,
    label = "Rotation"
  ) => (
    <div className="flex items-center justify-between gap-2">
      <span className="text-slate-400">{label}</span>
      <div className="flex items-center gap-1.5">
        <input
          type="range"
          min={-180}
          max={180}
          value={deg}
          onChange={(e) => onChangeDeg(Number(e.target.value))}
          className="w-24"
        />
        <input
          type="number"
          min={-180}
          max={180}
          value={Math.round(deg)}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (!Number.isNaN(v)) onChangeDeg(Math.max(-180, Math.min(180, v)));
          }}
          className="w-12 bg-slate-950 border border-slate-700 rounded-[2px] px-1 py-0.5 font-mono text-[11px] text-right text-white focus:outline-none focus:border-indigo-500"
        />
        <span className="text-slate-400 text-xs">°</span>
        <button
          onClick={() => onChangeDeg(0)}
          title="Reset rotation to 0°"
          aria-label={`Reset ${label} to 0 degrees`}
          className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
        >
          0°
        </button>
      </div>
    </div>
  );

  const renderTimingControls = (opts: {
    startTime?: number | null;
    endTime?: number | null;
    onUpdate: (patch: {
      startTime?: number | null;
      endTime?: number | null;
      loopAnimation?: boolean;
    }) => void;
    isGif?: boolean;
    animDurationSec?: number;
    loopAnimation?: boolean;
  }) => {
    const s = opts.startTime ?? null;
    const e = opts.endTime ?? null;
    const hasWindow = s != null || e != null;
    const maxDur = duration > 0 ? duration : undefined;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const windowSummary = !hasWindow
      ? "Full clip"
      : s != null && e != null
      ? `${formatTimecode(s)} → ${formatTimecode(e)}`
      : s != null
      ? `From ${formatTimecode(s)}`
      : `Until ${formatTimecode(e!)}`;

    return (
      <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
        <div className="flex items-center justify-between gap-1.5">
          <span className="flex items-center gap-1 text-slate-300 font-medium">
            <Clock className="w-3 h-3 text-slate-400" />
            <span>Timeline Window</span>
          </span>
          <div className="flex items-center gap-1">
            <span className="font-mono text-[11px] text-slate-300">{windowSummary}</span>
            {hasWindow && (
              <button
                onClick={() => opts.onUpdate({ startTime: null, endTime: null })}
                title="Show overlay for the full clip"
                className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-200"
              >
                Full Clip
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={() => {
              const t = round2(Math.max(0, maxDur != null ? Math.min(currentTime, maxDur) : currentTime));
              const nextEnd = e != null && e <= t ? null : e;
              opts.onUpdate({ startTime: t, endTime: nextEnd });
            }}
            title="Start showing this overlay at the current playhead time"
            className="flex-1 py-1 px-1.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
          >
            Show Here
          </button>
          <button
            onClick={() => {
              const t = round2(Math.max(0.05, maxDur != null ? Math.min(currentTime, maxDur) : currentTime));
              const nextStart = s != null && s >= t ? Math.max(0, round2(t - 0.5)) : s;
              opts.onUpdate({ startTime: nextStart, endTime: t });
            }}
            title="Hide this overlay starting at the current playhead time"
            className="flex-1 py-1 px-1.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
          >
            Hide Here
          </button>
          {s != null && (
            <button
              onClick={() => onSeek(s)}
              title="Jump playhead to start of this overlay"
              className="py-1 px-2 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-indigo-300"
            >
              Jump
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex items-center justify-between gap-1 bg-slate-950/70 border border-slate-800 px-1.5 py-1 rounded-[2px]">
            <span className="text-[11px] text-slate-400">Start</span>
            <input
              type="number"
              min={0}
              max={maxDur}
              step={0.1}
              placeholder="0.0s"
              value={s ?? ""}
              onChange={(ev) => {
                const raw = ev.target.value.trim();
                if (!raw) {
                  opts.onUpdate({ startTime: null });
                  return;
                }
                const v = Number(raw);
                if (!Number.isNaN(v)) {
                  const clamped = Math.max(0, maxDur != null ? Math.min(v, maxDur) : v);
                  opts.onUpdate({
                    startTime: round2(clamped),
                    endTime: e != null && e <= clamped ? null : e,
                  });
                }
              }}
              className="w-16 bg-transparent text-right font-mono text-[11px] text-white outline-none"
            />
          </label>
          <label className="flex items-center justify-between gap-1 bg-slate-950/70 border border-slate-800 px-1.5 py-1 rounded-[2px]">
            <span className="text-[11px] text-slate-400">End</span>
            <input
              type="number"
              min={0}
              max={maxDur}
              step={0.1}
              placeholder="End"
              value={e ?? ""}
              onChange={(ev) => {
                const raw = ev.target.value.trim();
                if (!raw) {
                  opts.onUpdate({ endTime: null });
                  return;
                }
                const v = Number(raw);
                if (!Number.isNaN(v)) {
                  const clamped = Math.max(0, maxDur != null ? Math.min(v, maxDur) : v);
                  opts.onUpdate({
                    startTime: s != null && s >= clamped ? Math.max(0, round2(clamped - 0.5)) : s,
                    endTime: round2(clamped),
                  });
                }
              }}
              className="w-16 bg-transparent text-right font-mono text-[11px] text-white outline-none"
            />
          </label>
        </div>

        {opts.isGif && (
          <div className="flex items-center justify-between gap-1 pt-1">
            <span className="text-[11px] text-emerald-300 font-medium">
              GIF ({(opts.animDurationSec ?? 1.0).toFixed(2)}s)
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => opts.onUpdate({ loopAnimation: opts.loopAnimation === false })}
                title="Toggle between looping continuously or playing once"
                className={`px-2 py-0.5 rounded-[2px] text-[11px] font-medium border ${
                  opts.loopAnimation !== false
                    ? "bg-emerald-600/25 border-emerald-500/50 text-emerald-200"
                    : "bg-slate-800 border-slate-700 text-slate-200"
                }`}
              >
                {opts.loopAnimation !== false ? "Loop GIF" : "Play Once"}
              </button>
              <button
                onClick={() => {
                  const gifDur = Math.max(0.2, opts.animDurationSec || 1.0);
                  const startAt = round2(s ?? Math.max(0, currentTime));
                  const rawEnd = round2(startAt + gifDur);
                  const endAt = maxDur != null ? Math.min(maxDur, rawEnd) : rawEnd;
                  opts.onUpdate({
                    startTime: startAt,
                    endTime: endAt,
                    loopAnimation: false,
                  });
                }}
                title="Play GIF once starting at Start / Playhead and match window length to GIF duration"
                className="px-2 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-emerald-200 border border-slate-700"
              >
                Fit GIF
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  // Foreground at TOP -> Background at BOTTOM
  const overlaysTopToBottom = [...overlays].reverse();
  const imagesTopToBottom = [...images].reverse();
  const textsTopToBottom = [...texts].reverse();

  const renderGhostSlot = (key: string) => (
    <div
      key={key}
      style={{ height: layerDrag?.height ?? 32 }}
      className="rounded-[2px] border-2 border-dashed border-cyan-400/80 bg-cyan-500/10 flex items-center justify-center text-[11px] font-medium text-cyan-300"
    >
      Drop here
    </div>
  );

  const buildDisplaySlots = <T extends { id: string }>(
    items: T[],
    kind: "text" | "image" | "overlay"
  ): Array<{ kind: "item"; item: T } | { kind: "ghost" }> => {
    const isDraggingThisKind = layerDrag?.active && layerDrag.kind === kind;
    if (!isDraggingThisKind || !layerDrag) {
      return items.map((item) => ({ kind: "item", item }));
    }
    const remaining = items.filter((x) => x.id !== layerDrag.id);
    const out: Array<{ kind: "item"; item: T } | { kind: "ghost" }> = remaining.map(
      (item) => ({ kind: "item", item })
    );
    const insertIdx = Math.max(0, Math.min(out.length, layerDrag.targetIndex));
    out.splice(insertIdx, 0, { kind: "ghost" });
    return out;
  };

  return (
    <aside className="w-80 shrink-0 bg-[#10141e] border-l border-slate-800/80 flex flex-col select-none">
      {/* Tabs */}
      <div className="grid grid-cols-3 border-b border-slate-800/80 bg-[#0d1018]">
        {(
          [
            { id: "layers", label: "Overlays", Icon: Layers },
            { id: "cuts", label: `Cuts (${cuts.length})`, Icon: Scissors },
            { id: "audio", label: `Audio (${audioTracks.length})`, Icon: Volume2 },
          ] as const
        ).map(({ id, label, Icon }) => (
          <button
            key={id}
            onClick={() => onChangeTab(id)}
            className={`py-2.5 px-2 text-xs font-medium flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
              activeTab === id
                ? "border-indigo-500 text-white bg-[#141926]"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-800/80">
        {/* OVERLAYS, WATERMARKS & TEXT TAB */}
        {activeTab === "layers" && (
          <>
            <div className="grid grid-cols-3 border-b border-slate-800">
              <button
                onClick={() => onStartPickCrop(null)}
                disabled={!hasMedia}
                title="Crop and zoom a HUD element from the clip"
                className="flex items-center justify-center gap-1.5 py-2.5 px-1.5 bg-cyan-600/15 hover:bg-cyan-600/25 border-r border-slate-800 text-xs font-semibold text-cyan-300 disabled:opacity-35 transition-colors whitespace-nowrap"
              >
                <Crop className="w-3.5 h-3.5 shrink-0" />
                <span>+ HUD</span>
              </button>
              <button
                onClick={onAddWatermark}
                disabled={!hasMedia}
                title="Add a watermark image or animated GIF (PNG/JPG/WebP/GIF)"
                className="flex items-center justify-center gap-1.5 py-2.5 px-1.5 bg-emerald-600/15 hover:bg-emerald-600/25 border-r border-slate-800 text-xs font-semibold text-emerald-300 disabled:opacity-35 transition-colors whitespace-nowrap"
              >
                <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                <span>+ Image</span>
              </button>
              <button
                onClick={onAddText}
                disabled={!hasMedia}
                title="Add customizable text overlay"
                className="flex items-center justify-center gap-1.5 py-2.5 px-1.5 bg-violet-600/15 hover:bg-violet-600/25 text-xs font-semibold text-violet-300 disabled:opacity-35 transition-colors whitespace-nowrap"
              >
                <Type className="w-3.5 h-3.5 shrink-0" />
                <span>+ Text</span>
              </button>
            </div>

            {/* Visual Inventory (Encapsulated between Green FRONT bar & Red BACK bar) */}
            <div className="p-2.5 space-y-2">
              <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-300">
                <span>Layer Inventory</span>
              </div>

              <div className="border border-slate-800 rounded-[2px] overflow-hidden bg-[#0c1018]">
                <div className="h-5 px-2 bg-emerald-500/20 border-b border-emerald-500/40 border-t-2 border-t-emerald-500 text-[11px] font-bold uppercase tracking-widest text-emerald-300 flex items-center justify-center">
                  Front
                </div>

                <div className="p-1.5 space-y-1">
                  {overlays.length === 0 && images.length === 0 && texts.length === 0 && (
                    <div className="p-2 bg-slate-900/50 border border-slate-800 text-xs text-slate-400 text-center">
                      No overlays, watermarks, or text yet.
                    </div>
                  )}

                  {/* Text items (foreground) */}
                  {buildDisplaySlots(textsTopToBottom, "text").map((slot, sIdx) => {
                    if (slot.kind === "ghost") {
                      return renderGhostSlot(`ghost-text-${sIdx}`);
                    }
                    const t = slot.item;
                    const isSel = selected.kind === "text" && selected.id === t.id;
                    return (
                      <div
                        key={t.id}
                        ref={(el) => {
                          if (el) layerRowRefs.current.set(`text:${t.id}`, el);
                          else layerRowRefs.current.delete(`text:${t.id}`);
                        }}
                        onPointerDown={(e) => startLayerDrag(e, "text", t.id, t.name)}
                        onClick={() => {
                          if (suppressNextRowClickRef.current) return;
                          onSelect({ kind: "text", id: t.id });
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelect({ kind: "text", id: t.id });
                          onOpenContextMenu(e.clientX, e.clientY, { kind: "text", id: t.id });
                        }}
                        className={`flex items-center gap-1.5 px-2 py-1.5 rounded-[2px] border text-xs cursor-grab active:cursor-grabbing ${
                          isSel
                            ? "bg-violet-500/15 border-violet-500/60 text-white"
                            : "bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                        }`}
                      >
                        <GripVertical className="w-3 h-3 text-slate-500 shrink-0" />
                        <Type className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                        {renamingId === t.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => {
                              onChangeTexts(
                                texts.map((x) =>
                                  x.id === t.id
                                    ? { ...x, name: renameValue || x.name }
                                    : x
                                )
                              );
                              setRenamingId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="flex-1 bg-slate-950 px-1 py-0.5 rounded-[2px] text-xs text-white outline-none border border-violet-500 min-w-0"
                          />
                        ) : (
                          <span
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              setRenamingId(t.id);
                              setRenameValue(t.name);
                            }}
                            className="flex-1 truncate font-medium"
                          >
                            {t.name}
                          </span>
                        )}
                        {(t.startTime != null || t.endTime != null) && (
                          <span
                            title="Timed visibility window"
                            className="px-1 py-0.5 bg-violet-500/20 text-violet-200 border border-violet-500/40 rounded-[2px] text-[10px] font-mono shrink-0"
                          >
                            {formatTimecode(t.startTime ?? 0)}
                          </span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeTexts(
                              texts.map((x) =>
                                x.id === t.id ? { ...x, enabled: !x.enabled } : x
                              )
                            );
                          }}
                          title="Toggle visibility"
                          aria-label={`Toggle ${t.name} visibility`}
                          className="p-0.5 text-slate-400 hover:text-white"
                        >
                          {t.enabled ? (
                            <Eye className="w-3.5 h-3.5" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5 text-slate-600" />
                          )}
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeTexts(texts.filter((x) => x.id !== t.id));
                            if (isSel) onSelect({ kind: "none" });
                          }}
                          title="Delete text"
                          aria-label={`Delete ${t.name}`}
                          className="p-0.5 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* Watermark Images */}
                  {buildDisplaySlots(imagesTopToBottom, "image").map((slot, sIdx) => {
                    if (slot.kind === "ghost") {
                      return renderGhostSlot(`ghost-img-${sIdx}`);
                    }
                    const im = slot.item;
                    const isSel = selected.kind === "image" && selected.id === im.id;
                    return (
                      <div
                        key={im.id}
                        ref={(el) => {
                          if (el) layerRowRefs.current.set(`image:${im.id}`, el);
                          else layerRowRefs.current.delete(`image:${im.id}`);
                        }}
                        onPointerDown={(e) => startLayerDrag(e, "image", im.id, im.name)}
                        onClick={() => {
                          if (suppressNextRowClickRef.current) return;
                          onSelect({ kind: "image", id: im.id });
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelect({ kind: "image", id: im.id });
                          onOpenContextMenu(e.clientX, e.clientY, { kind: "image", id: im.id });
                        }}
                        className={`flex items-center gap-1.5 px-2 py-1.5 rounded-[2px] border text-xs cursor-grab active:cursor-grabbing ${
                          isSel
                            ? "bg-emerald-500/15 border-emerald-500/60 text-white"
                            : "bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                        }`}
                      >
                        <GripVertical className="w-3 h-3 text-slate-500 shrink-0" />
                        <ImageIcon className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        {renamingId === im.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => {
                              onChangeImages(
                                images.map((x) =>
                                  x.id === im.id
                                    ? { ...x, name: renameValue || x.name }
                                    : x
                                )
                              );
                              setRenamingId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="flex-1 bg-slate-950 px-1 py-0.5 rounded-[2px] text-xs text-white outline-none border border-emerald-500 min-w-0"
                          />
                        ) : (
                          <span
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              setRenamingId(im.id);
                              setRenameValue(im.name);
                            }}
                            className="flex-1 truncate font-medium"
                          >
                            {im.name}
                          </span>
                        )}
                        {im.isAnimated && (
                          <span className="px-1 py-0.5 bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 rounded-[2px] text-[9px] font-bold uppercase shrink-0">
                            GIF
                          </span>
                        )}
                        {(im.startTime != null || im.endTime != null) && (
                          <span
                            title="Timed visibility window"
                            className="px-1 py-0.5 bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 rounded-[2px] text-[10px] font-mono shrink-0"
                          >
                            {formatTimecode(im.startTime ?? 0)}
                          </span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeImages(
                              images.map((x) =>
                                x.id === im.id ? { ...x, enabled: !x.enabled } : x
                              )
                            );
                          }}
                          title="Enable/Disable"
                          aria-label={`Toggle ${im.name} visibility`}
                          className="p-0.5 text-slate-400 hover:text-white"
                        >
                          {im.enabled ? (
                            <Eye className="w-3.5 h-3.5" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5 text-slate-600" />
                          )}
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeImages(images.filter((x) => x.id !== im.id));
                            if (isSel) onSelect({ kind: "none" });
                          }}
                          title="Delete watermark"
                          aria-label={`Delete ${im.name}`}
                          className="p-0.5 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* HUD Overlays */}
                  {buildDisplaySlots(overlaysTopToBottom, "overlay").map((slot, sIdx) => {
                    if (slot.kind === "ghost") {
                      return renderGhostSlot(`ghost-ov-${sIdx}`);
                    }
                    const ov = slot.item;
                    const isSel = selected.kind === "overlay" && selected.id === ov.id;
                    return (
                      <div
                        key={ov.id}
                        ref={(el) => {
                          if (el) layerRowRefs.current.set(`overlay:${ov.id}`, el);
                          else layerRowRefs.current.delete(`overlay:${ov.id}`);
                        }}
                        onPointerDown={(e) => startLayerDrag(e, "overlay", ov.id, ov.name)}
                        onClick={() => {
                          if (suppressNextRowClickRef.current) return;
                          onSelect({ kind: "overlay", id: ov.id });
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelect({ kind: "overlay", id: ov.id });
                          onOpenContextMenu(e.clientX, e.clientY, { kind: "overlay", id: ov.id });
                        }}
                        className={`flex items-center gap-1.5 px-2 py-1.5 rounded-[2px] border text-xs cursor-grab active:cursor-grabbing ${
                          isSel
                            ? "bg-cyan-500/15 border-cyan-500/50 text-white"
                            : "bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                        }`}
                      >
                        <GripVertical className="w-3 h-3 text-slate-500 shrink-0" />
                        <Crop className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        {renamingId === ov.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => {
                              onChangeOverlays(
                                overlays.map((x) =>
                                  x.id === ov.id
                                    ? { ...x, name: renameValue || x.name }
                                    : x
                                )
                              );
                              setRenamingId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="flex-1 bg-slate-950 px-1 py-0.5 rounded-[2px] text-xs text-white outline-none border border-cyan-500 min-w-0"
                          />
                        ) : (
                          <span
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              setRenamingId(ov.id);
                              setRenameValue(ov.name);
                            }}
                            className="flex-1 truncate font-medium"
                          >
                            {ov.name}
                          </span>
                        )}
                        {(ov.startTime != null || ov.endTime != null) && (
                          <span
                            title="Timed visibility window"
                            className="px-1 py-0.5 bg-cyan-500/20 text-cyan-200 border border-cyan-500/40 rounded-[2px] text-[10px] font-mono shrink-0"
                          >
                            {formatTimecode(ov.startTime ?? 0)}
                          </span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingId(ov.id);
                            setRenameValue(ov.name);
                          }}
                          title="Rename"
                          aria-label={`Rename ${ov.name}`}
                          className="p-0.5 text-slate-400 hover:text-white"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            cloneOverlay(ov);
                          }}
                          title="Clone overlay"
                          aria-label={`Clone ${ov.name}`}
                          className="p-0.5 text-slate-400 hover:text-white"
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeOverlays(
                              overlays.map((x) =>
                                x.id === ov.id ? { ...x, enabled: !x.enabled } : x
                              )
                            );
                          }}
                          title="Enable/Disable"
                          aria-label={`Toggle ${ov.name} visibility`}
                          className="p-0.5 text-slate-400 hover:text-white"
                        >
                          {ov.enabled ? (
                            <Eye className="w-3.5 h-3.5" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5 text-slate-600" />
                          )}
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeOverlays(overlays.filter((x) => x.id !== ov.id));
                            if (isSel) onSelect({ kind: "none" });
                          }}
                          title="Delete overlay"
                          aria-label={`Delete ${ov.name}`}
                          className="p-0.5 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* Pinned Base Video Canvas Row (Background) */}
                  <div
                    onClick={() =>
                      hasMedia &&
                      onSelect(selected.kind === "base" ? { kind: "none" } : { kind: "base" })
                    }
                    onContextMenu={(e) => {
                      if (!hasMedia) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onSelect({ kind: "base" });
                      onOpenContextMenu(e.clientX, e.clientY, { kind: "base" });
                    }}
                    className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-[2px] border text-xs transition-colors ${
                      !hasMedia
                        ? "opacity-40 cursor-not-allowed bg-slate-900/40 border-slate-800 text-slate-500"
                        : selected.kind === "base"
                        ? "cursor-pointer bg-amber-500/15 border-amber-500/60 text-amber-200"
                        : "cursor-pointer bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {selected.kind === "base" ? (
                        <Unlock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      ) : (
                        <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      )}
                      <span className="font-medium truncate">Base Video Canvas</span>
                    </div>
                    <span
                      className={`px-1.5 py-0.5 text-[11px] font-semibold rounded-[2px] whitespace-nowrap ${
                        selected.kind === "base"
                          ? "bg-emerald-600 text-white"
                          : "bg-slate-800 text-slate-300"
                      }`}
                    >
                      {selected.kind === "base" ? "Confirm & Lock" : "Locked • Edit"}
                    </span>
                  </div>
                </div>

                <div className="h-5 px-2 bg-rose-500/20 border-t border-rose-500/40 border-b-2 border-b-rose-500 text-[11px] font-bold uppercase tracking-widest text-rose-300 flex items-center justify-center">
                  Back
                </div>
              </div>
            </div>

            {/* Selected HUD Overlay Properties */}
            {selectedOverlay && (
              <div className="p-2.5 bg-cyan-500/5 border-t border-cyan-500/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-cyan-300 truncate">
                    {selectedOverlay.name}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => onStartPickCrop(selectedOverlay.id)}
                      className="px-2 py-1 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
                    >
                      Re-pick Crop
                    </button>
                    <button
                      onClick={() => {
                        const currentlyLocked = selectedOverlay.lockAspect !== false;
                        if (currentlyLocked) {
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? { ...o, lockAspect: false }
                                : o
                            )
                          );
                        } else {
                          resetAndLockOverlayAspect(selectedOverlay);
                        }
                      }}
                      title={
                        selectedOverlay.lockAspect !== false
                          ? "Aspect ratio locked to source crop (click to unlock free stretch)"
                          : "Aspect ratio unlocked (click to snap back & lock to source crop)"
                      }
                      className={`px-2 py-1 rounded-[2px] text-[11px] font-medium flex items-center gap-1 ${
                        selectedOverlay.lockAspect !== false
                          ? "bg-cyan-600/30 border border-cyan-500/50 text-cyan-200"
                          : "bg-slate-800 hover:bg-slate-700 text-slate-300"
                      }`}
                    >
                      {selectedOverlay.lockAspect !== false ? (
                        <>
                          <Lock className="w-3 h-3" />
                          <span>Aspect Locked</span>
                        </>
                      ) : (
                        <>
                          <Unlock className="w-3 h-3" />
                          <span>Unlocked</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Shape Selector */}
                <div className="space-y-1">
                  <span className="text-xs text-slate-400 block">Shape</span>
                  <div className="grid grid-cols-4 border border-slate-800 bg-slate-950 rounded-[2px] overflow-hidden">
                    {SHAPE_OPTIONS.map(({ id, label, Icon }) => {
                      const active = (selectedOverlay.shape ?? "rect") === id;
                      return (
                        <button
                          key={id}
                          onClick={() =>
                            onChangeOverlays(
                              overlays.map((o) =>
                                o.id === selectedOverlay.id ? { ...o, shape: id } : o
                              )
                            )
                          }
                          className={`py-1.5 flex items-center justify-center gap-1 text-xs font-medium border-r border-slate-800 last:border-r-0 ${
                            active
                              ? "bg-cyan-600/30 text-cyan-200"
                              : "text-slate-300 hover:text-white hover:bg-slate-900"
                          }`}
                        >
                          <Icon className="w-3.5 h-3.5" />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Shape Angle (rotates mask without rotating underlying video) */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Shape Angle</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="range"
                      min={-180}
                      max={180}
                      value={selectedOverlay.shapeRotationDeg ?? 0}
                      onChange={(e) =>
                        onChangeOverlays(
                          overlays.map((o) =>
                            o.id === selectedOverlay.id
                              ? { ...o, shapeRotationDeg: Number(e.target.value) }
                              : o
                          )
                        )
                      }
                      className="w-20"
                    />
                    <input
                      type="number"
                      min={-180}
                      max={180}
                      value={Math.round(selectedOverlay.shapeRotationDeg ?? 0)}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (!Number.isNaN(v)) {
                          const clamped = Math.max(-180, Math.min(180, v));
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? { ...o, shapeRotationDeg: clamped }
                                : o
                            )
                          );
                        }
                      }}
                      className="w-11 bg-slate-950 border border-slate-700 rounded-[2px] px-1 py-0.5 font-mono text-[11px] text-right text-white focus:outline-none focus:border-cyan-500"
                    />
                    <span className="text-slate-400 text-xs">°</span>
                    <button
                      onClick={() => {
                        const cur = selectedOverlay.shapeRotationDeg ?? 0;
                        let next = ((cur + 90 + 180) % 360) - 180;
                        if (next <= -180) next += 360;
                        onChangeOverlays(
                          overlays.map((o) =>
                            o.id === selectedOverlay.id
                              ? { ...o, shapeRotationDeg: next }
                              : o
                          )
                        );
                      }}
                      title="Rotate shape mask +90° (video stays upright)"
                      className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-cyan-300"
                    >
                      +90°
                    </button>
                    <button
                      onClick={() =>
                        onChangeOverlays(
                          overlays.map((o) =>
                            o.id === selectedOverlay.id
                              ? { ...o, shapeRotationDeg: 0 }
                              : o
                          )
                        )
                      }
                      title="Reset shape angle to 0°"
                      className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
                    >
                      0°
                    </button>
                  </div>
                </div>

                {/* Edge Fuzzing / Dither */}
                <label className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Edge Fuzz</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0}
                      max={0.35}
                      step={0.01}
                      value={selectedOverlay.feather ?? 0}
                      onChange={(e) =>
                        onChangeOverlays(
                          overlays.map((o) =>
                            o.id === selectedOverlay.id
                              ? { ...o, feather: Number(e.target.value) }
                              : o
                          )
                        )
                      }
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(((selectedOverlay.feather ?? 0) / 0.35) * 100)}%
                    </span>
                  </div>
                </label>

                {renderRotationControl(
                  selectedOverlay.dest.rotationDeg,
                  (nextDeg) =>
                    onChangeOverlays(
                      overlays.map((o) =>
                        o.id === selectedOverlay.id
                          ? { ...o, dest: { ...o.dest, rotationDeg: nextDeg } }
                          : o
                      )
                    ),
                  "Full Rotate"
                )}

                <label className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Opacity</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.1}
                      max={1}
                      step={0.05}
                      value={selectedOverlay.opacity}
                      onChange={(e) =>
                        onChangeOverlays(
                          overlays.map((o) =>
                            o.id === selectedOverlay.id
                              ? { ...o, opacity: Number(e.target.value) }
                              : o
                          )
                        )
                      }
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(selectedOverlay.opacity * 100)}%
                    </span>
                  </div>
                </label>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedOverlay.borderWidth > 0}
                        onChange={(e) =>
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? {
                                    ...o,
                                    borderWidth: e.target.checked ? 2 : 0,
                                  }
                                : o
                            )
                          )
                        }
                        className="accent-cyan-500 rounded-[2px]"
                      />
                      <span>Border</span>
                    </label>
                    {selectedOverlay.borderWidth === 0 && (
                      <span className="text-[11px] text-slate-500">Off</span>
                    )}
                  </div>

                  {selectedOverlay.borderWidth > 0 && (
                    <div className="flex items-center justify-end gap-2 pl-5">
                      <input
                        type="color"
                        value={selectedOverlay.borderColor}
                        onChange={(e) =>
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? { ...o, borderColor: e.target.value }
                                : o
                            )
                          )
                        }
                        className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                      />
                      <input
                        type="range"
                        min={1}
                        max={10}
                        step={1}
                        value={selectedOverlay.borderWidth}
                        onChange={(e) =>
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? { ...o, borderWidth: Number(e.target.value) }
                                : o
                            )
                          )
                        }
                        className="w-28"
                      />
                      <span className="font-mono w-8 text-right">
                        {selectedOverlay.borderWidth}px
                      </span>
                    </div>
                  )}
                </div>

                {renderTimingControls({
                  startTime: selectedOverlay.startTime,
                  endTime: selectedOverlay.endTime,
                  onUpdate: (patch) =>
                    onChangeOverlays(
                      overlays.map((o) =>
                        o.id === selectedOverlay.id ? { ...o, ...patch } : o
                      )
                    ),
                })}
              </div>
            )}

            {/* Selected Watermark Image Properties */}
            {selectedImage && (
              <div className="p-2.5 bg-emerald-500/5 border-t border-emerald-500/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-emerald-300 truncate">
                    {selectedImage.name}
                  </span>
                  <button
                    onClick={() => {
                      const currentlyLocked = selectedImage.lockAspect !== false;
                      if (currentlyLocked) {
                        onChangeImages(
                          images.map((x) =>
                            x.id === selectedImage.id
                              ? { ...x, lockAspect: false }
                              : x
                          )
                        );
                      } else {
                        resetAndLockImageAspect(selectedImage);
                      }
                    }}
                    className={`px-2 py-1 rounded-[2px] text-[11px] font-medium flex items-center gap-1 ${
                      selectedImage.lockAspect !== false
                        ? "bg-emerald-600/30 border border-emerald-500/50 text-emerald-200"
                        : "bg-slate-800 hover:bg-slate-700 text-slate-300"
                    }`}
                  >
                    {selectedImage.lockAspect !== false ? (
                      <>
                        <Lock className="w-3 h-3" />
                        <span>Aspect Locked</span>
                      </>
                    ) : (
                      <>
                        <Unlock className="w-3 h-3" />
                        <span>Unlocked</span>
                      </>
                    )}
                  </button>
                </div>

                <label className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Opacity</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.05}
                      max={1}
                      step={0.05}
                      value={selectedImage.opacity}
                      onChange={(e) =>
                        onChangeImages(
                          images.map((x) =>
                            x.id === selectedImage.id
                              ? { ...x, opacity: Number(e.target.value) }
                              : x
                          )
                        )
                      }
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(selectedImage.opacity * 100)}%
                    </span>
                  </div>
                </label>

                {renderRotationControl(selectedImage.dest.rotationDeg, (nextDeg) =>
                  onChangeImages(
                    images.map((x) =>
                      x.id === selectedImage.id
                        ? { ...x, dest: { ...x.dest, rotationDeg: nextDeg } }
                        : x
                    )
                  )
                )}

                {renderTimingControls({
                  startTime: selectedImage.startTime,
                  endTime: selectedImage.endTime,
                  isGif: selectedImage.isAnimated,
                  animDurationSec: selectedImage.animationDurationSec,
                  loopAnimation: selectedImage.loopAnimation,
                  onUpdate: (patch) =>
                    onChangeImages(
                      images.map((x) =>
                        x.id === selectedImage.id ? { ...x, ...patch } : x
                      )
                    ),
                })}
              </div>
            )}

            {/* Selected Text Overlay Properties */}
            {selectedText && (
              <div className="p-2.5 bg-violet-500/5 border-t border-violet-500/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-violet-300">
                    Text Properties
                  </span>
                  <button
                    onClick={() =>
                      onChangeTexts(
                        texts.map((t) =>
                          t.id === selectedText.id
                            ? resetTextAspectRatio(t, outWidth, outHeight)
                            : t
                        )
                      )
                    }
                    title="Reset text box aspect ratio if stretched weirdly"
                    className="flex items-center gap-1 px-2 py-1 rounded-[2px] bg-violet-600/30 hover:bg-violet-600/50 text-[11px] font-semibold text-violet-200 border border-violet-500/40"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset Aspect Ratio
                  </button>
                </div>

                <textarea
                  rows={2}
                  value={selectedText.text}
                  onChange={(e) =>
                    onChangeTexts(
                      texts.map((t) =>
                        t.id === selectedText.id ? { ...t, text: e.target.value } : t
                      )
                    )
                  }
                  className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-2 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500"
                />

                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={selectedText.fontFamily}
                    onChange={(e) =>
                      onChangeTexts(
                        texts.map((t) =>
                          t.id === selectedText.id
                            ? { ...t, fontFamily: e.target.value }
                            : t
                        )
                      )
                    }
                    className="bg-slate-950 border border-slate-700 rounded-[2px] px-2 py-1 text-slate-200"
                  >
                    <option value="Inter">Inter</option>
                    <option value="Impact">Impact</option>
                    <option value="Arial Black">Arial Black</option>
                    <option value="Segoe UI">Segoe UI</option>
                    <option value="Consolas">Consolas</option>
                  </select>

                  <div className="flex items-center gap-1">
                    <button
                      onClick={() =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id ? { ...t, bold: !t.bold } : t
                          )
                        )
                      }
                      className={`flex-1 py-1 rounded-[2px] border font-bold ${
                        selectedText.bold
                          ? "bg-violet-600/30 border-violet-500 text-white"
                          : "bg-slate-950 border-slate-700 text-slate-400"
                      }`}
                    >
                      B
                    </button>
                    <button
                      onClick={() =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id ? { ...t, italic: !t.italic } : t
                          )
                        )
                      }
                      className={`flex-1 py-1 rounded-[2px] border italic ${
                        selectedText.italic
                          ? "bg-violet-600/30 border-violet-500 text-white"
                          : "bg-slate-950 border-slate-700 text-slate-400"
                      }`}
                    >
                      I
                    </button>
                    <button
                      onClick={() =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id
                              ? { ...t, bgEnabled: !t.bgEnabled }
                              : t
                          )
                        )
                      }
                      className={`flex-1 py-1 rounded-[2px] border text-[11px] ${
                        selectedText.bgEnabled
                          ? "bg-violet-600/30 border-violet-500 text-white"
                          : "bg-slate-950 border-slate-700 text-slate-400"
                      }`}
                    >
                      BG
                    </button>
                  </div>
                </div>

                {renderRotationControl(selectedText.dest.rotationDeg, (nextDeg) =>
                  onChangeTexts(
                    texts.map((t) =>
                      t.id === selectedText.id
                        ? { ...t, dest: { ...t.dest, rotationDeg: nextDeg } }
                        : t
                    )
                  )
                )}

                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-1.5">
                    <span className="text-slate-400">Fill</span>
                    <input
                      type="color"
                      value={selectedText.color}
                      onChange={(e) =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id ? { ...t, color: e.target.value } : t
                          )
                        )
                      }
                      className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-slate-400">Outline</span>
                    <input
                      type="color"
                      value={selectedText.strokeColor}
                      onChange={(e) =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id
                              ? { ...t, strokeColor: e.target.value }
                              : t
                          )
                        )
                      }
                      className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                    />
                    <input
                      type="range"
                      min={0}
                      max={10}
                      value={selectedText.strokeWidth}
                      onChange={(e) =>
                        onChangeTexts(
                          texts.map((t) =>
                            t.id === selectedText.id
                              ? { ...t, strokeWidth: Number(e.target.value) }
                              : t
                          )
                        )
                      }
                      className="w-16"
                    />
                  </label>
                </div>

                {renderTimingControls({
                  startTime: selectedText.startTime,
                  endTime: selectedText.endTime,
                  onUpdate: (patch) =>
                    onChangeTexts(
                      texts.map((t) =>
                        t.id === selectedText.id ? { ...t, ...patch } : t
                      )
                    ),
                })}
              </div>
            )}

            {/* Selected Base Video Stretch/Zoom (with Scale Aspect Lock) */}
            {selected.kind === "base" && (
              <div className="p-2.5 bg-amber-500/5 border-t border-amber-500/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-semibold text-amber-300 truncate">
                    Base Canvas Scale
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => setBaseScaleLocked((v) => !v)}
                      title={
                        baseScaleLocked
                          ? "Aspect ratio locked: Width & Height scale together"
                          : "Aspect ratio unlocked: stretch Width & Height independently"
                      }
                      className={`px-2 py-1 rounded-[2px] text-[11px] font-medium flex items-center gap-1 ${
                        baseScaleLocked
                          ? "bg-amber-500/25 border border-amber-500/50 text-amber-200"
                          : "bg-slate-800 hover:bg-slate-700 text-slate-200"
                      }`}
                    >
                      {baseScaleLocked ? (
                        <>
                          <Lock className="w-3 h-3" />
                          <span>Locked</span>
                        </>
                      ) : (
                        <>
                          <Unlock className="w-3 h-3" />
                          <span>Free</span>
                        </>
                      )}
                    </button>
                    <button
                      onClick={() =>
                        onChangeBaseTransform({
                          scaleX: 1,
                          scaleY: 1,
                          offsetX: 0,
                          offsetY: 0,
                        })
                      }
                      className="px-2 py-1 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
                    >
                      Reset
                    </button>
                    <button
                      onClick={() => onSelect({ kind: "none" })}
                      className="px-2 py-1 rounded-[2px] bg-emerald-600 hover:bg-emerald-500 text-[11px] font-semibold text-white flex items-center gap-1"
                    >
                      <Lock className="w-3 h-3" />
                      Lock
                    </button>
                  </div>
                </div>

                <label className="flex items-center justify-between">
                  <span className="text-slate-400">Width Scale</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.25}
                      max={3.0}
                      step={0.01}
                      value={baseTransform.scaleX}
                      onChange={(e) => {
                        const nx = Number(e.target.value);
                        if (baseScaleLocked) {
                          const factor = nx / Math.max(baseTransform.scaleX, 0.01);
                          onChangeBaseTransform({
                            ...baseTransform,
                            scaleX: nx,
                            scaleY: Math.max(0.1, baseTransform.scaleY * factor),
                          });
                        } else {
                          onChangeBaseTransform({ ...baseTransform, scaleX: nx });
                        }
                      }}
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(baseTransform.scaleX * 100)}%
                    </span>
                  </div>
                </label>

                <label className="flex items-center justify-between">
                  <span className="text-slate-400">Height Scale</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.25}
                      max={3.0}
                      step={0.01}
                      value={baseTransform.scaleY}
                      onChange={(e) => {
                        const ny = Number(e.target.value);
                        if (baseScaleLocked) {
                          const factor = ny / Math.max(baseTransform.scaleY, 0.01);
                          onChangeBaseTransform({
                            ...baseTransform,
                            scaleX: Math.max(0.1, baseTransform.scaleX * factor),
                            scaleY: ny,
                          });
                        } else {
                          onChangeBaseTransform({ ...baseTransform, scaleY: ny });
                        }
                      }}
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(baseTransform.scaleY * 100)}%
                    </span>
                  </div>
                </label>
                <p className="text-[11px] text-slate-400">
                  Tip: Zoom out the canvas view (bottom-right) to grab handles outside the frame.
                </p>
              </div>
            )}

            {/* Game Config Quick Bar */}
            <div className="p-2.5">
              <button
                onClick={onOpenPresets}
                className="w-full py-2 px-3 rounded-[2px] bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 text-xs font-medium text-slate-200 flex items-center justify-center gap-2"
              >
                <Gamepad2 className="w-4 h-4 text-violet-400" />
                Game Configs & Share Codes
              </button>
            </div>
          </>
        )}

        {/* COLLAPSIBLE CUTS & TRANSITIONS TAB */}
        {activeTab === "cuts" && (
          <div className="p-2.5 space-y-2.5">
            <div className="flex gap-1.5">
              <button
                onClick={onMarkCutToggle}
                disabled={!hasMedia}
                className={`flex-1 py-2 px-3 rounded-[2px] border text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40 transition-colors ${
                  pendingCutStart === null
                    ? "bg-rose-600/20 hover:bg-rose-600/30 border-rose-500/30 text-rose-300"
                    : "bg-rose-600 hover:bg-rose-500 border-rose-400 text-white animate-pulse"
                }`}
              >
                <Plus className="w-4 h-4" />
                {pendingCutStart === null
                  ? "Mark Cut Start (C)"
                  : `Mark Cut End from ${formatTimecode(pendingCutStart)} (C)`}
              </button>
              {pendingCutStart !== null && (
                <button
                  onClick={onCancelPendingCut}
                  title="Cancel pending cut"
                  className="px-2.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-300"
                >
                  Cancel
                </button>
              )}
            </div>

            {cuts.length === 0 ? (
              <div className="p-4 rounded-[2px] bg-slate-900/60 border border-slate-800 text-xs text-slate-400 text-center">
                No middle cuts yet. Scrub to where a boring part starts, click{" "}
                <strong className="text-slate-200">Cut Start (C)</strong>, scrub to where it ends, then click{" "}
                <strong className="text-slate-200">Cut End (C)</strong>!
              </div>
            ) : (
              <div className="space-y-1.5">
                {cuts.map((cut, idx) => {
                  const isExpanded = expandedCutId === cut.id;
                  const isSel = selectedCutId === cut.id;
                  return (
                    <div
                      key={cut.id}
                      ref={(el) => {
                        if (el) cutRowRefs.current.set(cut.id, el);
                        else cutRowRefs.current.delete(cut.id);
                      }}
                      className={`rounded-[2px] border text-xs transition-colors ${
                        isSel
                          ? "bg-slate-900 border-amber-400/80 ring-1 ring-amber-400/30"
                          : "bg-slate-900/80 border-slate-800"
                      }`}
                    >
                      {/* Collapsed Header Row */}
                      <div
                        onClick={() => {
                          onSelectCutId(cut.id);
                          setExpandedCutId((prev) => (prev === cut.id ? null : cut.id));
                        }}
                        className="px-2 py-2 flex items-center justify-between gap-1.5 cursor-pointer hover:bg-slate-800/60"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                          <span className="font-semibold text-slate-200 whitespace-nowrap">
                            Cut #{idx + 1}
                          </span>
                          <span className="font-mono text-[11px] text-rose-300 truncate">
                            {formatTimecode(cut.start)}→{formatTimecode(cut.end)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="px-1.5 py-0.5 bg-slate-800 text-[11px] uppercase text-slate-300 rounded-[2px]">
                            {cut.transition.replace("_", " ")}
                          </span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onChangeCuts(cuts.filter((c) => c.id !== cut.id));
                              if (isSel) onSelectCutId(null);
                            }}
                            title="Delete cut"
                            aria-label="Delete cut"
                            className="p-1 rounded-[2px] hover:bg-slate-800 text-slate-400 hover:text-rose-400"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Expanded Controls */}
                      {isExpanded && (
                        <div className="px-2.5 pb-2.5 pt-2 border-t border-slate-800 space-y-2">
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() =>
                                onChangeCuts(
                                  cuts.map((c) =>
                                    c.id === cut.id && currentTime < c.end - 0.1
                                      ? { ...c, start: currentTime }
                                      : c
                                  )
                                )
                              }
                              title="Snap this cut's start to the current playhead"
                              className="flex-1 py-1 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
                            >
                              Start = Here
                            </button>
                            <button
                              onClick={() =>
                                onChangeCuts(
                                  cuts.map((c) =>
                                    c.id === cut.id && currentTime > c.start + 0.1
                                      ? { ...c, end: currentTime }
                                      : c
                                  )
                                )
                              }
                              title="Snap this cut's end to the current playhead"
                              className="flex-1 py-1 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200"
                            >
                              End = Here
                            </button>
                            <button
                              onClick={() => onPreviewCut(cut)}
                              title="Jump 1.5s before cut and preview transition live"
                              className="px-2 py-1 rounded-[2px] bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 text-[11px] font-medium flex items-center gap-1"
                            >
                              <Play className="w-3 h-3 fill-current" />
                              Preview
                            </button>
                          </div>

                          <div className="space-y-1">
                            <label className="text-xs text-slate-400 block">
                              Transition Effect
                            </label>
                            <select
                              value={cut.transition}
                              onChange={(e) =>
                                onChangeCuts(
                                  cuts.map((c) =>
                                    c.id === cut.id
                                      ? {
                                          ...c,
                                          transition: e.target.value as TransitionType,
                                        }
                                      : c
                                  )
                                )
                              }
                              className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-2 py-1.5 text-xs text-slate-100"
                            >
                              {TRANSITION_OPTIONS.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.label} — {opt.desc}
                                </option>
                              ))}
                            </select>
                          </div>

                          {cut.transition !== "hard" && (
                            <label className="flex items-center justify-between gap-2 pt-0.5">
                              <span className="text-[11px] text-slate-400">
                                Duration
                              </span>
                              <div className="flex items-center gap-2">
                                <input
                                  type="range"
                                  min={60}
                                  max={1500}
                                  step={20}
                                  value={cut.transitionMs}
                                  onChange={(e) =>
                                    onChangeCuts(
                                      cuts.map((c) =>
                                        c.id === cut.id
                                          ? { ...c, transitionMs: Number(e.target.value) }
                                          : c
                                      )
                                    )
                                  }
                                  className="w-28"
                                />
                                <span className="font-mono text-[11px] w-12 text-right">
                                  {cut.transitionMs}ms
                                </span>
                              </div>
                            </label>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* AUDIO MIXER TAB */}
        {activeTab === "audio" && (
          <div className="p-2.5 space-y-2.5">
            <div className="p-2.5 rounded-[2px] bg-slate-900/90 border border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-200">Master Gain</span>
                <span className="font-mono text-indigo-300">
                  {Math.round(masterGain * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={2.5}
                step={0.05}
                value={masterGain}
                onDoubleClick={() => onChangeMasterGain(1.0)}
                onChange={(e) => onChangeMasterGain(Number(e.target.value))}
                className="w-full"
              />
              {audioTracks.length > 1 && (
                <label className="flex items-center justify-between pt-1 text-[11px] text-slate-300 cursor-pointer">
                  <span>Mix all tracks into stereo MP4</span>
                  <input
                    type="checkbox"
                    checked={mixdownAudio}
                    onChange={(e) => onChangeMixdownAudio(e.target.checked)}
                    className="rounded-[2px] accent-indigo-500"
                  />
                </label>
              )}
            </div>

            {audioTracks.length === 0 ? (
              <div className="p-4 rounded-[2px] bg-slate-900/60 border border-slate-800 text-xs text-slate-400 text-center">
                {hasMedia
                  ? "No audio tracks detected in this video."
                  : "Load a video to adjust packaged audio tracks."}
              </div>
            ) : (
              <div className="space-y-2">
                {audioTracks.map((tr) => {
                  const lvl = trackLevels[tr.info.index] ?? 0;
                  return (
                    <div
                      key={tr.info.index}
                      className="p-2.5 rounded-[2px] bg-slate-900/90 border border-slate-800 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-200 truncate">
                            {tr.info.title}
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono">
                            {tr.info.codec.toUpperCase()} • {tr.info.channels}ch •{" "}
                            {Math.round(tr.info.sampleRate / 1000)}kHz
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            onClick={() =>
                              onChangeAudioTracks(
                                audioTracks.map((x) =>
                                  x.info.index === tr.info.index
                                    ? { ...x, muted: !x.muted }
                                    : x
                                )
                              )
                            }
                            title="Mute track"
                            aria-label={`Mute ${tr.info.title}`}
                            className={`p-1 rounded-[2px] text-[11px] font-bold ${
                              tr.muted
                                ? "bg-rose-600/30 text-rose-300"
                                : "bg-slate-800 text-slate-300 hover:text-white"
                            }`}
                          >
                            {tr.muted ? (
                              <VolumeX className="w-3.5 h-3.5" />
                            ) : (
                              <Volume2 className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <button
                            onClick={() =>
                              onChangeAudioTracks(
                                audioTracks.map((x) =>
                                  x.info.index === tr.info.index
                                    ? { ...x, solo: !x.solo }
                                    : x
                                )
                              )
                            }
                            title="Solo track"
                            aria-label={`Solo ${tr.info.title}`}
                            className={`px-2 py-0.5 rounded-[2px] text-[11px] font-bold ${
                              tr.solo
                                ? "bg-amber-500/30 text-amber-300 border border-amber-500/40"
                                : "bg-slate-800 text-slate-300 hover:text-white"
                            }`}
                          >
                            S
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <input
                          type="range"
                          min={0}
                          max={2.5}
                          step={0.05}
                          value={tr.gain}
                          onDoubleClick={() =>
                            onChangeAudioTracks(
                              audioTracks.map((x) =>
                                x.info.index === tr.info.index
                                  ? { ...x, gain: 1.0 }
                                  : x
                              )
                            )
                          }
                          onChange={(e) =>
                            onChangeAudioTracks(
                              audioTracks.map((x) =>
                                x.info.index === tr.info.index
                                  ? { ...x, gain: Number(e.target.value) }
                                  : x
                              )
                            )
                          }
                          className="flex-1"
                        />
                        <span className="font-mono text-[11px] w-10 text-right text-slate-300">
                          {Math.round(tr.gain * 100)}%
                        </span>
                      </div>

                      <div className="h-1.5 bg-slate-950 overflow-hidden">
                        <div
                          style={{ width: `${Math.min(100, lvl * 100)}%` }}
                          className="h-full bg-gradient-to-r from-emerald-500 via-amber-400 to-rose-500 transition-[width] duration-75"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      {/* Floating Lifted Layer Card during Drag */}
      {layerDrag?.active && (
        <div
          style={{
            left: layerDrag.pointerX - layerDrag.offsetX,
            top: layerDrag.pointerY - layerDrag.offsetY,
            width: layerDrag.width,
            height: layerDrag.height,
          }}
          className="fixed pointer-events-none z-50 flex items-center gap-1.5 px-2 py-1.5 rounded-[2px] bg-[#151c2c] border border-cyan-400/80 ring-1 ring-cyan-400/40 shadow-2xl text-xs text-white"
        >
          <GripVertical className="w-3 h-3 text-cyan-300 shrink-0" />
          {layerDrag.kind === "text" ? (
            <Type className="w-3.5 h-3.5 text-violet-400 shrink-0" />
          ) : layerDrag.kind === "image" ? (
            <ImageIcon className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          ) : (
            <Crop className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          )}
          <span className="truncate font-medium">{layerDrag.label}</span>
        </div>
      )}
    </aside>
  );
};
