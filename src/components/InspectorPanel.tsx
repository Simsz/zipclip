import React, { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Crop,
  Eye,
  EyeOff,
  Gamepad2,
  Layers,
  Lock,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Trash2,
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
  currentTime: number;
  baseTransform: BaseTransform;
  onChangeBaseTransform: (bt: BaseTransform) => void;
  overlays: VideoOverlayConfig[];
  onChangeOverlays: (next: VideoOverlayConfig[]) => void;
  texts: TextOverlay[];
  onChangeTexts: (next: TextOverlay[]) => void;
  selected: SelectedTarget;
  onSelect: (target: SelectedTarget) => void;
  onStartPickCrop: (editingOverlayId: string | null) => void;
  onAddText: () => void;
  onOpenPresets: () => void;
  cuts: CutRange[];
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

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  activeTab,
  onChangeTab,
  hasMedia,
  outWidth,
  outHeight,
  srcWidth,
  srcHeight,
  currentTime,
  baseTransform,
  onChangeBaseTransform,
  overlays,
  onChangeOverlays,
  texts,
  onChangeTexts,
  selected,
  onSelect,
  onStartPickCrop,
  onAddText,
  onOpenPresets,
  cuts,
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

  const selectedOverlay =
    selected.kind === "overlay"
      ? overlays.find((o) => o.id === selected.id) || null
      : null;
  const selectedText =
    selected.kind === "text"
      ? texts.find((t) => t.id === selected.id) || null
      : null;

  const moveOverlay = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= overlays.length) return;
    const copy = [...overlays];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    onChangeOverlays(copy);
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
        {/* OVERLAYS & TEXT TAB */}
        {activeTab === "layers" && (
          <>
            <div className="grid grid-cols-2 border-b border-slate-800">
              <button
                onClick={() => onStartPickCrop(null)}
                disabled={!hasMedia}
                className="flex items-center justify-center gap-1.5 py-2.5 px-2.5 bg-cyan-600/15 hover:bg-cyan-600/25 border-r border-slate-800 text-xs font-semibold text-cyan-300 disabled:opacity-35 transition-colors"
              >
                <Crop className="w-3.5 h-3.5" />
                + HUD Zoom
              </button>
              <button
                onClick={onAddText}
                disabled={!hasMedia}
                className="flex items-center justify-center gap-1.5 py-2.5 px-2.5 bg-violet-600/15 hover:bg-violet-600/25 text-xs font-semibold text-violet-300 disabled:opacity-35 transition-colors"
              >
                <Type className="w-3.5 h-3.5" />
                + Add Text
              </button>
            </div>

            {/* Visual Inventory */}
            <div className="p-2.5 space-y-2">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-slate-400">
                <span>Layer Inventory</span>
                <span className="text-slate-600">Top → Bottom</span>
              </div>

              {overlays.length === 0 && texts.length === 0 && (
                <div className="p-2.5 bg-slate-900/50 border border-slate-800 text-[11px] text-slate-500 text-center">
                  No overlays or text yet. Add a zoomed HUD element or text above.
                </div>
              )}

              <div className="space-y-1">
                {/* Text items (rendered on top) */}
                {texts.map((t) => {
                  const isSel = selected.kind === "text" && selected.id === t.id;
                  return (
                    <div
                      key={t.id}
                      onClick={() => onSelect({ kind: "text", id: t.id })}
                      className={`flex items-center gap-1.5 px-2 py-1.5 rounded-[2px] border text-xs cursor-pointer ${
                        isSel
                          ? "bg-violet-500/15 border-violet-500/60 text-white"
                          : "bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                      }`}
                    >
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
                            className="flex-1 bg-slate-950 px-1 py-0.5 rounded text-xs text-white outline-none border border-violet-500"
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
                          className="p-1 text-slate-400 hover:text-white"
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
                          className="p-1 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* HUD Overlays */}
                  {overlays.map((ov, idx) => {
                    const isSel = selected.kind === "overlay" && selected.id === ov.id;
                    return (
                      <div
                        key={ov.id}
                        onClick={() => onSelect({ kind: "overlay", id: ov.id })}
                        className={`flex items-center gap-1 px-2 py-1.5 rounded-md border text-xs cursor-pointer ${
                          isSel
                            ? "bg-cyan-500/15 border-cyan-500/50 text-white"
                            : "bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700"
                        }`}
                      >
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
                            className="flex-1 bg-slate-950 px-1 py-0.5 rounded text-xs text-white outline-none border border-cyan-500 min-w-0"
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
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingId(ov.id);
                            setRenameValue(ov.name);
                          }}
                          title="Rename"
                          className="p-0.5 text-slate-500 hover:text-white"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            moveOverlay(idx, 1);
                          }}
                          title="Bring forward"
                          className="p-0.5 text-slate-500 hover:text-white"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            moveOverlay(idx, -1);
                          }}
                          title="Send backward"
                          className="p-0.5 text-slate-500 hover:text-white"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            cloneOverlay(ov);
                          }}
                          title="Clone overlay"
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
                          className="p-0.5 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}

                {/* Pinned Base Video Canvas Row (Explicit Edit / Lock) */}
                <div
                  onClick={() =>
                    hasMedia &&
                    onSelect(selected.kind === "base" ? { kind: "none" } : { kind: "base" })
                  }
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
                    className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-[2px] whitespace-nowrap ${
                      selected.kind === "base"
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-800 text-slate-400"
                    }`}
                  >
                    {selected.kind === "base" ? "Confirm & Lock" : "Locked • Edit"}
                  </span>
                </div>
              </div>
            </div>

            {/* Selected HUD Overlay Properties */}
            {selectedOverlay && (
              <div className="p-2.5 bg-cyan-500/5 border-t border-cyan-500/30 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-cyan-300 truncate">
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

                <div className="space-y-2 text-xs">
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Rotation</span>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        min={-180}
                        max={180}
                        value={selectedOverlay.dest.rotationDeg}
                        onChange={(e) =>
                          onChangeOverlays(
                            overlays.map((o) =>
                              o.id === selectedOverlay.id
                                ? {
                                    ...o,
                                    dest: {
                                      ...o.dest,
                                      rotationDeg: Number(e.target.value),
                                    },
                                  }
                                : o
                            )
                          )
                        }
                        className="w-28"
                      />
                      <span className="font-mono w-10 text-right">
                        {Math.round(selectedOverlay.dest.rotationDeg)}°
                      </span>
                    </div>
                  </label>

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
                          className="accent-cyan-500 rounded"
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
                          className="w-6 h-6 rounded bg-transparent border-0 cursor-pointer"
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
                </div>
              </div>
            )}

            {/* Selected Text Overlay Properties */}
            {selectedText && (
              <div className="p-3 rounded-lg bg-slate-900/90 border border-violet-500/30 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-violet-300">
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
                    className="flex items-center gap-1 px-2 py-1 rounded bg-violet-600/30 hover:bg-violet-600/50 text-[11px] font-semibold text-violet-200 border border-violet-500/40"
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
                  className="w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500"
                />

                <div className="grid grid-cols-2 gap-2 text-xs">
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
                    className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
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
                      className={`flex-1 py-1 rounded border font-bold ${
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
                      className={`flex-1 py-1 rounded border italic ${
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
                      className={`flex-1 py-1 rounded border text-[11px] ${
                        selectedText.bgEnabled
                          ? "bg-violet-600/30 border-violet-500 text-white"
                          : "bg-slate-950 border-slate-700 text-slate-400"
                      }`}
                    >
                      BG
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs">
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
              </div>
            )}

            {/* Selected Base Video Stretch/Zoom */}
            {selected.kind === "base" && (
              <div className="p-2.5 bg-amber-500/5 border-t border-amber-500/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-amber-300">
                    Base Canvas Stretch & Zoom
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() =>
                        onChangeBaseTransform({
                          scaleX: 1,
                          scaleY: 1,
                          offsetX: 0,
                          offsetY: 0,
                        })
                      }
                      className="px-2 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
                    >
                      Reset
                    </button>
                    <button
                      onClick={() => onSelect({ kind: "none" })}
                      className="px-2 py-0.5 rounded-[2px] bg-emerald-600 hover:bg-emerald-500 text-[11px] font-semibold text-white flex items-center gap-1"
                    >
                      <Lock className="w-3 h-3" />
                      Lock
                    </button>
                  </div>
                </div>
                <label className="flex items-center justify-between">
                  <span className="text-slate-400">Width Stretch</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.5}
                      max={2.5}
                      step={0.01}
                      value={baseTransform.scaleX}
                      onChange={(e) =>
                        onChangeBaseTransform({
                          ...baseTransform,
                          scaleX: Number(e.target.value),
                        })
                      }
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(baseTransform.scaleX * 100)}%
                    </span>
                  </div>
                </label>
                <label className="flex items-center justify-between">
                  <span className="text-slate-400">Height Stretch</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0.5}
                      max={2.5}
                      step={0.01}
                      value={baseTransform.scaleY}
                      onChange={(e) =>
                        onChangeBaseTransform({
                          ...baseTransform,
                          scaleY: Number(e.target.value),
                        })
                      }
                      className="w-28"
                    />
                    <span className="font-mono w-10 text-right">
                      {Math.round(baseTransform.scaleY * 100)}%
                    </span>
                  </div>
                </label>
                <p className="text-[11px] text-slate-500">
                  Enlarging past 100% crops outer edges cleanly to the selected output resolution.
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

        {/* CUTS & TRANSITIONS TAB */}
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
                  className="px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-300"
                >
                  Cancel
                </button>
              )}
            </div>

            {cuts.length === 0 ? (
              <div className="p-4 rounded-lg bg-slate-900/60 border border-slate-800 text-xs text-slate-500 text-center">
                No middle cuts yet. Scrub to where a boring part starts, click{" "}
                <strong className="text-slate-300">Cut Start (C)</strong>, scrub to where it ends, then click{" "}
                <strong className="text-slate-300">Cut End (C)</strong>!
              </div>
            ) : (
              <div className="space-y-2.5">
                {cuts.map((cut, idx) => (
                  <div
                    key={cut.id}
                    className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-200">
                        Cut #{idx + 1}:{" "}
                        <span className="font-mono text-rose-300">
                          {formatTimecode(cut.start)} → {formatTimecode(cut.end)}
                        </span>
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => onPreviewCut(cut)}
                          title="Jump 1.5s before cut and preview transition live"
                          className="p-1 rounded bg-indigo-600/25 hover:bg-indigo-600/40 text-indigo-300"
                        >
                          <Play className="w-3 h-3 fill-current" />
                        </button>
                        <button
                          onClick={() =>
                            onChangeCuts(cuts.filter((c) => c.id !== cut.id))
                          }
                          title="Delete cut"
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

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
                        className="flex-1 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-medium text-slate-300"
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
                        className="flex-1 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-medium text-slate-300"
                      >
                        End = Here
                      </button>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] text-slate-400 block">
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
                        className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-100"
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
                ))}
              </div>
            )}
          </div>
        )}

        {/* AUDIO MIXER TAB */}
        {activeTab === "audio" && (
          <div className="p-2.5 space-y-2.5">
            {/* Master Volume */}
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
                    className="rounded accent-indigo-500"
                  />
                </label>
              )}
            </div>

            {audioTracks.length === 0 ? (
              <div className="p-4 rounded-lg bg-slate-900/60 border border-slate-800 text-xs text-slate-500 text-center">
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
                      className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-200 truncate">
                            {tr.info.title}
                          </div>
                          <div className="text-[10px] text-slate-500 font-mono">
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
                            className={`p-1 rounded text-[11px] font-bold ${
                              tr.muted
                                ? "bg-rose-600/30 text-rose-300"
                                : "bg-slate-800 text-slate-400 hover:text-white"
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
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              tr.solo
                                ? "bg-amber-500/30 text-amber-300 border border-amber-500/40"
                                : "bg-slate-800 text-slate-400 hover:text-white"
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

                      {/* Live VU Meter */}
                      <div className="h-1.5 rounded-full bg-slate-950 overflow-hidden">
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
    </aside>
  );
};
