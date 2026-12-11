import React, { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  CheckCircle2,
  FolderOpen,
  HardDrive,
  Rocket,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import {
  cancelExport,
  previewOutputFilename,
  revealInExplorer,
  startExport,
} from "../api/tauri";
import { formatFileSize } from "../engine/playbackController";
import {
  checkFastCopyEligible,
  estimateExportSizeBytes,
  getExportEffectiveDuration,
} from "../engine/sizeEstimator";
import { renderTextLayerPngBase64 } from "../engine/textRenderer";
import type {
  AudioTrackState,
  BaseTransform,
  CutRange,
  EncoderInfo,
  ExportProgress,
  ExportResult,
  MediaInfo,
  TextOverlay,
  VideoOverlayConfig,
} from "../types/project";

interface ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  media: MediaInfo | null;
  encoder: EncoderInfo | null;
  outWidth: number;
  outHeight: number;
  trimIn: number;
  trimOut: number;
  cuts: CutRange[];
  baseTransform: BaseTransform;
  overlays: VideoOverlayConfig[];
  texts: TextOverlay[];
  audioTracks: AudioTrackState[];
  masterGain: number;
  mixdownAudio: boolean;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  isOpen,
  onClose,
  media,
  encoder,
  outWidth,
  outHeight,
  trimIn,
  trimOut,
  cuts,
  baseTransform,
  overlays,
  texts,
  audioTracks,
  masterGain,
  mixdownAudio,
}) => {
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [predictedPath, setPredictedPath] = useState("");
  const [qualityCrf, setQualityCrf] = useState(18);
  const [allowFastCopy, setAllowFastCopy] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !media) return;
    setResult(null);
    setErrorMsg(null);
    setProgress(null);
    void previewOutputFilename(media.path, outputDir).then(setPredictedPath);
  }, [isOpen, media, outputDir]);

  useEffect(() => {
    const unlistenPromise = listen<ExportProgress>("export-progress", (e) => {
      setProgress(e.payload);
    });
    return () => {
      void unlistenPromise.then((u) => u());
    };
  }, []);

  const fastCopyReady = useMemo(
    () =>
      allowFastCopy &&
      checkFastCopyEligible({
        media,
        outWidth,
        outHeight,
        cuts,
        baseTransform,
        overlays,
        texts,
        audioTracks,
        masterGain,
        mixdownAudio,
      }),
    [
      allowFastCopy,
      audioTracks,
      baseTransform,
      cuts,
      masterGain,
      media,
      mixdownAudio,
      outHeight,
      outWidth,
      overlays,
      texts,
    ]
  );

  const estimatedBytes = useMemo(() => {
    if (!media) return 0;
    const effDur = getExportEffectiveDuration(trimIn, trimOut, cuts);
    const anySolo = audioTracks.some((t) => t.solo && t.enabled && !t.muted);
    const enabledCount = audioTracks.filter(
      (t) => t.enabled && !t.muted && (!anySolo || t.solo)
    ).length;

    return estimateExportSizeBytes({
      media,
      effectiveDuration: effDur,
      outWidth,
      outHeight,
      qualityCrf,
      isFastCopy: fastCopyReady,
      enabledAudioTrackCount: enabledCount,
      mixdownAudio,
    });
  }, [
    audioTracks,
    cuts,
    fastCopyReady,
    media,
    mixdownAudio,
    outHeight,
    outWidth,
    qualityCrf,
    trimIn,
    trimOut,
  ]);

  if (!isOpen || !media) return null;

  const chooseDir = async () => {
    const picked = await openDialog({ directory: true, multiple: false });
    if (picked && !Array.isArray(picked)) {
      setOutputDir(picked);
    }
  };

  const handleStart = async () => {
    setExporting(true);
    setErrorMsg(null);
    setResult(null);
    setProgress({
      percent: 0,
      fps: 0,
      speed: "0x",
      elapsedSec: 0,
      etaSec: 0,
      status: "starting",
    });

    try {
      const textPng = renderTextLayerPngBase64(outWidth, outHeight, texts);
      const anySolo = audioTracks.some((t) => t.solo && t.enabled && !t.muted);

      const res = await startExport({
        sourcePath: media.path,
        outputDir,
        srcWidth: media.width,
        srcHeight: media.height,
        outWidth,
        outHeight,
        fps: media.fps,
        trimIn,
        trimOut,
        cuts,
        baseTransform,
        overlays,
        textLayerPngBase64: textPng,
        audioTracks: audioTracks.map((t) => ({
          index: t.info.index,
          enabled: t.enabled && !t.muted && (!anySolo || t.solo),
          gain: t.gain,
        })),
        masterGain,
        mixdownAudio,
        allowFastCopy,
        qualityCrf,
      });
      setResult(res);
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      setExporting(false);
    }
  };

  const qualityLabel = fastCopyReady
    ? "Lossless Stream Copy"
    : qualityCrf <= 15
    ? "High Quality (CQ 15)"
    : qualityCrf <= 18
    ? "Balanced Fast (CQ 18)"
    : "Compact Size (CQ 23)";

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-[#11151f] border border-slate-700 rounded-[2px] shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0d1018] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Rocket className="w-4 h-4 text-indigo-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-white">
              Export ZIPCLIP
            </h3>
          </div>
          {!exporting && (
            <button
              onClick={onClose}
              className="p-1 hover:bg-slate-800 text-slate-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-4 space-y-3 text-xs">
          {/* Output Path */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-slate-400">
              <span>Output File</span>
              <button
                onClick={chooseDir}
                disabled={exporting}
                className="text-indigo-400 hover:text-indigo-300 font-medium"
              >
                Change Folder
              </button>
            </div>
            <div className="p-2 bg-slate-950 border border-slate-800 rounded-[2px] font-mono text-[11px] text-slate-200 break-all">
              {predictedPath || "..."}
            </div>
          </div>

          {/* Encoder, Quality & Dynamic Estimated Size */}
          <div className="grid grid-cols-3 border border-slate-800 bg-slate-900/70">
            <div className="p-2.5 border-r border-slate-800">
              <div className="text-slate-400 text-[10px] uppercase">Encoder</div>
              <div className="font-semibold text-emerald-300 mt-1 flex items-center gap-1 truncate">
                <Sparkles className="w-3 h-3 shrink-0" />
                <span className="truncate">{encoder?.displayName || "Probing..."}</span>
              </div>
            </div>

            <div className="p-2.5 border-r border-slate-800">
              <div className="text-slate-400 text-[10px] uppercase mb-1">Quality</div>
              <select
                value={qualityCrf}
                disabled={exporting}
                onChange={(e) => setQualityCrf(Number(e.target.value))}
                className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-1.5 py-1 text-[11px] text-white"
              >
                <option value={15}>High (CQ 15)</option>
                <option value={18}>Balanced (CQ 18)</option>
                <option value={23}>Compact (CQ 23)</option>
              </select>
            </div>

            <div className="p-2.5 bg-[#0e1422]">
              <div className="text-slate-400 text-[10px] uppercase flex items-center gap-1">
                <HardDrive className="w-3 h-3 text-indigo-400" />
                <span>Est. Size</span>
              </div>
              <div className="font-mono text-sm font-bold text-indigo-300 mt-0.5">
                ~{formatFileSize(estimatedBytes)}
              </div>
              <div className="text-[10px] text-slate-500 truncate">
                {qualityLabel}
              </div>
            </div>
          </div>

          <label className="flex items-center justify-between p-2.5 bg-slate-900/60 border border-slate-800 rounded-[2px] cursor-pointer">
            <div>
              <div className="font-medium text-slate-200">
                Instant Stream Copy (when trim-only)
              </div>
              <div className="text-[11px] text-slate-500">
                Zero re-encoding if no cuts, scaling, overlays, or audio gain edits were made
              </div>
            </div>
            <input
              type="checkbox"
              checked={allowFastCopy}
              disabled={exporting}
              onChange={(e) => setAllowFastCopy(e.target.checked)}
              className="accent-indigo-500"
            />
          </label>

          {/* Progress */}
          {exporting && progress && (
            <div className="p-3 bg-slate-950 border border-indigo-500/40 rounded-[2px] space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-indigo-300">
                  {progress.percent < 1
                    ? "Initializing GPU encoder..."
                    : `Rendering... ${progress.percent.toFixed(1)}%`}
                </span>
                <span className="font-mono text-slate-400">
                  {Math.round(progress.fps)} fps • {progress.speed} • ETA{" "}
                  {progress.etaSec.toFixed(1)}s
                </span>
              </div>
              <div className="h-2 bg-slate-800 overflow-hidden">
                {progress.percent < 1 ? (
                  <div className="zc-skeleton h-full w-full" />
                ) : (
                  <div
                    style={{ width: `${Math.min(100, progress.percent)}%` }}
                    className="h-full bg-indigo-500 transition-[width] duration-150"
                  />
                )}
              </div>
            </div>
          )}

          {/* Error */}
          {errorMsg && (
            <div className="p-3 bg-rose-500/15 border border-rose-500/40 rounded-[2px] flex items-start gap-2 text-rose-300">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="break-words">{errorMsg}</div>
            </div>
          )}

          {/* Completed */}
          {result && (
            <div className="p-3 bg-emerald-500/10 border border-emerald-500/40 rounded-[2px] space-y-2">
              <div className="flex items-center gap-2 text-emerald-300 font-semibold">
                <CheckCircle2 className="w-4 h-4" />
                Export complete in {result.elapsedSec.toFixed(2)}s (
                {result.usedFastCopy ? "Lossless Stream Copy" : result.encoderUsed})
              </div>
              <div className="text-[11px] text-slate-300 font-mono break-all">
                {result.outputPath} ({formatFileSize(result.fileSize)})
              </div>
              <button
                onClick={() => revealInExplorer(result.outputPath)}
                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white rounded-[2px] flex items-center gap-1.5"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Show in Explorer
              </button>
            </div>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-1">
            {exporting ? (
              <button
                onClick={() => cancelExport()}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white rounded-[2px]"
              >
                Cancel Render
              </button>
            ) : (
              <>
                <button
                  onClick={onClose}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 rounded-[2px]"
                >
                  Close
                </button>
                <button
                  onClick={handleStart}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white rounded-[2px]"
                >
                  {result ? "Export Again" : "Render Now"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
