export interface DecodedFrame {
  bitmap: ImageBitmap;
  startSec: number;
  endSec: number;
}

export interface AnimatedImageEntry {
  status: "loading" | "ready" | "static";
  frameCount: number;
  totalDurationSec: number;
  frames: DecodedFrame[];
  promises: Promise<void>[];
}

export type AnimatedFrameLookup =
  | { status: "loading" }
  | { status: "static" }
  | { status: "done" }
  | { status: "frame"; bitmap: ImageBitmap };

interface ImageDecoderTrack {
  animated: boolean;
  frameCount: number;
}

interface ImageDecoderInstance {
  tracks: {
    ready: Promise<void>;
    selectedTrack?: ImageDecoderTrack | null;
  };
  decode(options?: { frameIndex?: number }): Promise<{ image: VideoFrame }>;
  close(): void;
}

interface ImageDecoderConstructor {
  new (init: { data: ArrayBuffer | ArrayBufferView; type: string }): ImageDecoderInstance;
  isTypeSupported?(type: string): Promise<boolean>;
}

const cache = new Map<string, AnimatedImageEntry>();
const listeners = new Map<string, Set<() => void>>();

function getImageDecoderCtor(): ImageDecoderConstructor | null {
  const g = globalThis as unknown as { ImageDecoder?: ImageDecoderConstructor };
  return typeof g.ImageDecoder === "function" ? g.ImageDecoder : null;
}

function parseDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array<ArrayBuffer> } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const binary = atob(match[2]);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { mime, bytes };
}

function notifyListeners(dataUrl: string) {
  const set = listeners.get(dataUrl);
  if (!set) return;
  listeners.delete(dataUrl);
  for (const cb of set) {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  }
}

function disposeEntryFrames(entry: AnimatedImageEntry) {
  for (const f of entry.frames) {
    try {
      f.bitmap.close();
    } catch {
      // ignore
    }
  }
  entry.frames = [];
}

async function decodeEntry(dataUrl: string, entry: AnimatedImageEntry): Promise<void> {
  const DecoderCtor = getImageDecoderCtor();
  const parsed = parseDataUrl(dataUrl);
  if (!DecoderCtor || !parsed) {
    entry.status = "static";
    entry.frameCount = 1;
    entry.totalDurationSec = 0;
    notifyListeners(dataUrl);
    return;
  }

  let decoder: ImageDecoderInstance | null = null;
  try {
    if (DecoderCtor.isTypeSupported) {
      const supported = await DecoderCtor.isTypeSupported(parsed.mime);
      if (!supported) {
        entry.status = "static";
        entry.frameCount = 1;
        entry.totalDurationSec = 0;
        notifyListeners(dataUrl);
        return;
      }
    }

    decoder = new DecoderCtor({
      data: parsed.bytes,
      type: parsed.mime,
    });
    await decoder.tracks.ready;

    const track = decoder.tracks.selectedTrack;
    const rawCount = track?.frameCount ?? 1;
    const isAnimated = Boolean(track?.animated && rawCount > 1);
    if (!isAnimated) {
      entry.status = "static";
      entry.frameCount = 1;
      entry.totalDurationSec = 0;
      notifyListeners(dataUrl);
      return;
    }

    const maxFrames = Math.min(rawCount, 480);
    const decodedFrames: DecodedFrame[] = [];
    let cursorSec = 0;

    for (let i = 0; i < maxFrames; i++) {
      const result = await decoder.decode({ frameIndex: i });
      const vf = result.image;
      try {
        const durUs = vf.duration && vf.duration > 0 ? vf.duration : 100_000;
        // Browsers clamp <=10ms GIF delays to 100ms; match standard playback feel while preserving valid durations >= 20ms.
        const durSec = (durUs < 20_000 ? 100_000 : durUs) / 1_000_000;
        const bitmap = await createImageBitmap(vf);
        decodedFrames.push({
          bitmap,
          startSec: cursorSec,
          endSec: cursorSec + durSec,
        });
        cursorSec += durSec;
      } finally {
        vf.close();
      }
    }

    if (decodedFrames.length <= 1) {
      for (const f of decodedFrames) f.bitmap.close();
      entry.status = "static";
      entry.frameCount = 1;
      entry.totalDurationSec = 0;
    } else {
      disposeEntryFrames(entry);
      entry.frames = decodedFrames;
      entry.frameCount = decodedFrames.length;
      entry.totalDurationSec = cursorSec;
      entry.status = "ready";
    }
  } catch {
    entry.status = "static";
    entry.frameCount = 1;
    entry.totalDurationSec = 0;
  } finally {
    try {
      decoder?.close();
    } catch {
      // ignore
    }
    notifyListeners(dataUrl);
  }
}

function ensureEntry(dataUrl: string, onLoaded?: () => void): AnimatedImageEntry {
  let entry = cache.get(dataUrl);
  if (!entry) {
    entry = {
      status: "loading",
      frameCount: 1,
      totalDurationSec: 0,
      frames: [],
      promises: [],
    };
    cache.set(dataUrl, entry);
    const p = decodeEntry(dataUrl, entry);
    entry.promises.push(p);
  }
  if (entry.status === "loading" && onLoaded) {
    let set = listeners.get(dataUrl);
    if (!set) {
      set = new Set();
      listeners.set(dataUrl, set);
    }
    set.add(onLoaded);
  }
  return entry;
}

export async function probeAnimatedImage(dataUrl: string): Promise<{
  isAnimated: boolean;
  frameCount: number;
  durationSec: number;
}> {
  const entry = ensureEntry(dataUrl);
  if (entry.status === "loading" && entry.promises.length > 0) {
    await Promise.all(entry.promises);
  }
  return {
    isAnimated: entry.status === "ready" && entry.frameCount > 1,
    frameCount: entry.frameCount,
    durationSec: entry.totalDurationSec,
  };
}

export function getAnimatedFrameAtTime(
  dataUrl: string,
  localElapsedSec: number,
  loop: boolean,
  onLoaded?: () => void
): AnimatedFrameLookup {
  const entry = ensureEntry(dataUrl, onLoaded);
  if (entry.status === "loading") {
    return { status: "loading" };
  }
  if (entry.status === "static" || entry.frames.length === 0 || entry.totalDurationSec <= 0) {
    return { status: "static" };
  }

  const elapsed = Math.max(0, localElapsedSec);
  if (!loop && elapsed >= entry.totalDurationSec) {
    return { status: "done" };
  }

  const t = loop
    ? ((elapsed % entry.totalDurationSec) + entry.totalDurationSec) % entry.totalDurationSec
    : Math.min(elapsed, Math.max(0, entry.totalDurationSec - 1e-4));

  // Binary search frame containing t
  const frames = entry.frames;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].endSec <= t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return { status: "frame", bitmap: frames[lo].bitmap };
}
