import React from "react";
import {
  ChevronLeft,
  ChevronRight,
  FastForward,
  Pause,
  Play,
  Rewind,
  Scissors,
  SkipBack,
  SkipForward,
  X,
} from "lucide-react";
import { formatTimecode } from "../engine/playbackController";

interface TransportBarProps {
  disabled: boolean;
  isPlaying: boolean;
  playbackRate: number;
  currentEditedTime: number;
  effectiveDuration: number;
  pendingCutStart: number | null;
  onTogglePlay: () => void;
  onStartFromBeginning: () => void;
  onSkipToEnd4s: () => void;
  onStepFrame: (dir: -1 | 1) => void;
  onSkipSeconds: (delta: number) => void;
  onChangeRate: (rate: number) => void;
  onSetClipStart: () => void;
  onSetClipEnd: () => void;
  onMarkCutToggle: () => void;
  onCancelPendingCut: () => void;
}

const RATES = [0.5, 1, 1.5, 2, 4];

export const TransportBar: React.FC<TransportBarProps> = ({
  disabled,
  isPlaying,
  playbackRate,
  currentEditedTime,
  effectiveDuration,
  pendingCutStart,
  onTogglePlay,
  onStartFromBeginning,
  onSkipToEnd4s,
  onStepFrame,
  onSkipSeconds,
  onChangeRate,
  onSetClipStart,
  onSetClipEnd,
  onMarkCutToggle,
  onCancelPendingCut,
}) => {
  const cycleRate = () => {
    const idx = RATES.indexOf(playbackRate);
    const next = RATES[(idx + 1) % RATES.length];
    onChangeRate(next);
  };

  const cellBtn =
    "h-full px-2.5 flex items-center justify-center gap-1.5 text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-35 border-r border-slate-800 transition-colors whitespace-nowrap active:bg-slate-700";

  return (
    <div className="h-10 shrink-0 bg-[#11151f] border-t border-slate-800 flex items-stretch justify-between select-none overflow-hidden">
      {/* Left: Timecode */}
      <div className="px-3 flex items-center gap-1.5 border-r border-slate-800 bg-[#0d1018] min-w-[140px]">
        <span className="font-mono text-xs font-semibold text-white">
          {formatTimecode(currentEditedTime)}
        </span>
        <span className="text-slate-600 text-xs">/</span>
        <span className="font-mono text-xs text-slate-400">
          {formatTimecode(effectiveDuration)}
        </span>
      </div>

      {/* Center: Flat Metro Transport Strip */}
      <div className="flex items-stretch border-l border-slate-800">
        <button
          onClick={onStartFromBeginning}
          disabled={disabled}
          title="Start from beginning of clip (Home)"
          aria-label="Start from beginning of clip"
          className={cellBtn}
        >
          <SkipBack className="w-3.5 h-3.5 text-indigo-400" />
          <span className="hidden sm:inline text-xs font-medium">Start</span>
        </button>

        <button
          onClick={() => onSkipSeconds(-5)}
          disabled={disabled}
          title="Rewind 5 seconds (J)"
          aria-label="Rewind 5 seconds"
          className={cellBtn}
        >
          <Rewind className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => onStepFrame(-1)}
          disabled={disabled}
          title="Step back 1 frame (,)"
          aria-label="Step back 1 frame"
          className={cellBtn}
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={onTogglePlay}
          disabled={disabled}
          title={isPlaying ? "Pause (Space)" : "Play (Space)"}
          aria-label={isPlaying ? "Pause" : "Play"}
          className="h-full px-4 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-900 disabled:text-slate-600 text-white border-r border-slate-800 flex items-center justify-center transition-colors active:bg-indigo-700"
        >
          {isPlaying ? (
            <Pause className="w-4 h-4 fill-white" />
          ) : (
            <Play className="w-4 h-4 fill-white" />
          )}
        </button>

        <button
          onClick={() => onStepFrame(1)}
          disabled={disabled}
          title="Step forward 1 frame (.)"
          aria-label="Step forward 1 frame"
          className={cellBtn}
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => onSkipSeconds(5)}
          disabled={disabled}
          title="Fast forward 5 seconds (L)"
          aria-label="Fast forward 5 seconds"
          className={cellBtn}
        >
          <FastForward className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={cycleRate}
          disabled={disabled}
          title="Cycle playback speed (0.5×, 1×, 1.5×, 2×, 4×)"
          aria-label={`Playback speed ${playbackRate}x`}
          className={`${cellBtn} font-mono text-xs font-semibold w-12`}
        >
          {playbackRate}×
        </button>

        <button
          onClick={onSkipToEnd4s}
          disabled={disabled}
          title="Skip to last 4 seconds of the clip to preview the ending (End)"
          aria-label="Skip to last 4 seconds of clip"
          className={cellBtn}
        >
          <span className="hidden sm:inline text-xs font-medium">End</span>
          <span className="px-1 bg-indigo-500/20 text-[11px] font-mono text-indigo-300 rounded-[2px]">
            -4s
          </span>
          <SkipForward className="w-3.5 h-3.5 text-indigo-400" />
        </button>
      </div>

      {/* Right: Plain-English Clip Trim & 2-Step Interior Cut */}
      <div className="flex items-stretch border-l border-slate-800">
        <button
          onClick={onSetClipStart}
          disabled={disabled}
          title="Trim away everything BEFORE the current frame — sets where your clip starts (I)"
          className="h-full px-2.5 flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 border-r border-slate-800 disabled:opacity-35 whitespace-nowrap"
        >
          <span>Start Here</span>
          <kbd className="text-[11px] text-slate-300 bg-slate-900 px-1 rounded-[2px]">I</kbd>
        </button>

        <button
          onClick={onSetClipEnd}
          disabled={disabled}
          title="Trim away everything AFTER the current frame — sets where your clip ends (O)"
          className="h-full px-2.5 flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 border-r border-slate-800 disabled:opacity-35 whitespace-nowrap"
        >
          <span>End Here</span>
          <kbd className="text-[11px] text-slate-300 bg-slate-900 px-1 rounded-[2px]">O</kbd>
        </button>

        <button
          onClick={onMarkCutToggle}
          disabled={disabled}
          title={
            pendingCutStart === null
              ? "Mark the start of a middle section you want to remove (C)"
              : "Finish cutting out the highlighted section between Cut Start and here (C)"
          }
          className={`h-full px-3 flex items-center gap-1.5 text-xs font-semibold disabled:opacity-35 whitespace-nowrap transition-colors ${
            pendingCutStart === null
              ? "bg-rose-600/20 hover:bg-rose-600/35 text-rose-300"
              : "bg-rose-600 hover:bg-rose-500 text-white animate-pulse"
          }`}
        >
          <Scissors className="w-3.5 h-3.5" />
          <span>{pendingCutStart === null ? "Cut Start" : "Cut End"}</span>
          <kbd className="text-[11px] opacity-85 bg-black/30 px-1 rounded-[2px]">C</kbd>
        </button>

        {pendingCutStart !== null && (
          <button
            onClick={onCancelPendingCut}
            title="Cancel marking cut (Esc)"
            aria-label="Cancel marking cut"
            className="h-full px-2 bg-rose-950 hover:bg-rose-900 text-rose-200 border-l border-rose-500/40 flex items-center"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};
