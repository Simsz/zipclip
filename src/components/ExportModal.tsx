import React, { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Check,
  CheckCircle2,
  Copy,
  FolderOpen,
  HardDrive,
  Info,
  Rocket,
  Sparkles,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import {
  cancelExport,
  copyFileToClipboard,
  previewOutputFilename,
  revealInExplorer,
  startExport,
} from "../api/tauri";
import { formatFileSize } from "../engine/playbackController";
import {
  checkFastCopyEligible,
  checkSmartHybridEligible,
  estimateExportSizeBytes,
  getExportEffectiveDuration,
} from "../engine/sizeEstimator";
import { buildExportOverlayLayers } from "../engine/textRenderer";
import type {
  AudioTrackState,
  BaseTransform,
  CutRange,
  EncoderInfo,
  ExportProgress,
  ExportResult,
  ImageOverlay,
  MediaInfo,
  TextOverlay,
  VideoOverlayConfig,
} from "../types/project";

interface ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onExportSuccess: () => void;
  defaultExportDir: string | null;
  onChangeDefaultExportDir: (dir: string) => void;
  media: MediaInfo | null;
  encoder: EncoderInfo | null;
  outWidth: number;
  outHeight: number;
  trimIn: number;
  trimOut: number;
  cuts: CutRange[];
  baseTransform: BaseTransform;
  overlays: VideoOverlayConfig[];
  images: ImageOverlay[];
  texts: TextOverlay[];
  audioTracks: AudioTrackState[];
  masterGain: number;
  mixdownAudio: boolean;
}

function formatSpeedLabel(raw: string): string {
  const cleaned = raw.trim().replace(/x$/i, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 100) return `${Math.round(n)}x`;
  if (n >= 10) return `${n.toFixed(1)}x`;
  return `${n.toFixed(2)}x`;
}

function formatEta(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0.5) return "";
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const remSec = Math.round(sec % 60);
    return remSec === 60 ? `${mins + 1}m 0s` : `${mins}m ${remSec}s`;
  }
  return `${sec.toFixed(1)}s`;
}

function getProgressPhaseLabel(status: string, percent: number): string {
  switch (status) {
    case "starting":
      return "Initializing export...";
    case "analyzing":
      return "Scanning keyframes...";
    case "bridging":
      return `GPU Encoding cut bridge... ${percent.toFixed(1)}%`;
    case "copying":
      return `Stream copying video... ${percent.toFixed(1)}%`;
    case "audio":
      return `Processing audio... ${percent.toFixed(1)}%`;
    case "finalizing":
      return `Muxing final MP4... ${percent.toFixed(1)}%`;
    case "verifying":
      return `Verifying seamless playback... ${percent.toFixed(1)}%`;
    default:
      return percent < 1
        ? "Initializing GPU encoder..."
        : `Rendering... ${percent.toFixed(1)}%`;
  }
}

function getProgressMetricsText(progress: ExportProgress): string {
  const parts: string[] = [];
  const speed = formatSpeedLabel(progress.speed);
  const eta = formatEta(progress.etaSec);

  switch (progress.status) {
    case "starting":
    case "analyzing":
      parts.push("Preparing");
      break;
    case "copying":
      parts.push("Lossless copy");
      if (speed) parts.push(speed);
      break;
    case "audio":
      parts.push("Audio pass");
      if (speed) parts.push(speed);
      break;
    case "finalizing":
      parts.push(speed || "Writing MP4");
      break;
    case "verifying":
      parts.push("Checking splices");
      break;
    default:
      if (progress.fps >= 1) {
        parts.push(`${Math.round(progress.fps)} fps`);
      }
      if (speed) {
        parts.push(speed);
      }
      break;
  }

  if (
    eta &&
    progress.status !== "starting" &&
    progress.status !== "analyzing" &&
    progress.status !== "verifying" &&
    progress.percent >= 2 &&
    progress.percent < 99
  ) {
    parts.push(`ETA ${eta}`);
  }

  return parts.join(" • ");
}

