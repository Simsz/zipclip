import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  getEncoderInfo,
  listGameConfigs,
  openMedia,
  prepareAudio,
  remuxMediaForPreview,
  requestThumbnails,
  requestThumbnailTimes,
} from "./api/tauri";
import { AudioMixerEngine } from "./engine/audioEngine";
import {
  getEffectiveDuration,
  getKeptSegments,
  getSkipToEndTime,
  sourceToEditedTime,
} from "./engine/playbackController";
import {
  checkFastCopyEligible,
  estimateExportSizeBytes,
  getExportEffectiveDuration,
} from "./engine/sizeEstimator";
import { WebGLCompositor } from "./engine/webglCompositor";
import { ExportModal } from "./components/ExportModal";
import { InspectorPanel, type InspectorTab } from "./components/InspectorPanel";
import { PresetsModal } from "./components/PresetsModal";
import { PreviewCanvas } from "./components/PreviewCanvas";
import { Timeline } from "./components/Timeline";
import { TopBar } from "./components/TopBar";
import { TransportBar } from "./components/TransportBar";
import {
  RESOLUTION_PRESETS,
  type AudioTrackState,
  type BaseTransform,
  type CutRange,
  type EncoderInfo,
  type GameConfig,
  type MediaInfo,
  type NormRect,
  type SelectedTarget,
  type TextOverlay,
  type ThumbnailEvent,
  type ThumbnailItem,
  type TransitionType,
  type VideoOverlayConfig,
} from "./types/project";

