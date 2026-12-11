import type { AudioTrackState } from "../types/project";

interface TrackNodes {
  index: number;
  audioEl: HTMLAudioElement | null;
  gainNode: GainNode;
  analyser: AnalyserNode;
  dataArray: Uint8Array;
}

export class AudioMixerEngine {
  private ctx: AudioContext | null = null;
  private masterGainNode: GainNode | null = null;
  private videoSource: MediaElementAudioSourceNode | null = null;
  private boundVideoEl: HTMLVideoElement | null = null;
  private tracks: Map<number, TrackNodes> = new Map();
  private multiTrackMode = false;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.masterGainNode = this.ctx.createGain();
      this.masterGainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  setup(videoEl: HTMLVideoElement, trackStates: AudioTrackState[]) {
    this.teardownTracks();
    if (trackStates.length === 0) {
      this.multiTrackMode = false;
      videoEl.muted = false;
      return;
    }

    const ctx = this.ensureContext();
    const master = this.masterGainNode!;

    const singleVideoTrack =
      trackStates.length === 1 && trackStates[0].useVideoElement;

    if (singleVideoTrack) {
      this.multiTrackMode = false;
      videoEl.muted = false;
      if (this.boundVideoEl !== videoEl) {
        this.videoSource = ctx.createMediaElementSource(videoEl);
        this.boundVideoEl = videoEl;
      }
      const gainNode = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      if (this.videoSource) {
        this.videoSource.disconnect();
        this.videoSource.connect(gainNode);
      }
      gainNode.connect(analyser);
      analyser.connect(master);

      this.tracks.set(trackStates[0].info.index, {
        index: trackStates[0].info.index,
        audioEl: null,
        gainNode,
        analyser,
        dataArray: new Uint8Array(analyser.frequencyBinCount),
      });
    } else {
      // Multi-track or demuxed mode: mute video element audio, drive synchronized <audio> elements
      this.multiTrackMode = true;
      videoEl.muted = true;

      for (const ts of trackStates) {
        if (!ts.streamUrl) continue;
        const audioEl = new Audio();
        audioEl.crossOrigin = "anonymous";
        audioEl.preload = "auto";
        audioEl.src = ts.streamUrl;

        const srcNode = ctx.createMediaElementSource(audioEl);
        const gainNode = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;

        srcNode.connect(gainNode);
        gainNode.connect(analyser);
        analyser.connect(master);

        this.tracks.set(ts.info.index, {
          index: ts.info.index,
          audioEl,
          gainNode,
          analyser,
          dataArray: new Uint8Array(analyser.frequencyBinCount),
        });
      }
    }

    this.applyMix(trackStates, 1.0);
  }

  applyMix(trackStates: AudioTrackState[], masterGain: number) {
    if (this.masterGainNode && this.ctx) {
      this.masterGainNode.gain.setValueAtTime(masterGain, this.ctx.currentTime);
    }
    const anySolo = trackStates.some((t) => t.solo && t.enabled && !t.muted);
    for (const ts of trackStates) {
      const node = this.tracks.get(ts.info.index);
      if (!node || !this.ctx) continue;
      const audible =
        ts.enabled && !ts.muted && (!anySolo || ts.solo);
      const effectiveGain = audible ? ts.gain : 0;
      node.gainNode.gain.setValueAtTime(effectiveGain, this.ctx.currentTime);
    }
  }

  syncPlayback(videoEl: HTMLVideoElement) {
    if (!this.multiTrackMode) return;
    const vTime = videoEl.currentTime;
    const isPlaying = !videoEl.paused && !videoEl.ended;
    const rate = videoEl.playbackRate;

    for (const node of this.tracks.values()) {
      const el = node.audioEl;
      if (!el) continue;
      if (Math.abs(el.playbackRate - rate) > 0.01) {
        el.playbackRate = rate;
      }
      if (Math.abs(el.currentTime - vTime) > 0.045) {
        if (el.readyState >= 1) {
          el.currentTime = vTime;
        }
      }
      if (isPlaying && el.paused) {
        void this.ensureContext();
        void el.play().catch(() => {});
      } else if (!isPlaying && !el.paused) {
        el.pause();
      }
    }
  }

  seekAll(timeSec: number) {
    if (!this.multiTrackMode) return;
    for (const node of this.tracks.values()) {
      if (node.audioEl && node.audioEl.readyState >= 1) {
        node.audioEl.currentTime = timeSec;
      }
    }
  }

  getTrackLevels(): Record<number, number> {
    const levels: Record<number, number> = {};
    for (const [idx, node] of this.tracks.entries()) {
      node.analyser.getByteTimeDomainData(node.dataArray as Uint8Array<ArrayBuffer>);
      let peak = 0;
      for (let i = 0; i < node.dataArray.length; i++) {
        const v = Math.abs(node.dataArray[i] - 128) / 128;
        if (v > peak) peak = v;
      }
      levels[idx] = Math.min(1, peak * 1.6);
    }
    return levels;
  }

  private teardownTracks() {
    for (const node of this.tracks.values()) {
      if (node.audioEl) {
        node.audioEl.pause();
        node.audioEl.src = "";
      }
      node.gainNode.disconnect();
      node.analyser.disconnect();
    }
    this.tracks.clear();
  }

  dispose() {
    this.teardownTracks();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