export const ExportModal: React.FC<ExportModalProps> = ({
  isOpen,
  onClose,
  onExportSuccess,
  defaultExportDir,
  onChangeDefaultExportDir,
  media,
  encoder,
  outWidth,
  outHeight,
  trimIn,
  trimOut,
  cuts,
  baseTransform,
  overlays,
  images,
  texts,
  audioTracks,
  masterGain,
  mixdownAudio,
}) => {
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [customFileName, setCustomFileName] = useState("");
  const [predictedPath, setPredictedPath] = useState("");
  const [qualityCrf, setQualityCrf] = useState(18);
  const [showCopyInfo, setShowCopyInfo] = useState(false);
  const [copiedFile, setCopiedFile] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const defaultExportDirRef = useRef(defaultExportDir);
  defaultExportDirRef.current = defaultExportDir;

  useEffect(() => {
    if (!isOpen || !media) return;
    setResult(null);
    setErrorMsg(null);
    setProgress(null);
    setCopiedFile(false);
    setOutputDir(defaultExportDirRef.current);
  }, [isOpen, media?.mediaId]);

  useEffect(() => {
    if (!isOpen || !media) return;
    void previewOutputFilename(
      media.path,
      outputDir,
      customFileName.trim() ? customFileName.trim() : null
    ).then(setPredictedPath);
  }, [isOpen, media, outputDir, customFileName]);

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
      checkFastCopyEligible({
        media,
        outWidth,
        outHeight,
        cuts,
        baseTransform,
        overlays,
        images,
        texts,
        audioTracks,
        masterGain,
        mixdownAudio,
      }),
    [
      audioTracks,
      baseTransform,
      cuts,
      images,
      masterGain,
      media,
      mixdownAudio,
      outHeight,
      outWidth,
      overlays,
      texts,
    ]
  );

  const smartHybridReady = useMemo(
    () =>
      !fastCopyReady &&
      checkSmartHybridEligible({
        media,
        outWidth,
        outHeight,
        cuts,
        baseTransform,
        overlays,
        images,
        texts,
      }),
    [baseTransform, cuts, fastCopyReady, images, media, outHeight, outWidth, overlays, texts]
  );

  const reencodeReasons = useMemo(() => {
    if (!media) return [];
    const reasons: string[] = [];
    if (cuts.length > 0) reasons.push("middle cuts");
    if (outWidth !== media.width || outHeight !== media.height) reasons.push("resolution");
    if (
      Math.abs(baseTransform.scaleX - 1) > 0.002 ||
      Math.abs(baseTransform.scaleY - 1) > 0.002 ||
      Math.abs(baseTransform.offsetX) > 0.002 ||
      Math.abs(baseTransform.offsetY) > 0.002
    ) {
      reasons.push("canvas scale/pan");
    }
    if (overlays.some((o) => o.enabled)) reasons.push("HUD overlays");
    if (images.some((i) => i.enabled)) reasons.push("watermarks");
    if (texts.some((t) => t.enabled && t.text.trim().length > 0)) reasons.push("text");
    if (
      Math.abs(masterGain - 1) > 0.01 ||
      (mixdownAudio && audioTracks.length > 1) ||
      audioTracks.some((t) => !t.enabled || t.muted || Math.abs(t.gain - 1) > 0.01)
    ) {
      reasons.push("audio mix");
    }
    return reasons;
  }, [
    audioTracks,
    baseTransform,
    cuts.length,
    images,
    masterGain,
    media,
    mixdownAudio,
    outHeight,
    outWidth,
    overlays,
    texts,
  ]);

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
    const picked = await openDialog({
      directory: true,
      multiple: false,
      defaultPath: outputDir ?? defaultExportDir ?? undefined,
    });
    if (picked && !Array.isArray(picked)) {
      setOutputDir(picked);
      onChangeDefaultExportDir(picked);
    }
  };

  const handleStart = async () => {
    setExporting(true);
    setErrorMsg(null);
    setResult(null);
    setCopiedFile(false);
    setProgress({
      percent: 0,
      fps: 0,
      speed: "",
      elapsedSec: 0,
      etaSec: 0,
      status: "starting",
    });

    try {
      const { staticLayerPngBase64, timedOverlays } = await buildExportOverlayLayers(
        outWidth,
        outHeight,
        texts,
        images
      );
      const anySolo = audioTracks.some((t) => t.solo && t.enabled && !t.muted);

      const res = await startExport({
        sourcePath: media.path,
        outputDir,
        customFileName: customFileName.trim() ? customFileName.trim() : null,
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
        textLayerPngBase64: staticLayerPngBase64,
        timedOverlays,
        audioTracks: audioTracks.map((t) => ({
          index: t.info.index,
          enabled: t.enabled && !t.muted && (!anySolo || t.solo),
          gain: t.gain,
        })),
        masterGain,
        mixdownAudio,
        allowFastCopy: true,
        qualityCrf,
      });
      setResult(res);
      const normalizedOut = res.outputPath.replace(/[\\/]+$/, "");
      const lastSep = Math.max(normalizedOut.lastIndexOf("\\"), normalizedOut.lastIndexOf("/"));
      if (lastSep > 0) {
        const savedDir = normalizedOut.slice(0, lastSep);
        setOutputDir(savedDir);
        onChangeDefaultExportDir(savedDir);
      }
      onExportSuccess();
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleCopyFile = async () => {
    if (!result) return;
    try {
      await copyFileToClipboard(result.outputPath);
      setCopiedFile(true);
      setTimeout(() => setCopiedFile(false), 2500);
    } catch (e) {
      setErrorMsg(String(e));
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
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export Clip"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-lg bg-[#11151f] border border-slate-700 rounded-[2px] shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0d1018] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Rocket className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-bold uppercase tracking-wider text-white">
              Export Clip
            </h3>
          </div>
          {!exporting && (
            <button
              onClick={onClose}
              aria-label="Close export modal"
              className="p-1 hover:bg-slate-800 text-slate-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-4 space-y-3 text-xs">
          {/* Custom Clip Name + Output Folder */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-slate-400">
              <span>Clip Name (optional)</span>
              <button
                onClick={chooseDir}
                disabled={exporting}
                className="text-indigo-400 hover:text-indigo-300 font-medium"
              >
                Change Folder
              </button>
            </div>
            <input
              type="text"
              value={customFileName}
              disabled={exporting}
              onChange={(e) => setCustomFileName(e.target.value)}
              placeholder="Leave blank for default ZIPCLIP_(date)_(name)"
              className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
            />
            <div className="p-2 bg-slate-950 border border-slate-800 rounded-[2px] font-mono text-[11px] text-slate-300 break-all">
              {predictedPath || "..."}
            </div>
          </div>

          {/* Encoder, Quality & Dynamic Estimated Size */}
          <div className="grid grid-cols-3 border border-slate-800 bg-slate-900/70">
            <div className="p-2.5 border-r border-slate-800">
              <div className="text-slate-400 text-[11px] font-semibold uppercase">Encoder</div>
              <div className="font-semibold text-emerald-300 mt-1 flex items-center gap-1 truncate">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{encoder?.displayName || "Probing..."}</span>
              </div>
            </div>

            <div className="p-2.5 border-r border-slate-800">
              <div className="text-slate-400 text-[11px] font-semibold uppercase mb-1">Quality</div>
              <select
                value={qualityCrf}
                disabled={exporting || fastCopyReady}
                onChange={(e) => setQualityCrf(Number(e.target.value))}
                aria-label="Export quality preset"
                className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-2 py-1 text-xs text-white disabled:opacity-45"
              >
                <option value={15}>High (CQ 15)</option>
                <option value={18}>Balanced (CQ 18)</option>
                <option value={23}>Compact (CQ 23)</option>
              </select>
            </div>

            <div className="p-2.5 bg-[#0e1422]">
              <div className="text-slate-400 text-[11px] font-semibold uppercase flex items-center gap-1">
                <HardDrive className="w-3.5 h-3.5 text-indigo-400" />
                <span>Est. Size</span>
              </div>
              <div className="font-mono text-sm font-bold text-indigo-300 mt-0.5">
                ~{formatFileSize(estimatedBytes)}
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                {qualityLabel}
              </div>
            </div>
          </div>

          {/* Automatic Pipeline Mode Indicator + Learn More */}
          <div className="p-2.5 bg-slate-900/60 border border-slate-800 rounded-[2px] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Zap
                  className={`w-3.5 h-3.5 shrink-0 ${
                    fastCopyReady
                      ? "text-emerald-400 fill-emerald-400"
                      : smartHybridReady
                      ? "text-cyan-400 fill-cyan-400"
                      : "text-indigo-400"
                  }`}
                />
                <div className="min-w-0">
                  <div
                    className={`font-semibold text-xs ${
                      fastCopyReady
                        ? "text-emerald-300"
                        : smartHybridReady
                        ? "text-cyan-300"
                        : "text-slate-200"
                    }`}
                  >
                    {fastCopyReady
                      ? "Instant Stream Copy Active (Zero Re-Encoding)"
                      : smartHybridReady
                      ? "Smart Hybrid Render Active (Stream Copy + Cut Bridges)"
                      : "Accelerated GPU Re-Encode (HW Decode + GPU)"}
                  </div>
                  {!fastCopyReady && !smartHybridReady && reencodeReasons.length > 0 && (
                    <div className="text-[11px] text-slate-400 truncate">
                      Active edits: {reencodeReasons.join(", ")}
                    </div>
                  )}
                  {smartHybridReady && (
                    <div className="text-[11px] text-slate-400 truncate">
                      Untouched spans stream-copy; only short cut transitions re-encode
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCopyInfo((v) => !v)}
                title="Learn when Instant Stream Copy or Smart Hybrid Render applies"
                aria-label="Learn when Instant Stream Copy or Smart Hybrid Render applies"
                className="p-1 rounded-[2px] hover:bg-slate-800 text-slate-400 hover:text-indigo-300 shrink-0"
              >
                <Info className="w-4 h-4" />
              </button>
            </div>
            {showCopyInfo && (
              <div className="p-2 bg-slate-950 border border-slate-800 text-xs text-slate-300 leading-relaxed space-y-1.5">
                <div>
                  <strong className="text-emerald-300">Instant Stream Copy</strong> finishes in ~1–2s with 0% quality loss when you only trim start/end without cuts, overlays, scaling, or audio edits.
                </div>
                <div>
                  <strong className="text-cyan-300">Smart Hybrid Render</strong> automatically stream-copies long untouched segments between keyframes and only GPU re-encodes the short windows around your middle cuts/transitions (10×–30× faster than full re-encoding).
                </div>
              </div>
            )}
          </div>

          {/* Progress */}
          {exporting && progress && (
            <div className="p-3 bg-slate-950 border border-indigo-500/40 rounded-[2px] space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-indigo-300 truncate">
                  {getProgressPhaseLabel(progress.status, progress.percent)}
                </span>
                <span className="font-mono text-slate-400 tabular-nums shrink-0">
                  {getProgressMetricsText(progress)}
                </span>
              </div>
              <div className="h-2 bg-slate-800 overflow-hidden">
                {progress.status === "starting" ||
                progress.status === "analyzing" ||
                progress.percent < 1 ? (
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
              <div className="text-xs text-slate-300 font-mono break-all">
                {result.outputPath} ({formatFileSize(result.fileSize)})
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void revealInExplorer(result.outputPath)}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white rounded-[2px] flex items-center gap-1.5"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  Show in Folder
                </button>
                <button
                  onClick={() => void handleCopyFile()}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-100 rounded-[2px] flex items-center gap-1.5"
                >
                  {copiedFile ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      Copied File!
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-indigo-400" />
                      Copy File
                    </>
                  )}
                </button>
              </div>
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