export function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compositorRef = useRef<WebGLCompositor | null>(null);
  const audioEngineRef = useRef<AudioMixerEngine | null>(null);
  const activeTransitionRef = useRef<{
    type: TransitionType;
    progress: number;
  } | null>(null);
  const transitionAnimRef = useRef<{
    type: TransitionType;
    startPerf: number;
    durationMs: number;
  } | null>(null);

  const [encoder, setEncoder] = useState<EncoderInfo | null>(null);
  const [media, setMedia] = useState<MediaInfo | null>(null);
  const [isLoadingMedia, setIsLoadingMedia] = useState(false);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const [actionFlash, setActionFlash] = useState<{ id: number; label: string } | null>(
    null
  );
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Timeline & playback state
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [trimIn, setTrimIn] = useState(0);
  const [trimOut, setTrimOut] = useState(0);
  const [cuts, setCuts] = useState<CutRange[]>([]);
  const [pendingCutStart, setPendingCutStart] = useState<number | null>(null);
  const [thumbnails, setThumbnails] = useState<ThumbnailItem[]>([]);

  // Canvas & layers state
  const [outPresetId, setOutPresetId] = useState("source");
  const [customWidth, setCustomWidth] = useState(1920);
  const [customHeight, setCustomHeight] = useState(1080);
  const [baseTransform, setBaseTransform] = useState<BaseTransform>({
    scaleX: 1,
    scaleY: 1,
    offsetX: 0,
    offsetY: 0,
  });
  const [overlays, setOverlays] = useState<VideoOverlayConfig[]>([]);
  const [texts, setTexts] = useState<TextOverlay[]>([]);
  const [selected, setSelected] = useState<SelectedTarget>({ kind: "none" });
  const [cropPickerMode, setCropPickerMode] = useState<{
    active: boolean;
    editingOverlayId: string | null;
  }>({ active: false, editingOverlayId: null });

  // Audio mixer state
  const [audioTracks, setAudioTracks] = useState<AudioTrackState[]>([]);
  const [masterGain, setMasterGain] = useState(1.0);
  const [mixdownAudio, setMixdownAudio] = useState(true);
  const [trackLevels, setTrackLevels] = useState<Record<number, number>>({});

  // Inspector, Presets & Export modals
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("layers");
  const [configs, setConfigs] = useState<GameConfig[]>([]);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const flashAction = useCallback((label: string) => {
    const id = Date.now() + Math.random();
    setActionFlash({ id, label });
    setTimeout(() => {
      setActionFlash((prev) => (prev?.id === id ? null : prev));
    }, 580);
  }, []);

  const showToast = useCallback((msg: string) => {
    setStatusToast(msg);
    setTimeout(() => {
      setStatusToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const refreshConfigs = useCallback(async () => {
    try {
      const list = await listGameConfigs();
      setConfigs(list);
    } catch {
      // ignore on startup
    }
  }, []);

  useEffect(() => {
    audioEngineRef.current = new AudioMixerEngine();
    void getEncoderInfo().then(setEncoder).catch(() => {});
    void refreshConfigs();
    return () => {
      audioEngineRef.current?.dispose();
    };
  }, [refreshConfigs]);

  // Listen for thumbnail progress events (base + zoomed detail frames)
  useEffect(() => {
    const unlistenP = listen<ThumbnailEvent>("thumbnail-ready", (e) => {
      setThumbnails((prev) => {
        if (media && e.payload.mediaId !== media.mediaId) return prev;
        const filtered = prev.filter((t) => t.index !== e.payload.index);
        const next = [
          ...filtered,
          {
            index: e.payload.index,
            time: e.payload.time,
            url: e.payload.url,
          },
        ];
        if (next.length > 260) {
          const base = next.filter((t) => t.index < 10_000);
          const zoomed = next.filter((t) => t.index >= 10_000).slice(-220);
          return [...base, ...zoomed];
        }
        return next;
      });
    });
    return () => {
      void unlistenP.then((u) => u());
    };
  }, [media]);

  const computeFitBaseTransform = useCallback(
    (srcW: number, srcH: number, targetW: number, targetH: number): BaseTransform => {
      const srcAspect = srcW / Math.max(srcH, 1);
      const outAspect = targetW / Math.max(targetH, 1);
      if (Math.abs(srcAspect - outAspect) < 0.002) {
        return { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
      }
      if (srcAspect > outAspect) {
        return {
          scaleX: 1,
          scaleY: outAspect / srcAspect,
          offsetX: 0,
          offsetY: 0,
        };
      }
      return {
        scaleX: srcAspect / outAspect,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
      };
    },
    []
  );

  // Compute target output dimensions
  const { outWidth, outHeight } = useMemo(() => {
    if (!media) return { outWidth: 1920, outHeight: 1080 };
    if (outPresetId === "custom") {
      const clampEven = (n: number) =>
        Math.max(128, Math.min(7680, Math.round(n / 2) * 2));
      return {
        outWidth: clampEven(customWidth),
        outHeight: clampEven(customHeight),
      };
    }
    const preset = RESOLUTION_PRESETS.find((p) => p.id === outPresetId);
    if (!preset || preset.width <= 0) {
      return { outWidth: media.width, outHeight: media.height };
    }
    return { outWidth: preset.width, outHeight: preset.height };
  }, [media, outPresetId, customWidth, customHeight]);

  const handleChangeOutPreset = useCallback(
    (nextId: string) => {
      let nextW = outWidth;
      let nextH = outHeight;
      if (nextId === "custom") {
        if (outPresetId !== "custom") {
          setCustomWidth(outWidth);
          setCustomHeight(outHeight);
        }
      } else {
        const preset = RESOLUTION_PRESETS.find((p) => p.id === nextId);
        if (preset && preset.width > 0) {
          nextW = preset.width;
          nextH = preset.height;
        } else if (media) {
          nextW = media.width;
          nextH = media.height;
        }
      }
      setOutPresetId(nextId);
      if (media) {
        setBaseTransform(
          computeFitBaseTransform(media.width, media.height, nextW, nextH)
        );
      }
    },
    [computeFitBaseTransform, media, outPresetId, outHeight, outWidth]
  );

  const handleChangeCustomSize = useCallback(
    (w: number, h: number) => {
      setCustomWidth(w);
      setCustomHeight(h);
      if (media) {
        const clampEven = (n: number) =>
          Math.max(128, Math.min(7680, Math.round(n / 2) * 2));
        setBaseTransform(
          computeFitBaseTransform(
            media.width,
            media.height,
            clampEven(w),
            clampEven(h)
          )
        );
      }
    },
    [computeFitBaseTransform, media]
  );

  const loadVideoPath = useCallback(
    async (filePath: string) => {
      try {
        setIsLoadingMedia(true);
        showToast("Opening clip...");
        setIsPlaying(false);
        setThumbnails([]);
        setCuts([]);
        setPendingCutStart(null);
        setSelected({ kind: "none" });
        setCropPickerMode({ active: false, editingOverlayId: null });

        const info = await openMedia(filePath);
        let playableUrl = info.streamUrl;
        if (info.needsRemux) {
          showToast("Fast-remuxing container for live preview...");
          playableUrl = await remuxMediaForPreview(info.mediaId);
          info.streamUrl = playableUrl;
        }

        setMedia(info);
        setTrimIn(0);
        setTrimOut(info.duration);
        setCurrentTime(0);
        setOutPresetId("source");
        setBaseTransform({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });

        void requestThumbnails(info.mediaId, 20);

        const streams = await prepareAudio(info.mediaId);
        const trackStates: AudioTrackState[] = info.audioTracks.map((t) => {
          const st = streams.find((s) => s.index === t.index);
          return {
            info: t,
            enabled: true,
            muted: false,
            solo: false,
            gain: 1.0,
            streamUrl: st?.url ?? null,
            useVideoElement: st?.useVideoElement ?? true,
          };
        });
        setAudioTracks(trackStates);
        setMasterGain(1.0);

        const v = videoRef.current;
        if (v) {
          v.src = playableUrl;
          v.load();
          audioEngineRef.current?.setup(v, trackStates);
        }
        showToast(`Loaded ${info.fileName}`);
      } catch (err) {
        showToast(`Failed to open file: ${String(err)}`);
      } finally {
        setIsLoadingMedia(false);
      }
    },
    [showToast]
  );

  // Tauri v2 native drag-and-drop listener (exposes real OS file paths for 4-6GB clips!)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setIsDraggingFile(true);
        } else if (event.payload.type === "leave") {
          setIsDraggingFile(false);
        } else if (event.payload.type === "drop") {
          setIsDraggingFile(false);
          const first = event.payload.paths[0];
          if (first) {
            void loadVideoPath(first);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      if (unlisten) unlisten();
    };
  }, [loadVideoPath]);

  const handleOpenDialog = useCallback(async () => {
    const picked = await openDialog({
      multiple: false,
      filters: [
        {
          name: "Video Files",
          extensions: ["mp4", "mkv", "mov", "webm", "avi", "ts", "flv", "m4v"],
        },
      ],
    });
    if (picked && !Array.isArray(picked)) {
      await loadVideoPath(picked);
    }
  }, [loadVideoPath]);

  // Apply audio mixer changes live
  useEffect(() => {
    audioEngineRef.current?.applyMix(audioTracks, masterGain);
  }, [audioTracks, masterGain]);

  // Poll live VU meters when playing
  useEffect(() => {
    if (!isPlaying) {
      setTrackLevels({});
      return;
    }
    const id = setInterval(() => {
      if (audioEngineRef.current) {
        setTrackLevels(audioEngineRef.current.getTrackLevels());
      }
    }, 60);
    return () => clearInterval(id);
  }, [isPlaying]);

  const seekTo = useCallback(
    (sourceTime: number) => {
      const v = videoRef.current;
      if (!v || !media) return;
      const clamped = Math.max(0, Math.min(media.duration, sourceTime));
      v.currentTime = clamped;
      audioEngineRef.current?.seekAll(clamped);
      setCurrentTime(clamped);
    },
    [media]
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !media) return;
    if (v.paused) {
      if (v.currentTime < trimIn || v.currentTime >= trimOut - 0.03) {
        seekTo(trimIn);
      }
      v.playbackRate = playbackRate;
      void v.play();
      setIsPlaying(true);
      flashAction("Play");
    } else {
      v.pause();
      setIsPlaying(false);
      flashAction("Pause");
    }
  }, [flashAction, media, playbackRate, seekTo, trimIn, trimOut]);

  const startFromBeginning = useCallback(() => {
    const segs = getKeptSegments(trimIn, trimOut, cuts);
    const startT = segs[0]?.start ?? trimIn;
    seekTo(startT);
    flashAction("Start of Clip");
  }, [cuts, flashAction, seekTo, trimIn, trimOut]);

  const skipToEnd4s = useCallback(() => {
    const target = getSkipToEndTime(trimIn, trimOut, cuts);
    seekTo(target);
    flashAction("Last 4 Seconds");
  }, [cuts, flashAction, seekTo, trimIn, trimOut]);

  // Playback controller loop: enforce trimIn/trimOut, skip interior cuts, drive live transitions & audio sync
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const v = videoRef.current;
      if (v && media) {
        const t = v.currentTime;
        setCurrentTime(t);
        audioEngineRef.current?.syncPlayback(v);

        // Update active WebGL transition shader animation
        const anim = transitionAnimRef.current;
        if (anim) {
          const elapsed = performance.now() - anim.startPerf;
          const p = elapsed / Math.max(anim.durationMs, 1);
          if (p >= 1) {
            transitionAnimRef.current = null;
            activeTransitionRef.current = null;
          } else {
            activeTransitionRef.current = { type: anim.type, progress: p };
          }
        }

        if (!v.paused && !v.ended) {
          if (t < trimIn - 0.05) {
            seekTo(trimIn);
          } else if (t >= trimOut - 0.02) {
            v.pause();
            setIsPlaying(false);
            seekTo(trimOut);
          } else {
            // Check if playhead entered an interior cut range
            const segs = getKeptSegments(trimIn, trimOut, cuts);
            for (let i = 0; i < segs.length - 1; i++) {
              const seg = segs[i];
              if (t >= seg.end - 0.02 && t < seg.cutAfterEnd - 0.02) {
                if (seg.transitionAfter !== "hard" && seg.transitionAfterSec > 0.04) {
                  compositorRef.current?.captureOutgoingFrame(
                    outWidth,
                    outHeight,
                    baseTransform,
                    overlays
                  );
                  transitionAnimRef.current = {
                    type: seg.transitionAfter,
                    startPerf: performance.now(),
                    durationMs: seg.transitionAfterSec * 1000,
                  };
                  activeTransitionRef.current = {
                    type: seg.transitionAfter,
                    progress: 0.01,
                  };
                }
                seekTo(seg.cutAfterEnd);
                break;
              }
            }
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [
    media,
    trimIn,
    trimOut,
    cuts,
    seekTo,
    outWidth,
    outHeight,
    baseTransform,
    overlays,
  ]);

  const handleSetClipStart = useCallback(() => {
    if (!media) return;
    setTrimIn(Math.max(0, Math.min(trimOut - 0.1, currentTime)));
    flashAction("Clip Start Set");
  }, [currentTime, flashAction, media, trimOut]);

  const handleSetClipEnd = useCallback(() => {
    if (!media) return;
    setTrimOut(Math.min(media.duration, Math.max(trimIn + 0.1, currentTime)));
    flashAction("Clip End Set");
  }, [currentTime, flashAction, media, trimIn]);

  const handleMarkCutToggle = useCallback(() => {
    if (!media) return;
    const clampedCur = Math.max(trimIn, Math.min(trimOut, currentTime));
    if (pendingCutStart === null) {
      setPendingCutStart(clampedCur);
      setInspectorTab("cuts");
      flashAction("Cut Start Marked");
      showToast("Scrub to where the cut ends, then click Cut End (C)");
      return;
    }

    const start = Math.min(pendingCutStart, clampedCur);
    const end = Math.max(pendingCutStart, clampedCur);
    if (end - start < 0.1) {
      showToast("Move the playhead at least 0.1s away to select a section to cut out");
      return;
    }

    const newCut: CutRange = {
      id: crypto.randomUUID(),
      start,
      end,
      transition: "hard",
      transitionMs: 350,
    };
    setCuts((prev) => [...prev, newCut]);
    setPendingCutStart(null);
    setInspectorTab("cuts");
    flashAction("Section Cut Out");
  }, [currentTime, flashAction, media, pendingCutStart, showToast, trimIn, trimOut]);

  const handleConfirmCrop = (crop: NormRect, editingId: string | null) => {
    if (editingId) {
      setOverlays((prev) =>
        prev.map((o) => (o.id === editingId ? { ...o, sourceCrop: crop } : o))
      );
      setSelected({ kind: "overlay", id: editingId });
    } else {
      const id = crypto.randomUUID();
      const aspect =
        (crop.w * (media?.width ?? 1920)) /
        Math.max(crop.h * (media?.height ?? 1080), 1);
      const outAspect = outWidth / Math.max(outHeight, 1);
      const destH = 0.28;
      const destW = Math.min(0.6, (destH * aspect) / outAspect);
      const newOv: VideoOverlayConfig = {
        id,
        name: `HUD Zoom ${overlays.length + 1}`,
        enabled: true,
        sourceCrop: crop,
        dest: {
          x: 0.5,
          y: 0.5,
          w: Math.max(0.08, destW),
          h: destH,
          rotationDeg: 0,
        },
        borderWidth: 0,
        borderColor: "#22d3ee",
        borderRadius: 0,
        opacity: 1.0,
        lockAspect: true,
      };
      setOverlays((prev) => [...prev, newOv]);
      setSelected({ kind: "overlay", id });
    }
    setCropPickerMode({ active: false, editingOverlayId: null });
    setInspectorTab("layers");
  };

  const handleAddText = () => {
    const id = crypto.randomUUID();
    const item: TextOverlay = {
      id,
      name: `Text ${texts.length + 1}`,
      enabled: true,
      text: "CLIP TEXT",
      fontFamily: "Impact",
      bold: true,
      italic: false,
      color: "#ffffff",
      strokeColor: "#000000",
      strokeWidth: 4,
      bgEnabled: false,
      bgColor: "rgba(0,0,0,0.65)",
      dest: {
        x: 0.5,
        y: 0.2,
        w: 0.28,
        h: 0.1,
        rotationDeg: 0,
      },
      naturalAspect: 3.0,
    };
    setTexts((prev) => [...prev, item]);
    setSelected({ kind: "text", id });
    setInspectorTab("layers");
  };

  const applyGameConfig = (cfg: GameConfig) => {
    if (cfg.canvasPreset) {
      const match = RESOLUTION_PRESETS.find(
        (p) =>
          p.width === cfg.canvasPreset!.outWidth &&
          p.height === cfg.canvasPreset!.outHeight
      );
      if (match) {
        setOutPresetId(match.id);
      } else {
        setOutPresetId("custom");
        setCustomWidth(cfg.canvasPreset.outWidth);
        setCustomHeight(cfg.canvasPreset.outHeight);
      }
      setBaseTransform({ ...cfg.canvasPreset.baseTransform });
    }
    setOverlays(
      cfg.overlays.map((o) => ({
        ...o,
        id: crypto.randomUUID(),
        sourceCrop: { ...o.sourceCrop },
        dest: { ...o.dest },
      }))
    );
    showToast(`Applied "${cfg.game} — ${cfg.name}" (${cfg.overlays.length} overlays)`);
  };

  // Global keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void handleOpenDialog();
        return;
      }
      if (!media) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "Home") {
        e.preventDefault();
        startFromBeginning();
      } else if (e.key === "End") {
        e.preventDefault();
        skipToEnd4s();
      } else if (e.key.toLowerCase() === "j") {
        seekTo(currentTime - 5);
      } else if (e.key.toLowerCase() === "l") {
        seekTo(currentTime + 5);
      } else if (e.key === ",") {
        seekTo(currentTime - 1 / Math.max(media.fps, 1));
      } else if (e.key === ".") {
        seekTo(currentTime + 1 / Math.max(media.fps, 1));
      } else if (e.key.toLowerCase() === "i") {
        handleSetClipStart();
      } else if (e.key.toLowerCase() === "o") {
        handleSetClipEnd();
      } else if (e.key.toLowerCase() === "c") {
        handleMarkCutToggle();
      } else if (e.key === "Enter" && selected.kind === "base") {
        e.preventDefault();
        setSelected({ kind: "none" });
        flashAction("Base Canvas Locked");
      } else if (e.key === "Escape") {
        setSelected({ kind: "none" });
        setPendingCutStart(null);
        setCropPickerMode({ active: false, editingOverlayId: null });
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (selected.kind === "overlay") {
          setOverlays((prev) => prev.filter((o) => o.id !== selected.id));
          setSelected({ kind: "none" });
        } else if (selected.kind === "text") {
          setTexts((prev) => prev.filter((t) => t.id !== selected.id));
          setSelected({ kind: "none" });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    currentTime,
    flashAction,
    handleMarkCutToggle,
    handleOpenDialog,
    handleSetClipEnd,
    handleSetClipStart,
    media,
    seekTo,
    selected,
    skipToEnd4s,
    startFromBeginning,
    togglePlay,
  ]);

  const effectiveDuration = useMemo(
    () => (media ? getEffectiveDuration(trimIn, trimOut, cuts) : 0),
    [cuts, media, trimIn, trimOut]
  );

  const currentEditedTime = useMemo(
    () => (media ? sourceToEditedTime(currentTime, trimIn, trimOut, cuts) : 0),
    [currentTime, cuts, media, trimIn, trimOut]
  );

  const estimatedBalancedBytes = useMemo(() => {
    if (!media) return 0;
    const effDur = getExportEffectiveDuration(trimIn, trimOut, cuts);
    const fastCopy = checkFastCopyEligible({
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
    });
    const anySolo = audioTracks.some((t) => t.solo && t.enabled && !t.muted);
    const enabledCount = audioTracks.filter(
      (t) => t.enabled && !t.muted && (!anySolo || t.solo)
    ).length;

    return estimateExportSizeBytes({
      media,
      effectiveDuration: effDur,
      outWidth,
      outHeight,
      qualityCrf: 18, // Balanced default estimate
      isFastCopy: fastCopy,
      enabledAudioTrackCount: enabledCount,
      mixdownAudio,
    });
  }, [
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
    trimIn,
    trimOut,
  ]);

  const fallbackRemuxedRef = useRef<string | null>(null);

  const handleVideoLoadedMetadata = useCallback(() => {
    const v = videoRef.current;
    if (!v || !media) return;
    if (v.currentTime === 0) {
      v.currentTime = 0.001;
    }
  }, [media]);

  const handleVideoLoadedData = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !media) return;
    if (v.videoWidth === 0 && fallbackRemuxedRef.current !== media.mediaId) {
      fallbackRemuxedRef.current = media.mediaId;
      try {
        showToast("Transcoding preview stream for WebView2...");
        const url = await remuxMediaForPreview(media.mediaId);
        v.src = url;
        v.load();
      } catch (err) {
        showToast(`Preview fallback failed: ${String(err)}`);
      }
    }
  }, [media, showToast]);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0b0d12] text-slate-100 overflow-hidden">
      {/* Off-screen laid-out video element (never display:none so WebView2 always decodes frames!) */}
      <video
        ref={videoRef}
        crossOrigin="anonymous"
        playsInline
        preload="auto"
        onLoadedMetadata={handleVideoLoadedMetadata}
        onLoadedData={() => void handleVideoLoadedData()}
        onEnded={() => setIsPlaying(false)}
        style={{
          position: "fixed",
          left: -9999,
          top: -9999,
          width: 16,
          height: 16,
          opacity: 0.001,
          pointerEvents: "none",
        }}
      />

      <TopBar
        media={media}
        encoder={encoder}
        outPresetId={outPresetId}
        outWidth={outWidth}
        outHeight={outHeight}
        customWidth={customWidth}
        customHeight={customHeight}
        estimatedBalancedBytes={estimatedBalancedBytes}
        onChangeOutPreset={handleChangeOutPreset}
        onChangeCustomSize={handleChangeCustomSize}
        onChangeBaseTransform={setBaseTransform}
        selected={selected}
        onSelect={setSelected}
        configs={configs}
        onOpenPresets={() => setPresetsOpen(true)}
        onOpenFile={() => void handleOpenDialog()}
        onOpenExport={() => setExportOpen(true)}
      />

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col">
          <PreviewCanvas
            media={media}
            videoRef={videoRef}
            outWidth={outWidth}
            outHeight={outHeight}
            baseTransform={baseTransform}
            onChangeBaseTransform={setBaseTransform}
            overlays={overlays}
            onChangeOverlays={setOverlays}
            texts={texts}
            onChangeTexts={setTexts}
            selected={selected}
            onSelect={setSelected}
            cropPickerMode={cropPickerMode}
            onConfirmCrop={handleConfirmCrop}
            onCancelCrop={() =>
              setCropPickerMode({ active: false, editingOverlayId: null })
            }
            activeTransitionRef={activeTransitionRef}
            compositorRef={compositorRef}
            isDraggingFile={isDraggingFile}
            isLoadingMedia={isLoadingMedia}
            actionFlash={actionFlash}
            onOpenFileDialog={() => void handleOpenDialog()}
          />

          <TransportBar
            disabled={!media}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            currentEditedTime={currentEditedTime}
            effectiveDuration={effectiveDuration}
            pendingCutStart={pendingCutStart}
            onTogglePlay={togglePlay}
            onStartFromBeginning={startFromBeginning}
            onSkipToEnd4s={skipToEnd4s}
            onStepFrame={(dir) =>
              seekTo(currentTime + dir / Math.max(media?.fps ?? 60, 1))
            }
            onSkipSeconds={(delta) => seekTo(currentTime + delta)}
            onChangeRate={(rate) => {
              setPlaybackRate(rate);
              if (videoRef.current) videoRef.current.playbackRate = rate;
              flashAction(`Speed ${rate}×`);
            }}
            onSetClipStart={handleSetClipStart}
            onSetClipEnd={handleSetClipEnd}
            onMarkCutToggle={handleMarkCutToggle}
            onCancelPendingCut={() => setPendingCutStart(null)}
          />

          <Timeline
            duration={media?.duration ?? 0}
            currentTime={currentTime}
            effectiveDuration={effectiveDuration}
            trimIn={trimIn}
            trimOut={trimOut}
            cuts={cuts}
            pendingCutStart={pendingCutStart}
            thumbnails={thumbnails}
            onSeek={seekTo}
            onRequestThumbnailTimes={(times) => {
              if (media && times.length > 0) {
                void requestThumbnailTimes(media.mediaId, times);
              }
            }}
            onChangeTrim={(i, o) => {
              setTrimIn(i);
              setTrimOut(o);
            }}
            onChangeCuts={setCuts}
            onSelectCutTab={() => setInspectorTab("cuts")}
          />
        </div>

        <InspectorPanel
          activeTab={inspectorTab}
          onChangeTab={setInspectorTab}
          hasMedia={Boolean(media)}
          outWidth={outWidth}
          outHeight={outHeight}
          srcWidth={media?.width ?? 1920}
          srcHeight={media?.height ?? 1080}
          currentTime={currentTime}
          baseTransform={baseTransform}
          onChangeBaseTransform={setBaseTransform}
          overlays={overlays}
          onChangeOverlays={setOverlays}
          texts={texts}
          onChangeTexts={setTexts}
          selected={selected}
          onSelect={setSelected}
          onStartPickCrop={(editingOverlayId) =>
            setCropPickerMode({ active: true, editingOverlayId })
          }
          onAddText={handleAddText}
          onOpenPresets={() => setPresetsOpen(true)}
          cuts={cuts}
          pendingCutStart={pendingCutStart}
          onChangeCuts={setCuts}
          onMarkCutToggle={handleMarkCutToggle}
          onCancelPendingCut={() => setPendingCutStart(null)}
          onPreviewCut={(cut) => {
            const target = Math.max(trimIn, cut.start - 1.5);
            seekTo(target);
            if (videoRef.current && videoRef.current.paused) {
              void videoRef.current.play();
              setIsPlaying(true);
            }
          }}
          audioTracks={audioTracks}
          onChangeAudioTracks={setAudioTracks}
          masterGain={masterGain}
          onChangeMasterGain={setMasterGain}
          mixdownAudio={mixdownAudio}
          onChangeMixdownAudio={setMixdownAudio}
          trackLevels={trackLevels}
        />
      </div>

      {/* Modals */}
      <PresetsModal
        isOpen={presetsOpen}
        onClose={() => setPresetsOpen(false)}
        configs={configs}
        onRefreshConfigs={refreshConfigs}
        onApplyConfig={applyGameConfig}
        currentOverlays={overlays}
        currentOutWidth={outWidth}
        currentOutHeight={outHeight}
        currentBaseTransform={baseTransform}
      />

      <ExportModal
        isOpen={exportOpen}
        onClose={() => setExportOpen(false)}
        media={media}
        encoder={encoder}
        outWidth={outWidth}
        outHeight={outHeight}
        trimIn={trimIn}
        trimOut={trimOut}
        cuts={cuts}
        baseTransform={baseTransform}
        overlays={overlays}
        texts={texts}
        audioTracks={audioTracks}
        masterGain={masterGain}
        mixdownAudio={mixdownAudio}
      />

      {/* Toast Notification */}
      {statusToast && (
        <div className="fixed bottom-32 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-full bg-slate-900/95 border border-slate-700 text-xs font-medium text-slate-200 shadow-xl pointer-events-none">
          {statusToast}
        </div>
      )}
    </div>
  );
}

export default App;
