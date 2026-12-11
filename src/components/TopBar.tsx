import React from "react";
import {
  Cpu,
  Download,
  FileText,
  FolderOpen,
  Gamepad2,
  Lock,
  Maximize2,
  Move,
  Scan,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  RESOLUTION_PRESETS,
  type BaseTransform,
  type EncoderInfo,
  type GameConfig,
  type MediaInfo,
  type SelectedTarget,
} from "../types/project";
import { formatFileSize } from "../engine/playbackController";

interface TopBarProps {
  media: MediaInfo | null;
  encoder: EncoderInfo | null;
  outPresetId: string;
  outWidth: number;
  outHeight: number;
  customWidth: number;
  customHeight: number;
  estimatedBalancedBytes: number;
  onChangeOutPreset: (presetId: string) => void;
  onChangeCustomSize: (w: number, h: number) => void;
  onChangeBaseTransform: (bt: BaseTransform) => void;
  selected: SelectedTarget;
  onSelect: (target: SelectedTarget) => void;
  configs: GameConfig[];
  onOpenPresets: () => void;
  onOpenFile: () => void;
  onOpenExport: () => void;
  onOpenDebugLog: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  media,
  encoder,
  outPresetId,
  outWidth,
  outHeight,
  customWidth,
  customHeight,
  estimatedBalancedBytes,
  onChangeOutPreset,
  onChangeCustomSize,
  onChangeBaseTransform,
  selected,
  onSelect,
  configs,
  onOpenPresets,
  onOpenFile,
  onOpenExport,
  onOpenDebugLog,
}) => {
  const applyBaseMode = (mode: "stretch" | "fit") => {
    if (!media) {
      onChangeBaseTransform({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });
      return;
    }
    const srcAspect = media.width / Math.max(media.height, 1);
    const outAspect = outWidth / Math.max(outHeight, 1);

    if (mode === "stretch") {
      onChangeBaseTransform({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });
    } else {
      if (srcAspect > outAspect) {
        onChangeBaseTransform({
          scaleX: 1,
          scaleY: outAspect / srcAspect,
          offsetX: 0,
          offsetY: 0,
        });
      } else {
        onChangeBaseTransform({
          scaleX: srcAspect / outAspect,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
        });
      }
    }
  };

  const isBaseSelected = selected.kind === "base";

  return (
    <header className="h-11 shrink-0 bg-[#11151f] border-b border-slate-800 flex items-stretch justify-between select-none overflow-hidden">
      {/* Left: Brand, Open Clip, Configs, Truncated Clip Metadata */}
      <div className="flex items-stretch min-w-0 flex-1">
        <div className="px-3 flex items-center gap-2 border-r border-slate-800 shrink-0 bg-[#0d1018]">
          <div className="w-6 h-6 bg-indigo-600 flex items-center justify-center rounded-[2px]">
            <Zap className="w-3.5 h-3.5 text-white fill-white" />
          </div>
          <span className="font-bold tracking-tight text-sm text-white whitespace-nowrap">
            ZippyClip
          </span>
        </div>

        <button
          onClick={onOpenFile}
          title="Open video file (Ctrl+O)"
          className="px-3 flex items-center gap-1.5 bg-[#151a27] hover:bg-slate-800 text-xs font-medium text-slate-200 border-r border-slate-800 transition-colors whitespace-nowrap shrink-0 active:bg-slate-700"
        >
          <FolderOpen className="w-3.5 h-3.5 text-indigo-400" />
          <span>Open</span>
        </button>

        <button
          onClick={onOpenPresets}
          title="Open Game Overlay Config Library & Share Codes"
          className="px-3 flex items-center gap-1.5 hover:bg-slate-800 text-xs font-medium text-slate-200 border-r border-slate-800 transition-colors whitespace-nowrap shrink-0 active:bg-slate-700"
        >
          <Gamepad2 className="w-3.5 h-3.5 text-violet-400" />
          <span className="hidden sm:inline">
            Configs{configs.length > 0 ? ` (${configs.length})` : ""}
          </span>
        </button>

        {media && (
          <div className="hidden md:flex items-center gap-2 px-3 border-r border-slate-800 text-xs text-slate-300 min-w-0 flex-1 max-w-[340px]">
            <span
              className="text-slate-100 font-medium truncate min-w-0"
              title={media.path}
            >
              {media.fileName}
            </span>
            <span className="font-mono text-[11px] text-slate-300 whitespace-nowrap shrink-0">
              {media.width}×{media.height}
            </span>
            <span className="font-mono text-[11px] text-slate-400 whitespace-nowrap shrink-0 hidden xl:inline">
              {Math.round(media.fps)}fps • {formatFileSize(media.fileSize)}
            </span>
          </div>
        )}
      </div>

      {/* Center: Flat Metro Output Resolution & Base Canvas Controls */}
      <div className="flex items-stretch shrink-0">
        <div className="flex items-center gap-1.5 px-2.5 border-l border-r border-slate-800 bg-[#0f131d]">
          <span className="text-xs text-slate-300 whitespace-nowrap">Out:</span>
          <select
            value={outPresetId}
            onChange={(e) => onChangeOutPreset(e.target.value)}
            disabled={!media}
            title="Select target output resolution (desktop, social media, or custom)"
            className="bg-transparent text-xs font-medium text-slate-100 focus:outline-none cursor-pointer disabled:opacity-40 max-w-[185px]"
          >
            {RESOLUTION_PRESETS.map((p) => (
              <option key={p.id} value={p.id} className="bg-[#11151f] text-slate-100">
                {p.label}
              </option>
            ))}
          </select>

          {outPresetId === "custom" && media && (
            <div className="flex items-center gap-1 pl-1.5 border-l border-slate-700">
              <input
                type="number"
                min={128}
                max={7680}
                step={2}
                value={customWidth}
                onChange={(e) =>
                  onChangeCustomSize(Number(e.target.value) || 128, customHeight)
                }
                title="Custom output width (px)"
                className="w-14 bg-slate-950 border border-slate-700 rounded-[2px] px-1 py-0.5 text-[11px] font-mono text-white focus:outline-none focus:border-indigo-500"
              />
              <span className="text-xs text-slate-400">×</span>
              <input
                type="number"
                min={128}
                max={7680}
                step={2}
                value={customHeight}
                onChange={(e) =>
                  onChangeCustomSize(customWidth, Number(e.target.value) || 128)
                }
                title="Custom output height (px)"
                className="w-14 bg-slate-950 border border-slate-700 rounded-[2px] px-1 py-0.5 text-[11px] font-mono text-white focus:outline-none focus:border-indigo-500"
              />
            </div>
          )}
        </div>

        <div className="hidden lg:flex items-stretch border-r border-slate-800">
          <button
            onClick={() => applyBaseMode("stretch")}
            disabled={!media}
            title="Stretch video to exactly fill the output frame"
            className="px-2.5 flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:text-white hover:bg-slate-800 disabled:opacity-35 border-r border-slate-800 whitespace-nowrap"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span>Stretch</span>
          </button>
          <button
            onClick={() => applyBaseMode("fit")}
            disabled={!media}
            title="Fit inside canvas preserving aspect ratio"
            className="px-2.5 flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:text-white hover:bg-slate-800 disabled:opacity-35 border-r border-slate-800 whitespace-nowrap"
          >
            <Scan className="w-3.5 h-3.5" />
            <span>Fit</span>
          </button>
          <button
            onClick={() => onSelect(isBaseSelected ? { kind: "none" } : { kind: "base" })}
            disabled={!media}
            title={
              isBaseSelected
                ? "Confirm changes and lock base canvas"
                : "Unlock base video to stretch, zoom, or crop outer edges"
            }
            className={`px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-35 ${
              isBaseSelected
                ? "bg-amber-500/20 text-amber-300"
                : "text-slate-200 hover:text-white hover:bg-slate-800"
            }`}
          >
            {isBaseSelected ? <Lock className="w-3.5 h-3.5" /> : <Move className="w-3.5 h-3.5" />}
            <span>{isBaseSelected ? "Lock Base" : "Edit Base"}</span>
          </button>
        </div>
      </div>

      {/* Right: Log, GPU Badge, Export with Balanced Size Estimate */}
      <div className="flex items-stretch shrink-0">
        <button
          onClick={onOpenDebugLog}
          title="Open performance & debug log (zippyclip-debug.log)"
          aria-label="Open performance debug log"
          className="px-2.5 flex items-center gap-1.5 hover:bg-slate-800 text-xs font-medium text-slate-300 hover:text-white border-r border-slate-800 transition-colors whitespace-nowrap shrink-0"
        >
          <FileText className="w-3.5 h-3.5" />
          <span className="hidden lg:inline">Log</span>
        </button>

        {encoder && (
          <div
            title={`Hardware encoder: ${encoder.displayName}`}
            className={`hidden md:flex items-center gap-1 px-2.5 border-r border-slate-800 text-xs font-semibold whitespace-nowrap ${
              encoder.isHardware ? "text-emerald-400" : "text-amber-400"
            }`}
          >
            {encoder.isHardware ? (
              <Sparkles className="w-3.5 h-3.5" />
            ) : (
              <Cpu className="w-3.5 h-3.5" />
            )}
            <span>
              {encoder.encoder === "h264_nvenc"
                ? "NVENC"
                : encoder.encoder === "h264_amf"
                ? "AMF"
                : encoder.encoder === "h264_qsv"
                ? "QSV"
                : "CPU"}
            </span>
          </div>
        )}

        <button
          onClick={onOpenExport}
          disabled={!media}
          title={
            media
              ? `Render & export ZIPCLIP (Balanced CQ 18 estimate: ~${formatFileSize(
                  estimatedBalancedBytes
                )})`
              : "Load a clip to export"
          }
          className="px-3.5 flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-900 disabled:text-slate-600 text-xs font-semibold text-white transition-colors whitespace-nowrap active:bg-indigo-700"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
          {media && estimatedBalancedBytes > 0 && (
            <span className="px-1.5 py-0.5 bg-black/25 rounded-[2px] text-[11px] font-mono font-normal text-indigo-100">
              ~{formatFileSize(estimatedBalancedBytes)}
            </span>
          )}
        </button>
      </div>
    </header>
  );
};
