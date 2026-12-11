import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Copy,
  Eye,
  Gamepad2,
  Lock,
  Pencil,
  Redo2,
  Rocket,
  RotateCcw,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  cancelMediaLoad,
  getAppSettings,
  getEncoderInfo,
  listGameConfigs,
  openDebugLog,
  openMedia,
  prepareAudio,
  readImageDataUrl,
  remuxMediaForPreview,
  requestThumbnails,
  requestThumbnailTimes,
  saveAppSettings,
} from "./api/tauri";
import { probeAnimatedImage } from "./engine/animatedImageCache";
import { AudioMixerEngine } from "./engine/audioEngine";
import { isLayerVisibleAtTime } from "./engine/textRenderer";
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
  type AppSettings,
  type AudioTrackState,
  type BaseTransform,
  type CutRange,
  type EncoderInfo,
  type GameConfig,
  type ImageOverlay,
  type MediaInfo,
  type MediaPrepProgress,
  type NormRect,
  type SelectedTarget,
  type TextOverlay,
  type ThumbnailEvent,
  type ThumbnailItem,
  type TransitionType,
  type VideoOverlayConfig,
} from "./types/project";

function getParentDir(filePath: string): string | null {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const lastSep = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (lastSep < 0) return null;
  if (lastSep === 2 && normalized[1] === ":") {
    return normalized.slice(0, 3);
  }
  return normalized.slice(0, lastSep);
}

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
  const [mediaPrepProgress, setMediaPrepProgress] = useState<MediaPrepProgress | null>(null);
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
  const [selectedCutId, setSelectedCutId] = useState<string | null>(null);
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
  const [images, setImages] = useState<ImageOverlay[]>([]);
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

  // Inspector, Presets, Export, Context Menu & Unsaved Close Guard
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("layers");
  const [configs, setConfigs] = useState<GameConfig[]>([]);
  const [appSettings, setAppSettings] = useState<AppSettings>({
    lastOpenDir: null,
    lastExportDir: null,
    lastWatermarkDir: null,
  });
  const appSettingsRef = useRef<AppSettings>(appSettings);
  appSettingsRef.current = appSettings;
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [presetsInitialTab, setPresetsInitialTab] = useState<"library" | "save" | "import">("library");
  const [exportOpen, setExportOpen] = useState(false);
  const [renamingTargetId, setRenamingTargetId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target: SelectedTarget;
  } | null>(null);

  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [unsavedGuard, setUnsavedGuard] = useState<
    | { kind: "close" }
    | { kind: "open_dialog" }
    | { kind: "open_path"; path: string }
    | null
  >(null);
  const suppressDirtyRef = useRef(false);
  const loadCancelledRef = useRef(false);
  const hasUnsavedRef = useRef(false);
  const hasMediaRef = useRef(false);
  hasUnsavedRef.current = hasUnsavedEdits;
  hasMediaRef.current = Boolean(media);

  interface EditSnapshot {
    trimIn: number;
    trimOut: number;
    cuts: CutRange[];
    outPresetId: string;
    customWidth: number;
    customHeight: number;
    baseTransform: BaseTransform;
    overlays: VideoOverlayConfig[];
    images: ImageOverlay[];
    texts: TextOverlay[];
    masterGain: number;
    mixdownAudio: boolean;
    audioTracks: AudioTrackState[];
  }

  const cloneSnapshot = useCallback(
    (s: EditSnapshot): EditSnapshot => ({
      trimIn: s.trimIn,
      trimOut: s.trimOut,
      cuts: s.cuts.map((c) => ({ ...c })),
      outPresetId: s.outPresetId,
      customWidth: s.customWidth,
      customHeight: s.customHeight,
      baseTransform: { ...s.baseTransform },
      overlays: s.overlays.map((o) => ({
        ...o,
        sourceCrop: { ...o.sourceCrop },
        dest: { ...o.dest },
      })),
      images: s.images.map((im) => ({ ...im, dest: { ...im.dest } })),
      texts: s.texts.map((t) => ({ ...t, dest: { ...t.dest } })),
      masterGain: s.masterGain,
      mixdownAudio: s.mixdownAudio,
      audioTracks: s.audioTracks.map((a) => ({ ...a, info: { ...a.info } })),
    }),
    []
  );

  const currentSnapshot = cloneSnapshot({
    trimIn,
    trimOut,
    cuts,
    outPresetId,
    customWidth,
    customHeight,
    baseTransform,
    overlays,
    images,
    texts,
    masterGain,
    mixdownAudio,
    audioTracks,
  });

  const latestSnapshotRef = useRef<EditSnapshot>(currentSnapshot);
  latestSnapshotRef.current = currentSnapshot;
  const committedSnapshotRef = useRef<EditSnapshot | null>(null);
  const pendingBeforeRef = useRef<EditSnapshot | null>(null);
  const coalesceTimerRef = useRef<number | null>(null);
  const historyPastRef = useRef<EditSnapshot[]>([]);
  const historyFutureRef = useRef<EditSnapshot[]>([]);
  const isRestoringHistoryRef = useRef(false);
  const [historyCounts, setHistoryCounts] = useState({ past: 0, future: 0 });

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

  const updateAppSettings = useCallback((patch: Partial<AppSettings>) => {
    setAppSettings((prev) => {
      const next: AppSettings = { ...prev, ...patch };
      appSettingsRef.current = next;
      void saveAppSettings(next).catch(() => {});
      return next;
    });
  }, []);

  useEffect(() => {
    audioEngineRef.current = new AudioMixerEngine();
    void getEncoderInfo().then(setEncoder).catch(() => {});
    void refreshConfigs();
    void getAppSettings()
      .then((loaded) => {
        setAppSettings(loaded);
        appSettingsRef.current = loaded;
      })
      .catch(() => {});
    return () => {
      audioEngineRef.current?.dispose();
    };
  }, [refreshConfigs]);

  // Mark unsaved edits & record coalesced undo history whenever clip settings mutate
  useEffect(() => {
    if (!media || suppressDirtyRef.current) return;
    if (isRestoringHistoryRef.current) {
      isRestoringHistoryRef.current = false;
      return;
    }
    setHasUnsavedEdits(true);

    if (committedSnapshotRef.current === null) {
      committedSnapshotRef.current = latestSnapshotRef.current;
      return;
    }

    if (pendingBeforeRef.current === null) {
      pendingBeforeRef.current = committedSnapshotRef.current;
    }

    if (coalesceTimerRef.current !== null) {
      window.clearTimeout(coalesceTimerRef.current);
    }
    coalesceTimerRef.current = window.setTimeout(() => {
      coalesceTimerRef.current = null;
      const before = pendingBeforeRef.current;
      pendingBeforeRef.current = null;
      if (before) {
        historyPastRef.current = [...historyPastRef.current.slice(-59), before];
        historyFutureRef.current = [];
        committedSnapshotRef.current = latestSnapshotRef.current;
        setHistoryCounts({ past: historyPastRef.current.length, future: 0 });
      }
    }, 260);
  }, [
    media,
    trimIn,
    trimOut,
    cuts,
    outPresetId,
    customWidth,
    customHeight,
    baseTransform,
    overlays,
    images,
    texts,
    masterGain,
    mixdownAudio,
    audioTracks,
  ]);

  const flushPendingHistory = useCallback(() => {
    if (coalesceTimerRef.current !== null) {
      window.clearTimeout(coalesceTimerRef.current);
      coalesceTimerRef.current = null;
    }
    if (pendingBeforeRef.current) {
      historyPastRef.current = [
        ...historyPastRef.current.slice(-59),
        pendingBeforeRef.current,
      ];
      historyFutureRef.current = [];
      committedSnapshotRef.current = latestSnapshotRef.current;
      pendingBeforeRef.current = null;
    }
  }, []);

  const applySnapshot = useCallback(
    (snap: EditSnapshot) => {
      const s = cloneSnapshot(snap);
      isRestoringHistoryRef.current = true;
      setTrimIn(s.trimIn);
      setTrimOut(s.trimOut);
      setCuts(s.cuts);
      setOutPresetId(s.outPresetId);
      setCustomWidth(s.customWidth);
      setCustomHeight(s.customHeight);
      setBaseTransform(s.baseTransform);
      setOverlays(s.overlays);
      setImages(s.images);
      setTexts(s.texts);
      setMasterGain(s.masterGain);
      setMixdownAudio(s.mixdownAudio);
      setAudioTracks(s.audioTracks);
      setSelected((prev) => {
        if (prev.kind === "overlay" && !s.overlays.some((o) => o.id === prev.id)) {
          return { kind: "none" };
        }
        if (prev.kind === "image" && !s.images.some((i) => i.id === prev.id)) {
          return { kind: "none" };
        }
        if (prev.kind === "text" && !s.texts.some((t) => t.id === prev.id)) {
          return { kind: "none" };
        }
        return prev;
      });
    },
    [cloneSnapshot]
  );

  const handleUndo = useCallback(() => {
    if (!media) return;
    flushPendingHistory();
    if (historyPastRef.current.length === 0 || !committedSnapshotRef.current) return;
    const prev = historyPastRef.current.pop()!;
    historyFutureRef.current.push(committedSnapshotRef.current);
    committedSnapshotRef.current = prev;
    applySnapshot(prev);
    setHistoryCounts({
      past: historyPastRef.current.length,
      future: historyFutureRef.current.length,
    });
    flashAction("Undo");
  }, [applySnapshot, flashAction, flushPendingHistory, media]);

  const handleRedo = useCallback(() => {
    if (!media) return;
    flushPendingHistory();
    if (historyFutureRef.current.length === 0) return;
    const next = historyFutureRef.current.pop()!;
    if (committedSnapshotRef.current) {
      historyPastRef.current.push(committedSnapshotRef.current);
    }
    committedSnapshotRef.current = next;
    applySnapshot(next);
    setHistoryCounts({
      past: historyPastRef.current.length,
      future: historyFutureRef.current.length,
    });
    flashAction("Redo");
  }, [applySnapshot, flashAction, flushPendingHistory, media]);

  // Intercept window close if there are unsaved edits
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    const win = getCurrentWebviewWindow();
    void win
      .onCloseRequested((event) => {
        if (hasMediaRef.current && hasUnsavedRef.current) {
          event.preventDefault();
          setUnsavedGuard({ kind: "close" });
        } else {
          void cancelMediaLoad();
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Listen for live media preparation progress (remuxing / 720p proxy / audio demux)
  useEffect(() => {
    const unlistenP = listen<MediaPrepProgress>("media-prep-progress", (e) => {
      setMediaPrepProgress(e.payload);
    });
    return () => {
      void unlistenP.then((u) => u());
    };
  }, []);

  // Block default browser right-click context menu & accidental F5/Ctrl+R refresh
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      e.preventDefault();
    };
    const onWindowClick = () => setContextMenu(null);
    window.addEventListener("contextmenu", onCtx);
    window.addEventListener("click", onWindowClick);
    return () => {
      window.removeEventListener("contextmenu", onCtx);
      window.removeEventListener("click", onWindowClick);
    };
  }, []);

  // Listen for thumbnail progress events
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
    async (filePath: string, bypassUnsavedGuard = false) => {
      if (!bypassUnsavedGuard && hasMediaRef.current && hasUnsavedRef.current) {
        setUnsavedGuard({ kind: "open_path", path: filePath });
        return;
      }

      loadCancelledRef.current = false;
      try {
        suppressDirtyRef.current = true;
        setIsLoadingMedia(true);
        setMediaPrepProgress({
          stage: "probing",
          detail: "Probing video & audio streams...",
          percent: 0,
          speed: "0x",
          etaSec: 0,
        });

        const info = await openMedia(filePath);
        if (loadCancelledRef.current) return;

        const openedDir = getParentDir(filePath);
        if (openedDir) {
          updateAppSettings({ lastOpenDir: openedDir });
        }

        let playableUrl = info.streamUrl;
        if (info.needsRemux) {
          playableUrl = await remuxMediaForPreview(info.mediaId, false);
          if (loadCancelledRef.current) return;
          info.streamUrl = playableUrl;
        }

        const streams = await prepareAudio(info.mediaId);
        if (loadCancelledRef.current) return;

        // Swap into the new clip ONLY after open + remux + audio prep all succeeded!
        setIsPlaying(false);
        setThumbnails([]);
        setCuts([]);
        setSelectedCutId(null);
        setPendingCutStart(null);
        setSelected({ kind: "none" });
        setCropPickerMode({ active: false, editingOverlayId: null });
        setOverlays([]);
        setImages([]);
        setTexts([]);

        setMedia(info);
        setTrimIn(0);
        setTrimOut(info.duration);
        setCurrentTime(0);
        setOutPresetId("source");
        setBaseTransform({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });

        void requestThumbnails(info.mediaId, 20);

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

        if (coalesceTimerRef.current !== null) {
          window.clearTimeout(coalesceTimerRef.current);
          coalesceTimerRef.current = null;
        }
        pendingBeforeRef.current = null;
        historyPastRef.current = [];
        historyFutureRef.current = [];
        setHistoryCounts({ past: 0, future: 0 });
        committedSnapshotRef.current = cloneSnapshot({
          trimIn: 0,
          trimOut: info.duration,
          cuts: [],
          outPresetId: "source",
          customWidth: latestSnapshotRef.current.customWidth,
          customHeight: latestSnapshotRef.current.customHeight,
          baseTransform: { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 },
          overlays: [],
          images: [],
          texts: [],
          masterGain: 1.0,
          mixdownAudio: latestSnapshotRef.current.mixdownAudio,
          audioTracks: trackStates,
        });

        const v = videoRef.current;
        if (v) {
          v.src = playableUrl;
          v.load();
          audioEngineRef.current?.setup(v, trackStates);
        }
        setHasUnsavedEdits(false);
        setTimeout(() => {
          suppressDirtyRef.current = false;
        }, 50);
        showToast(`Loaded ${info.fileName}`);
      } catch (err) {
        suppressDirtyRef.current = false;
        const msg = String(err);
        if (loadCancelledRef.current || msg.includes("Cancelled")) {
          showToast("Clip loading cancelled");
        } else {
          showToast(`Failed to open file: ${msg}`);
        }
      } finally {
        setIsLoadingMedia(false);
        setMediaPrepProgress(null);
      }
    },
    [cloneSnapshot, showToast, updateAppSettings]
  );

  // Tauri v2 native drag-and-drop listener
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

  const handleOpenDialog = useCallback(
    async (bypassUnsavedGuard = false) => {
      if (!bypassUnsavedGuard && hasMediaRef.current && hasUnsavedRef.current) {
        setUnsavedGuard({ kind: "open_dialog" });
        return;
      }
      const picked = await openDialog({
        multiple: false,
        defaultPath: appSettingsRef.current.lastOpenDir ?? undefined,
        filters: [
          {
            name: "Video Files",
            extensions: ["mp4", "mkv", "mov", "webm", "avi", "ts", "flv", "m4v"],
          },
        ],
      });
      if (picked && !Array.isArray(picked)) {
        await loadVideoPath(picked, true);
      }
    },
    [loadVideoPath]
  );

  const handleCancelMediaLoad = useCallback(() => {
    loadCancelledRef.current = true;
    void cancelMediaLoad();
    setIsLoadingMedia(false);
    setMediaPrepProgress(null);
    suppressDirtyRef.current = false;
  }, []);

  // Apply audio mixer changes live
  useEffect(() => {
    audioEngineRef.current?.applyMix(audioTracks, masterGain);
  }, [audioTracks, masterGain]);

  // Poll live VU meters ONLY while playing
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

  // Idle-conserving playback controller loop: ONLY runs while playing or animating a transition!
  useEffect(() => {
    if (!media || (!isPlaying && !transitionAnimRef.current)) {
      return;
    }

    let raf = 0;
    const loop = () => {
      const v = videoRef.current;
      if (v) {
        const t = v.currentTime;
        setCurrentTime(t);
        audioEngineRef.current?.syncPlayback(v);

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
            const segs = getKeptSegments(trimIn, trimOut, cuts);
            for (let i = 0; i < segs.length - 1; i++) {
              const seg = segs[i];
              if (t >= seg.end - 0.02 && t < seg.cutAfterEnd - 0.02) {
                if (seg.transitionAfter !== "hard" && seg.transitionAfterSec > 0.04) {
                  const visibleOverlays = overlays.filter((ov) =>
                    isLayerVisibleAtTime(ov, t)
                  );
                  compositorRef.current?.captureOutgoingFrame(
                    outWidth,
                    outHeight,
                    baseTransform,
                    visibleOverlays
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

      if (isPlaying || transitionAnimRef.current) {
        raf = requestAnimationFrame(loop);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [
    isPlaying,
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
    setSelectedCutId(newCut.id);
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
        shape: "rect",
        shapeRotationDeg: 0,
        feather: 0,
      };
      setOverlays((prev) => [...prev, newOv]);
      setSelected({ kind: "overlay", id });
    }
    setCropPickerMode({ active: false, editingOverlayId: null });
    setInspectorTab("layers");
  };

  const handleAddWatermark = useCallback(async () => {
    if (!media) return;
    const picked = await openDialog({
      multiple: false,
      defaultPath: appSettingsRef.current.lastWatermarkDir ?? undefined,
      filters: [
        {
          name: "Images",
          extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"],
        },
      ],
    });
    if (!picked || Array.isArray(picked)) return;
    const wmDir = getParentDir(picked);
    if (wmDir) {
      updateAppSettings({ lastWatermarkDir: wmDir });
    }
    try {
      const dataUrl = await readImageDataUrl(picked);
      const [dims, animInfo] = await Promise.all([
        new Promise<{ w: number; h: number }>((resolve, reject) => {
          const img = new Image();
          img.onload = () =>
            resolve({
              w: Math.max(1, img.naturalWidth),
              h: Math.max(1, img.naturalHeight),
            });
          img.onerror = () => reject(new Error("Failed to decode image"));
          img.src = dataUrl;
        }),
        probeAnimatedImage(dataUrl),
      ]);

      const imgAspect = dims.w / dims.h;
      const outAspect = outWidth / Math.max(outHeight, 1);
      const destH = 0.18;
      const destW = Math.min(0.5, (destH * imgAspect) / outAspect);
      const fileName = picked.split(/[\\/]/).pop() || `Watermark ${images.length + 1}`;
      const id = crypto.randomUUID();
      const item: ImageOverlay = {
        id,
        name: fileName.replace(/\.[^.]+$/, ""),
        enabled: true,
        dataUrl,
        naturalWidth: dims.w,
        naturalHeight: dims.h,
        opacity: 0.9,
        lockAspect: true,
        isAnimated: animInfo.isAnimated,
        loopAnimation: true,
        animationDurationSec: animInfo.durationSec > 0 ? animInfo.durationSec : undefined,
        dest: {
          x: 0.84,
          y: 0.14,
          w: Math.max(0.04, destW),
          h: destH,
          rotationDeg: 0,
        },
      };
      setImages((prev) => [...prev, item]);
      setSelected({ kind: "image", id });
      setInspectorTab("layers");
      flashAction(animInfo.isAnimated ? "Animated GIF Added" : "Watermark Added");
    } catch (err) {
      showToast(`Failed to load watermark: ${String(err)}`);
    }
  }, [flashAction, images.length, media, outHeight, outWidth, showToast, updateAppSettings]);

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

  // Global keyboard shortcuts (including blocking accidental browser refresh!)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) {
        e.preventDefault();
        return;
      }

      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void handleOpenDialog();
        return;
      }
      if (!media) return;

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))
      ) {
        e.preventDefault();
        handleRedo();
        return;
      }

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
        setContextMenu(null);
        setPendingCutStart(null);
        setCropPickerMode({ active: false, editingOverlayId: null });
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (selected.kind === "overlay") {
          setOverlays((prev) => prev.filter((o) => o.id !== selected.id));
          setSelected({ kind: "none" });
        } else if (selected.kind === "image") {
          setImages((prev) => prev.filter((i) => i.id !== selected.id));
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
    handleRedo,
    handleSetClipEnd,
    handleSetClipStart,
    handleUndo,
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
      images,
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
      qualityCrf: 18,
      isFastCopy: fastCopy,
      enabledAudioTrackCount: enabledCount,
      mixdownAudio,
    });
  }, [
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

  const triggerProxyFallback = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !media || fallbackRemuxedRef.current === media.mediaId) return;
    fallbackRemuxedRef.current = media.mediaId;
    loadCancelledRef.current = false;
    try {
      setIsLoadingMedia(true);
      setMediaPrepProgress({
        stage: "proxying",
        detail: "Codec unsupported directly — building fast 720p preview proxy...",
        percent: 0,
        speed: "0x",
        etaSec: 0,
      });
      const url = await remuxMediaForPreview(media.mediaId, true);
      if (loadCancelledRef.current) return;
      v.src = url;
      v.load();
    } catch (err) {
      const msg = String(err);
      if (!loadCancelledRef.current && !msg.includes("Cancelled")) {
        showToast(`Preview fallback failed: ${msg}`);
      }
    } finally {
      setIsLoadingMedia(false);
      setMediaPrepProgress(null);
    }
  }, [media, showToast]);

  const handleVideoLoadedData = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !media) return;
    if (v.videoWidth === 0) {
      await triggerProxyFallback();
    }
  }, [media, triggerProxyFallback]);

  const handleVideoError = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !media || !v.src) return;
    await triggerProxyFallback();
  }, [media, triggerProxyFallback]);

  const handleRequestThumbnailTimes = useCallback(
    (times: number[]) => {
      if (media && times.length > 0) {
        void requestThumbnailTimes(media.mediaId, times);
      }
    },
    [media]
  );

  const openContextMenu = useCallback(
    (x: number, y: number, target: SelectedTarget) => {
      const clampedX = Math.min(window.innerWidth - 200, Math.max(8, x));
      const clampedY = Math.min(window.innerHeight - 260, Math.max(8, y));
      setContextMenu({ x: clampedX, y: clampedY, target });
    },
    []
  );

  const handleConfirmUnsavedAction = async () => {
    const action = unsavedGuard;
    setUnsavedGuard(null);
    if (!action) return;
    if (action.kind === "close") {
      setHasUnsavedEdits(false);
      hasUnsavedRef.current = false;
      await cancelMediaLoad();
      await getCurrentWebviewWindow().destroy();
    } else if (action.kind === "open_dialog") {
      await handleOpenDialog(true);
    } else if (action.kind === "open_path") {
      await loadVideoPath(action.path, true);
    }
  };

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
        onError={() => void handleVideoError()}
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
        onOpenPresets={() => {
          setPresetsInitialTab("library");
          setPresetsOpen(true);
        }}
        onOpenFile={() => void handleOpenDialog()}
        onOpenExport={() => setExportOpen(true)}
        onOpenDebugLog={() =>
          void openDebugLog().catch((err) => showToast(`Failed to open log: ${String(err)}`))
        }
      />

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col">
          <PreviewCanvas
            media={media}
            videoRef={videoRef}
            isPlaying={isPlaying}
            currentTime={currentTime}
            outWidth={outWidth}
            outHeight={outHeight}
            baseTransform={baseTransform}
            onChangeBaseTransform={setBaseTransform}
            overlays={overlays}
            onChangeOverlays={setOverlays}
            images={images}
            onChangeImages={setImages}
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
            mediaPrepProgress={mediaPrepProgress}
            onCancelMediaLoad={handleCancelMediaLoad}
            actionFlash={actionFlash}
            onOpenFileDialog={() => void handleOpenDialog()}
            onOpenContextMenu={openContextMenu}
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
            selectedCutId={selectedCutId}
            pendingCutStart={pendingCutStart}
            thumbnails={thumbnails}
            overlays={overlays}
            images={images}
            texts={texts}
            selected={selected}
            onSelectTarget={setSelected}
            onUpdateLayerTiming={(kind, id, startTime, endTime) => {
              if (kind === "overlay") {
                setOverlays((prev) =>
                  prev.map((o) => (o.id === id ? { ...o, startTime, endTime } : o))
                );
              } else if (kind === "image") {
                setImages((prev) =>
                  prev.map((im) =>
                    im.id === id ? { ...im, startTime, endTime } : im
                  )
                );
              } else {
                setTexts((prev) =>
                  prev.map((t) => (t.id === id ? { ...t, startTime, endTime } : t))
                );
              }
            }}
            onSeek={seekTo}
            onRequestThumbnailTimes={handleRequestThumbnailTimes}
            onChangeTrim={(i, o) => {
              setTrimIn(i);
              setTrimOut(o);
            }}
            onChangeCuts={setCuts}
            onSelectCut={(cutId) => {
              setSelectedCutId(cutId);
              setInspectorTab("cuts");
            }}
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
          duration={media?.duration ?? 0}
          currentTime={currentTime}
          onSeek={seekTo}
          baseTransform={baseTransform}
          onChangeBaseTransform={setBaseTransform}
          overlays={overlays}
          onChangeOverlays={setOverlays}
          images={images}
          onChangeImages={setImages}
          texts={texts}
          onChangeTexts={setTexts}
          selected={selected}
          onSelect={setSelected}
          onStartPickCrop={(editingOverlayId) =>
            setCropPickerMode({ active: true, editingOverlayId })
          }
          onAddWatermark={() => void handleAddWatermark()}
          onAddText={handleAddText}
          onOpenPresets={() => {
            setPresetsInitialTab("library");
            setPresetsOpen(true);
          }}
          renamingTargetId={renamingTargetId}
          onClearRenamingTarget={() => setRenamingTargetId(null)}
          onOpenContextMenu={openContextMenu}
          cuts={cuts}
          selectedCutId={selectedCutId}
          onSelectCutId={setSelectedCutId}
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

      {/* Custom Flat Metro Context Menu */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-48 bg-[#11151f] border border-slate-700 rounded-[2px] shadow-2xl py-1 text-xs"
        >
          {media && (
            <>
              <button
                onClick={() => {
                  handleUndo();
                  setContextMenu(null);
                }}
                disabled={historyCounts.past === 0 && pendingBeforeRef.current === null}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 disabled:opacity-35 flex items-center justify-between text-slate-200"
              >
                <span className="flex items-center gap-2">
                  <Undo2 className="w-3.5 h-3.5 text-indigo-400" />
                  Undo
                </span>
                <kbd className="text-[11px] text-slate-400">Ctrl+Z</kbd>
              </button>
              <button
                onClick={() => {
                  handleRedo();
                  setContextMenu(null);
                }}
                disabled={historyCounts.future === 0}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 disabled:opacity-35 flex items-center justify-between text-slate-200"
              >
                <span className="flex items-center gap-2">
                  <Redo2 className="w-3.5 h-3.5 text-indigo-400" />
                  Redo
                </span>
                <kbd className="text-[11px] text-slate-400">Ctrl+Y</kbd>
              </button>
              {contextMenu.target.kind !== "none" && (
                <div className="my-1 border-t border-slate-800" />
              )}
            </>
          )}

          {contextMenu.target.kind === "none" && media && (
            <>
              <div className="my-1 border-t border-slate-800" />
              <button
                onClick={() => {
                  setSelected({ kind: "base" });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
              >
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                Edit Base Canvas
              </button>
            </>
          )}

          {contextMenu.target.kind === "base" && (
            <>
              <button
                onClick={() => {
                  setBaseTransform({ scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
              >
                <RotateCcw className="w-3.5 h-3.5 text-amber-400" />
                Reset Base Scale
              </button>
              <button
                onClick={() => {
                  setSelected({ kind: "none" });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-emerald-300"
              >
                <Lock className="w-3.5 h-3.5" />
                Confirm & Lock Base
              </button>
            </>
          )}

          {(contextMenu.target.kind === "overlay" ||
            contextMenu.target.kind === "image" ||
            contextMenu.target.kind === "text") && (
            <>
              <button
                onClick={() => {
                  const tgt = contextMenu.target;
                  if ("id" in tgt) setRenamingTargetId(tgt.id);
                  setInspectorTab("layers");
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
              >
                <Pencil className="w-3.5 h-3.5 text-indigo-400" />
                Rename
              </button>
              {contextMenu.target.kind === "overlay" && (
                <>
                  <button
                    onClick={() => {
                      const id =
                        contextMenu.target.kind === "overlay"
                          ? contextMenu.target.id
                          : "";
                      const ov = overlays.find((o) => o.id === id);
                      if (ov) {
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
                        setOverlays((prev) => [...prev, copy]);
                        setSelected({ kind: "overlay", id: copy.id });
                      }
                      setContextMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
                  >
                    <Copy className="w-3.5 h-3.5 text-cyan-400" />
                    Clone Overlay
                  </button>
                  <button
                    onClick={() => {
                      const id =
                        contextMenu.target.kind === "overlay"
                          ? contextMenu.target.id
                          : "";
                      const idx = overlays.findIndex((o) => o.id === id);
                      if (idx >= 0 && idx < overlays.length - 1) {
                        const copy = [...overlays];
                        const [it] = copy.splice(idx, 1);
                        copy.splice(idx + 1, 0, it);
                        setOverlays(copy);
                      }
                      setContextMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                    Bring Forward
                  </button>
                  <button
                    onClick={() => {
                      const id =
                        contextMenu.target.kind === "overlay"
                          ? contextMenu.target.id
                          : "";
                      const idx = overlays.findIndex((o) => o.id === id);
                      if (idx > 0) {
                        const copy = [...overlays];
                        const [it] = copy.splice(idx, 1);
                        copy.splice(idx - 1, 0, it);
                        setOverlays(copy);
                      }
                      setContextMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                    Send Backward
                  </button>
                </>
              )}
              <button
                onClick={() => {
                  const tgt = contextMenu.target;
                  if (tgt.kind === "overlay") {
                    setOverlays((prev) =>
                      prev.map((o) =>
                        o.id === tgt.id ? { ...o, enabled: !o.enabled } : o
                      )
                    );
                  } else if (tgt.kind === "image") {
                    setImages((prev) =>
                      prev.map((i) =>
                        i.id === tgt.id ? { ...i, enabled: !i.enabled } : i
                      )
                    );
                  } else if (tgt.kind === "text") {
                    setTexts((prev) =>
                      prev.map((t) =>
                        t.id === tgt.id ? { ...t, enabled: !t.enabled } : t
                      )
                    );
                  }
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-800 flex items-center gap-2 text-slate-200"
              >
                <Eye className="w-3.5 h-3.5" />
                Toggle Visibility
              </button>
              <div className="my-1 border-t border-slate-800" />
              <button
                onClick={() => {
                  const tgt = contextMenu.target;
                  if (tgt.kind === "overlay") {
                    setOverlays((prev) => prev.filter((o) => o.id !== tgt.id));
                  } else if (tgt.kind === "image") {
                    setImages((prev) => prev.filter((i) => i.id !== tgt.id));
                  } else if (tgt.kind === "text") {
                    setTexts((prev) => prev.filter((t) => t.id !== tgt.id));
                  }
                  setSelected({ kind: "none" });
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-rose-950/60 flex items-center gap-2 text-rose-300"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete
              </button>
            </>
          )}
        </div>
      )}

      {/* Unsaved Edits Guard Modal (Close App or Open New Clip) */}
      {unsavedGuard && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Unsaved Edits Warning"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-[#11151f] border border-amber-500/40 rounded-[2px] shadow-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 bg-[#0d1018] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              <h3 className="text-sm font-bold uppercase tracking-wider text-white">
                Unsaved Edits Will Be Cleared
              </h3>
            </div>
            <div className="p-4 space-y-4 text-xs text-slate-300">
              <p className="leading-relaxed">
                {unsavedGuard.kind === "close" ? (
                  <>
                    You have unexported edits or unsaved overlay configs on{" "}
                    <strong className="text-white">{media?.fileName}</strong>.
                    Exiting now will clear all current edit progress unless you export or save first.
                  </>
                ) : (
                  <>
                    You have unexported edits or unsaved overlay configs on{" "}
                    <strong className="text-white">{media?.fileName}</strong>.
                    Opening a new clip will clear your current edit progress unless you export or save first.
                  </>
                )}
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    setUnsavedGuard(null);
                    setPresetsInitialTab("save");
                    setPresetsOpen(true);
                  }}
                  className="py-2 px-3 bg-violet-600/25 hover:bg-violet-600/40 border border-violet-500/40 text-violet-200 font-semibold rounded-[2px] flex items-center justify-center gap-1.5"
                >
                  <Gamepad2 className="w-3.5 h-3.5" />
                  Save Game Config
                </button>
                <button
                  onClick={() => {
                    setUnsavedGuard(null);
                    setExportOpen(true);
                  }}
                  className="py-2 px-3 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-[2px] flex items-center justify-center gap-1.5"
                >
                  <Rocket className="w-3.5 h-3.5" />
                  Export Video
                </button>
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  onClick={() => setUnsavedGuard(null)}
                  className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-[2px]"
                >
                  Keep Editing
                </button>
                <button
                  onClick={() => void handleConfirmUnsavedAction()}
                  className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-500 text-white font-semibold rounded-[2px]"
                >
                  {unsavedGuard.kind === "close" ? "Exit Without Saving" : "Discard & Open Clip"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modals */}
      <PresetsModal
        isOpen={presetsOpen}
        initialTab={presetsInitialTab}
        onClose={() => setPresetsOpen(false)}
        onSavedConfig={() => setHasUnsavedEdits(false)}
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
        onExportSuccess={() => setHasUnsavedEdits(false)}
        defaultExportDir={appSettings.lastExportDir}
        onChangeDefaultExportDir={(dir) => updateAppSettings({ lastExportDir: dir })}
        media={media}
        encoder={encoder}
        outWidth={outWidth}
        outHeight={outHeight}
        trimIn={trimIn}
        trimOut={trimOut}
        cuts={cuts}
        baseTransform={baseTransform}
        overlays={overlays}
        images={images}
        texts={texts}
        audioTracks={audioTracks}
        masterGain={masterGain}
        mixdownAudio={mixdownAudio}
      />

      {/* Toast Notification */}
      {statusToast && (
        <div className="fixed bottom-36 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-[2px] bg-slate-900/95 border border-slate-700 text-xs font-medium text-slate-200 shadow-xl pointer-events-none">
          {statusToast}
        </div>
      )}
    </div>
  );
}

export default App;
