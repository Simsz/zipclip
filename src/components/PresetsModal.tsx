import React, { useEffect, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  Check,
  Copy,
  Download,
  FileUp,
  Gamepad2,
  Save,
  Search,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import {
  decodeShareCode,
  deleteGameConfig,
  encodeShareCode,
  exportConfigFile,
  importConfigFile,
  saveGameConfig,
} from "../api/tauri";
import type { BaseTransform, GameConfig, VideoOverlayConfig } from "../types/project";

interface PresetsModalProps {
  isOpen: boolean;
  initialTab?: "library" | "save" | "import";
  onClose: () => void;
  onSavedConfig?: () => void;
  configs: GameConfig[];
  onRefreshConfigs: () => Promise<void>;
  onApplyConfig: (cfg: GameConfig) => void;
  currentOverlays: VideoOverlayConfig[];
  currentOutWidth: number;
  currentOutHeight: number;
  currentBaseTransform: BaseTransform;
}

export const PresetsModal: React.FC<PresetsModalProps> = ({
  isOpen,
  initialTab = "library",
  onClose,
  onSavedConfig,
  configs,
  onRefreshConfigs,
  onApplyConfig,
  currentOverlays,
  currentOutWidth,
  currentOutHeight,
  currentBaseTransform,
}) => {
  const [tab, setTab] = useState<"library" | "save" | "import">(initialTab);
  const [search, setSearch] = useState("");
  const [gameName, setGameName] = useState("Deadlock");
  const [presetName, setPresetName] = useState("HUD Zoom Setup");
  const [includeCanvas, setIncludeCanvas] = useState(true);
  const [shareCodeText, setShareCodeText] = useState("");
  const [decodedPreview, setDecodedPreview] = useState<GameConfig | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
      setErrorMsg(null);
    }
  }, [isOpen, initialTab]);

  if (!isOpen) return null;

  const filtered = configs.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.game.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
    );
  });

  const handleSaveNew = async () => {
    setErrorMsg(null);
    if (!gameName.trim() || !presetName.trim()) {
      setErrorMsg("Enter both a Game name and Preset name.");
      return;
    }
    try {
      const cfg: GameConfig = {
        version: 1,
        id: crypto.randomUUID(),
        name: presetName.trim(),
        game: gameName.trim(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        canvasPreset: includeCanvas
          ? {
              outWidth: currentOutWidth,
              outHeight: currentOutHeight,
              baseTransform: { ...currentBaseTransform },
            }
          : null,
        overlays: currentOverlays.map((o) => ({
          ...o,
          sourceCrop: { ...o.sourceCrop },
          dest: { ...o.dest },
        })),
      };
      await saveGameConfig(cfg);
      await onRefreshConfigs();
      onSavedConfig?.();
      setTab("library");
    } catch (e) {
      setErrorMsg(String(e));
    }
  };

  const handleCopyCode = async (cfg: GameConfig) => {
    const code = await encodeShareCode(cfg);
    await navigator.clipboard.writeText(code);
    setCopiedId(cfg.id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleExportJson = async (cfg: GameConfig) => {
    const path = await saveDialog({
      defaultPath: `${cfg.game}_${cfg.name}.json`.replace(/\s+/g, "_"),
      filters: [{ name: "ZippyClip Config", extensions: ["json"] }],
    });
    if (path) {
      await exportConfigFile(cfg, path);
    }
  };

  const handleDecodeInput = async (val: string) => {
    setShareCodeText(val);
    setErrorMsg(null);
    if (!val.trim()) {
      setDecodedPreview(null);
      return;
    }
    try {
      const cfg = await decodeShareCode(val);
      setDecodedPreview(cfg);
    } catch (e) {
      setDecodedPreview(null);
      setErrorMsg(String(e));
    }
  };

  const handleImportFile = async () => {
    setErrorMsg(null);
    const path = await openDialog({
      multiple: false,
      filters: [{ name: "ZippyClip Config", extensions: ["json"] }],
    });
    if (!path || Array.isArray(path)) return;
    try {
      const cfg = await importConfigFile(path);
      await saveGameConfig(cfg);
      await onRefreshConfigs();
      onApplyConfig(cfg);
      onClose();
    } catch (e) {
      setErrorMsg(String(e));
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Game Overlay Config Library"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-2xl bg-[#11151f] border border-slate-700 rounded-[2px] shadow-2xl overflow-hidden flex flex-col max-h-[82vh]">
        {/* Header */}
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0d1018] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Gamepad2 className="w-4 h-4 text-violet-400" />
            <h3 className="text-sm font-bold uppercase tracking-wider text-white">
              Game Overlay Config Library
            </h3>
          </div>
          <button
            onClick={onClose}
            aria-label="Close config library"
            className="p-1 hover:bg-slate-800 text-slate-400 hover:text-white rounded-[2px]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sub-tabs */}
        <div className="flex border-b border-slate-800 bg-[#0d1018] px-4 gap-2">
          {(
            [
              { id: "library", label: `Saved Library (${configs.length})` },
              { id: "save", label: "Save Current Layout" },
              { id: "import", label: "Import Code / File" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setErrorMsg(null);
                setTab(t.id);
              }}
              className={`py-2.5 px-3 text-xs font-semibold border-b-2 transition-colors ${
                tab === t.id
                  ? "border-violet-500 text-white"
                  : "border-transparent text-slate-400 hover:text-slate-200"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {errorMsg && (
            <div className="p-2.5 rounded-[2px] bg-rose-500/15 border border-rose-500/40 text-xs text-rose-300">
              {errorMsg}
            </div>
          )}

          {tab === "library" && (
            <>
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter by game (e.g. Deadlock, Valorant, CS2)..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-[2px] pl-9 pr-3 py-2 text-xs text-white focus:outline-none focus:border-violet-500"
                />
              </div>

              {filtered.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400 border border-dashed border-slate-800 rounded-[2px]">
                  No saved game configs yet. Set up your HUD zoom overlays (like Deadlock healthbar), then click{" "}
                  <strong className="text-slate-200">Save Current Layout</strong>!
                </div>
              ) : (
                <div className="space-y-2.5">
                  {filtered.map((cfg) => (
                    <div
                      key={cfg.id}
                      className="p-3.5 rounded-[2px] bg-slate-900/80 border border-slate-800 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-[2px] bg-violet-500/20 text-violet-300 text-[11px] font-bold uppercase">
                            {cfg.game}
                          </span>
                          <span className="text-sm font-semibold text-white truncate">
                            {cfg.name}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1 flex flex-wrap gap-1.5">
                          <span>{cfg.overlays.length} overlays</span>
                          {cfg.overlays.map((o) => (
                            <span
                              key={o.id}
                              className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 text-slate-300 text-[11px]"
                            >
                              {o.name}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => {
                            onApplyConfig(cfg);
                            onClose();
                          }}
                          className="px-3 py-1.5 rounded-[2px] bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
                        >
                          Load
                        </button>
                        <button
                          onClick={() => handleCopyCode(cfg)}
                          title="Copy ZC1 share code to clipboard"
                          aria-label={`Copy share code for ${cfg.name}`}
                          className="p-1.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-slate-200"
                        >
                          {copiedId === cfg.id ? (
                            <Check className="w-4 h-4 text-emerald-400" />
                          ) : (
                            <Share2 className="w-4 h-4" />
                          )}
                        </button>
                        <button
                          onClick={() => handleExportJson(cfg)}
                          title="Export .json config file"
                          aria-label={`Export JSON for ${cfg.name}`}
                          className="p-1.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-slate-200"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                        <button
                          onClick={async () => {
                            await deleteGameConfig(cfg.id);
                            await onRefreshConfigs();
                          }}
                          title="Delete config"
                          aria-label={`Delete ${cfg.name}`}
                          className="p-1.5 rounded-[2px] bg-slate-800 hover:bg-rose-900/50 text-slate-400 hover:text-rose-300"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === "save" && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-300 block mb-1">
                    Game Title
                  </label>
                  <input
                    value={gameName}
                    onChange={(e) => setGameName(e.target.value)}
                    placeholder="e.g. Deadlock"
                    className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-300 block mb-1">
                    Config Name
                  </label>
                  <input
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                    placeholder="e.g. Healthbar + Souls Zoom"
                    className="w-full bg-slate-950 border border-slate-700 rounded-[2px] px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeCanvas}
                  onChange={(e) => setIncludeCanvas(e.target.checked)}
                  className="accent-violet-500"
                />
                Include output resolution ({currentOutWidth}×{currentOutHeight}) & base video stretch
              </label>

              <div className="p-3 rounded-[2px] bg-slate-900 border border-slate-800 text-xs text-slate-300">
                Will save <strong className="text-white">{currentOverlays.length}</strong>{" "}
                HUD zoom overlay(s) in exact inventory order, zoom crops, rotations, and names.
              </div>

              <button
                onClick={handleSaveNew}
                className="w-full py-2.5 rounded-[2px] bg-violet-600 hover:bg-violet-500 text-xs font-semibold text-white flex items-center justify-center gap-2"
              >
                <Save className="w-4 h-4" />
                Save Game Config Locally
              </button>
            </div>
          )}

          {tab === "import" && (
            <div className="space-y-4">
              <div>
                <label className="text-xs text-slate-300 block mb-1.5">
                  Paste Share Code (`ZC1:...`)
                </label>
                <textarea
                  rows={4}
                  value={shareCodeText}
                  onChange={(e) => handleDecodeInput(e.target.value)}
                  placeholder="ZC1:eJw..."
                  className="w-full bg-slate-950 border border-slate-700 rounded-[2px] p-3 font-mono text-xs text-slate-200 focus:outline-none focus:border-violet-500"
                />
              </div>

              {decodedPreview && (
                <div className="p-3 rounded-[2px] bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between">
                  <div className="text-xs">
                    <div className="font-semibold text-emerald-300">
                      [{decodedPreview.game}] {decodedPreview.name}
                    </div>
                    <div className="text-slate-300 text-[11px]">
                      {decodedPreview.overlays.length} overlay(s):{" "}
                      {decodedPreview.overlays.map((o) => o.name).join(", ")}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={async () => {
                        await saveGameConfig(decodedPreview);
                        await onRefreshConfigs();
                        onApplyConfig(decodedPreview);
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-[2px] bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      Save & Apply
                    </button>
                  </div>
                </div>
              )}

              <div className="pt-2 border-t border-slate-800 flex items-center justify-between">
                <span className="text-xs text-slate-300">
                  Or import a shared `.json` config file:
                </span>
                <button
                  onClick={handleImportFile}
                  className="px-3 py-2 rounded-[2px] bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white flex items-center gap-1.5"
                >
                  <FileUp className="w-4 h-4 text-violet-400" />
                  Import .json File
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
