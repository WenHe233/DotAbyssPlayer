import type {
  AudioSettings,
  AudioStateSnapshot,
  BgmLoopMeta,
  BgvTrackSnapshot,
  SeLoopTrackSnapshot,
} from '../types/contracts';

const STORAGE_KEY = 'dotabyss_audio_settings_v2';

const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  masterVolume: 0.85,
  bgmVolume: 0.7,
  seVolume: 0.8,
  voiceVolume: 1.0,
  muted: false,
  autoWaitVoice: true,
};

interface ActiveSeTrack {
  id: string;
  cue: string;
  url: string;
  volume: number;
  loop: boolean;
  token: number;
  source: AudioBufferSourceNode | null;
  gain: GainNode | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveBgvTrack {
  tag: string;
  cue: string;
  url: string;
  baseVolume: number;
  isVoiceHighlight: boolean;
  effectiveVolume: number;
  token: number;
  source: AudioBufferSourceNode | null;
  gain: GainNode | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
}

export interface VoicePlaybackProgress {
  playing: boolean;
  lipLevel: number;
  elapsedSec: number;
  durationSec: number;
  remainingSec: number | null;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private bgmGain: GainNode | null = null;
  private seGain: GainNode | null = null;
  private bgvGain: GainNode | null = null;
  private voiceGain: GainNode | null = null;
  private voiceAnalyser: AnalyserNode | null = null;
  private analyserTimeData: Uint8Array<ArrayBuffer> | null = null;
  private analyserFreqData: Uint8Array<ArrayBuffer> | null = null;

  private settings: AudioSettings;
  private bufferCache = new Map<string, Promise<AudioBuffer>>();
  private nextTrackToken = 1;

  private activeBgmUrl: string | null = null;
  private activeBgmKey: string | null = null;
  private activeBgmSource: AudioBufferSourceNode | null = null;
  private activeBgmTrackGain: GainNode | null = null;
  private bgmPausedAt = 0;
  private bgmStartedAt = 0;
  private bgmLoopMeta: BgmLoopMeta | null = null;
  private bgmIsPaused = false;
  private bgmVolumeScale = 1.0;

  private seVolumeScale = 1.0;
  private activeSe = new Map<string, ActiveSeTrack>();
  private activeBgv = new Map<string, ActiveBgvTrack>();

  private activeVoiceSource: AudioBufferSourceNode | null = null;
  private activeVoiceUrl: string | null = null;
  private voicePlaying = false;
  private voiceStartedAt = 0;
  private voiceDurationSec = 0;
  private smoothedLipLevel = 0;
  private previewVoiceSource: AudioBufferSourceNode | null = null;

  constructor() {
    this.settings = this.loadPersistedSettings();
  }

  private loadPersistedSettings(): AudioSettings {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_AUDIO_SETTINGS };
    }
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_AUDIO_SETTINGS };
      const parsed = JSON.parse(raw) as Partial<AudioSettings>;
      return {
        masterVolume: this.clamp01(parsed.masterVolume ?? DEFAULT_AUDIO_SETTINGS.masterVolume),
        bgmVolume: this.clamp01(parsed.bgmVolume ?? DEFAULT_AUDIO_SETTINGS.bgmVolume),
        seVolume: this.clamp01(parsed.seVolume ?? DEFAULT_AUDIO_SETTINGS.seVolume),
        voiceVolume: this.clamp01(parsed.voiceVolume ?? DEFAULT_AUDIO_SETTINGS.voiceVolume),
        muted: Boolean(parsed.muted ?? DEFAULT_AUDIO_SETTINGS.muted),
        autoWaitVoice: Boolean(parsed.autoWaitVoice ?? DEFAULT_AUDIO_SETTINGS.autoWaitVoice),
      };
    } catch {
      return { ...DEFAULT_AUDIO_SETTINGS };
    }
  }

  private persistSettings(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // Ignore storage quota errors
    }
  }

  private clamp01(v: number): number {
    if (!Number.isFinite(v)) return 1;
    return Math.max(0, Math.min(1, v));
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    try {
      const ctx = new AudioCtx();
      const master = ctx.createGain();
      const bgm = ctx.createGain();
      const se = ctx.createGain();
      const bgv = ctx.createGain();
      const voice = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.45;

      bgm.connect(master);
      se.connect(master);
      // BGV scales with voiceVolume but bypasses voiceAnalyser so breathing loops never pollute main lip-sync
      bgv.connect(master);
      voice.connect(analyser);
      analyser.connect(master);
      master.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = master;
      this.bgmGain = bgm;
      this.seGain = se;
      this.bgvGain = bgv;
      this.voiceGain = voice;
      this.voiceAnalyser = analyser;
      this.analyserTimeData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      this.analyserFreqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this.applyGainValues();
      return ctx;
    } catch {
      return null;
    }
  }

  private applyGainValues(): void {
    if (!this.ctx || !this.masterGain || !this.bgmGain || !this.seGain || !this.voiceGain) return;
    const now = this.ctx.currentTime;
    const master = this.settings.muted ? 0 : this.settings.masterVolume;
    this.masterGain.gain.setTargetAtTime(master, now, 0.015);
    this.bgmGain.gain.setTargetAtTime(this.settings.bgmVolume * this.bgmVolumeScale, now, 0.015);
    this.seGain.gain.setTargetAtTime(this.settings.seVolume * this.seVolumeScale, now, 0.015);
    if (this.bgvGain) {
      this.bgvGain.gain.setTargetAtTime(this.settings.voiceVolume, now, 0.015);
    }
    this.voiceGain.gain.setTargetAtTime(this.settings.voiceVolume, now, 0.015);
  }

  public getSettings(): AudioSettings {
    return { ...this.settings };
  }

  public setSettings(patch: Partial<AudioSettings>): AudioSettings {
    this.settings = {
      masterVolume:
        patch.masterVolume !== undefined ? this.clamp01(patch.masterVolume) : this.settings.masterVolume,
      bgmVolume: patch.bgmVolume !== undefined ? this.clamp01(patch.bgmVolume) : this.settings.bgmVolume,
      seVolume: patch.seVolume !== undefined ? this.clamp01(patch.seVolume) : this.settings.seVolume,
      voiceVolume:
        patch.voiceVolume !== undefined ? this.clamp01(patch.voiceVolume) : this.settings.voiceVolume,
      muted: patch.muted !== undefined ? Boolean(patch.muted) : this.settings.muted,
      autoWaitVoice:
        patch.autoWaitVoice !== undefined ? Boolean(patch.autoWaitVoice) : this.settings.autoWaitVoice,
    };
    this.persistSettings();
    this.applyGainValues();
    return this.getSettings();
  }

  private async loadBuffer(url: string): Promise<AudioBuffer | null> {
    const ctx = this.ensureContext();
    if (!ctx || !url) return null;
    let pending = this.bufferCache.get(url);
    if (!pending) {
      pending = fetch(url)
        .then((res) => {
          if (!res.ok) throw new Error(`Audio HTTP ${res.status}: ${url}`);
          return res.arrayBuffer();
        })
        .then((buf) => ctx.decodeAudioData(buf));
      this.bufferCache.set(url, pending);
    }
    try {
      return await pending;
    } catch {
      this.bufferCache.delete(url);
      return null;
    }
  }

  // ============================================================================
  // BGM Channel
  // ============================================================================

  public getActiveBgmKey(): string | null {
    return this.activeBgmKey;
  }

  public async playBgm(
    key: string,
    metaOrUrl: BgmLoopMeta | string,
    fadeTimeSec = 0.4,
    volumeScale = 1.0
  ): Promise<void> {
    const meta: BgmLoopMeta = typeof metaOrUrl === 'string' ? { url: metaOrUrl } : metaOrUrl;
    if (
      this.activeBgmKey === key &&
      this.activeBgmUrl === meta.url &&
      (this.activeBgmSource || !this.ctx) &&
      !this.bgmIsPaused
    ) {
      this.setBgmScriptVolume(volumeScale, fadeTimeSec);
      return;
    }

    const ctx = this.ensureContext();
    this.activeBgmKey = key;
    this.activeBgmUrl = meta.url;
    this.bgmLoopMeta = meta;
    this.bgmIsPaused = false;
    this.bgmVolumeScale = this.clamp01(volumeScale);
    if (!ctx || !this.bgmGain) return;

    const buffer = await this.loadBuffer(meta.url);
    if (!buffer || this.activeBgmUrl !== meta.url) return;

    this.fadeOutAndStopBgmNode(fadeTimeSec);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;

    const sr = meta.sampleRate || buffer.sampleRate;
    const loopStart =
      meta.loopStartSec !== undefined
        ? meta.loopStartSec
        : meta.loopStartSample !== undefined && sr > 0
          ? meta.loopStartSample / sr
          : 0;
    const loopEnd =
      meta.loopEndSec !== undefined
        ? meta.loopEndSec
        : meta.loopEndSample !== undefined && sr > 0
          ? meta.loopEndSample / sr
          : buffer.duration;

    if (loopEnd > loopStart && loopEnd <= buffer.duration + 0.05) {
      source.loopStart = Math.max(0, loopStart);
      source.loopEnd = Math.min(buffer.duration, loopEnd);
    }

    const trackGain = ctx.createGain();
    const now = ctx.currentTime;
    if (fadeTimeSec > 0.01) {
      trackGain.gain.setValueAtTime(0, now);
      trackGain.gain.linearRampToValueAtTime(1, now + fadeTimeSec);
    } else {
      trackGain.gain.setValueAtTime(1, now);
    }

    source.connect(trackGain);
    trackGain.connect(this.bgmGain);
    this.applyGainValues();
    source.start(0);

    this.activeBgmSource = source;
    this.activeBgmTrackGain = trackGain;
    this.bgmStartedAt = now;
    this.bgmPausedAt = 0;
  }

  private fadeOutAndStopBgmNode(fadeTimeSec: number): void {
    const prevSource = this.activeBgmSource;
    const prevGain = this.activeBgmTrackGain;
    this.activeBgmSource = null;
    this.activeBgmTrackGain = null;
    if (!prevSource || !this.ctx) return;

    const now = this.ctx.currentTime;
    if (prevGain && fadeTimeSec > 0.01) {
      try {
        prevGain.gain.cancelScheduledValues(now);
        prevGain.gain.setValueAtTime(prevGain.gain.value, now);
        prevGain.gain.linearRampToValueAtTime(0, now + fadeTimeSec);
        prevSource.stop(now + fadeTimeSec + 0.02);
      } catch {
        try {
          prevSource.stop();
        } catch {}
      }
    } else {
      try {
        prevSource.stop();
      } catch {}
    }
  }

  public stopBgm(fadeTimeSec = 0.3): void {
    this.activeBgmKey = null;
    this.activeBgmUrl = null;
    this.bgmLoopMeta = null;
    this.bgmIsPaused = false;
    this.fadeOutAndStopBgmNode(fadeTimeSec);
  }

  public pauseBgm(fadeTimeSec = 0.2): void {
    this.bgmIsPaused = true;
    if (!this.ctx || !this.activeBgmSource) return;
    this.bgmPausedAt = Math.max(0, this.ctx.currentTime - this.bgmStartedAt);
    this.fadeOutAndStopBgmNode(fadeTimeSec);
  }

  public async resumeBgm(fadeTimeSec = 0.2): Promise<void> {
    if (!this.bgmIsPaused || !this.activeBgmKey || !this.bgmLoopMeta) return;
    this.bgmIsPaused = false;
    const ctx = this.ensureContext();
    if (!ctx || !this.bgmGain) return;
    const buffer = await this.loadBuffer(this.bgmLoopMeta.url);
    if (!buffer) return;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const offset = this.bgmPausedAt % Math.max(0.01, buffer.duration);

    const trackGain = ctx.createGain();
    const now = ctx.currentTime;
    if (fadeTimeSec > 0.01) {
      trackGain.gain.setValueAtTime(0, now);
      trackGain.gain.linearRampToValueAtTime(1, now + fadeTimeSec);
    } else {
      trackGain.gain.setValueAtTime(1, now);
    }
    source.connect(trackGain);
    trackGain.connect(this.bgmGain);
    source.start(0, offset);

    this.activeBgmSource = source;
    this.activeBgmTrackGain = trackGain;
    this.bgmStartedAt = now - offset;
  }

  public setBgmScriptVolume(scale: number, fadeTimeSec = 0.2): void {
    this.bgmVolumeScale = this.clamp01(scale);
    if (!this.ctx || !this.bgmGain) return;
    const now = this.ctx.currentTime;
    const target = this.settings.bgmVolume * this.bgmVolumeScale;
    if (fadeTimeSec > 0.01) {
      this.bgmGain.gain.cancelScheduledValues(now);
      this.bgmGain.gain.setValueAtTime(this.bgmGain.gain.value, now);
      this.bgmGain.gain.linearRampToValueAtTime(target, now + fadeTimeSec);
    } else {
      this.bgmGain.gain.setValueAtTime(target, now);
    }
  }

  // ============================================================================
  // BGV Channel & Dual-Track Voice-Highlight Ducking (RVA 0x4E221F0 / 0x4EEAD80)
  // ============================================================================

  private computeBgvEffectiveVolume(track: { baseVolume: number; isVoiceHighlight: boolean }): number {
    // Disassembly-verified (`NovelCmdBGVPlay` RVA 0x4E221F0 + `StartVoiceHighlight` 0x4EB9AD0 / `EndVoiceHighlight` 0x4EB5AC0):
    // Tracks with arg4 === 'on' (`isVoiceHighlight = true`) register in `_voiceHighlightVolumes`:
    //   - Main dialogue Voice playing (`StartVoiceHighlight`): duck to 0.0 to prevent voice + moaning BGV overlap.
    //   - Main dialogue Voice stopped (`EndVoiceHighlight`): restore to `baseVolume`.
    // Tracks with arg4 omitted/'off' (`isVoiceHighlight = false`, e.g. ambient cloth/background breathing) stay at `baseVolume`.
    if (track.isVoiceHighlight && this.voicePlaying) {
      return 0.0;
    }
    return track.baseVolume;
  }

  private syncBgvHighlightDucking(rampSec = 0.07): void {
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const track of this.activeBgv.values()) {
      const target = this.computeBgvEffectiveVolume(track);
      track.effectiveVolume = target;
      if (this.ctx && track.gain) {
        try {
          track.gain.gain.cancelScheduledValues(now);
          track.gain.gain.setValueAtTime(track.gain.gain.value, now);
          if (rampSec > 0.005) {
            track.gain.gain.linearRampToValueAtTime(target, now + rampSec);
          } else {
            track.gain.gain.setValueAtTime(target, now);
          }
        } catch {}
      }
    }
  }

  public async playBgv(
    tag: string,
    cue: string,
    url: string,
    volume = 1.0,
    isVoiceHighlight = false,
    fadeInSec = 0
  ): Promise<void> {
    if (!url) return;
    const id = tag || `bgv_${cue || 'default'}`;
    if (this.activeBgv.has(id)) {
      this.stopBgv(id, 0.05);
    }

    const baseVolume = this.clamp01(volume);
    const token = this.nextTrackToken++;
    const initialEffective = this.computeBgvEffectiveVolume({ baseVolume, isVoiceHighlight });
    const entry: ActiveBgvTrack = {
      tag: id,
      cue: cue || id,
      url,
      baseVolume,
      isVoiceHighlight: Boolean(isVoiceHighlight),
      effectiveVolume: initialEffective,
      token,
      source: null,
      gain: null,
      stopTimer: null,
    };
    this.activeBgv.set(id, entry);

    const ctx = this.ensureContext();
    if (!ctx || !this.bgvGain) return;

    const buffer = await this.loadBuffer(url);
    const current = this.activeBgv.get(id);
    if (!buffer || !current || current.token !== token) return;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;

    const gain = ctx.createGain();
    const now = ctx.currentTime;
    const target = this.computeBgvEffectiveVolume(current);
    current.effectiveVolume = target;
    if (fadeInSec > 0.01 && target > 0) {
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(target, now + fadeInSec);
    } else {
      gain.gain.setValueAtTime(target, now);
    }

    source.connect(gain);
    gain.connect(this.bgvGain);
    current.source = source;
    current.gain = gain;
    source.onended = () => {
      const latest = this.activeBgv.get(id);
      if (latest && latest.token === token && latest.source === source) {
        this.activeBgv.delete(id);
      }
    };
    source.start(0);
  }

  public fadeBgv(tag: string, targetVol: number, fadeTimeSec = 0): void {
    const track = this.activeBgv.get(tag);
    if (!track) return;
    if (track.stopTimer) {
      clearTimeout(track.stopTimer);
      track.stopTimer = null;
    }

    const clamped = this.clamp01(targetVol);
    if (clamped <= 0.0001) {
      this.stopBgv(tag, fadeTimeSec);
      return;
    }

    track.baseVolume = clamped;
    const target = this.computeBgvEffectiveVolume(track);
    track.effectiveVolume = target;

    if (this.ctx && track.gain) {
      const now = this.ctx.currentTime;
      try {
        track.gain.gain.cancelScheduledValues(now);
        track.gain.gain.setValueAtTime(track.gain.gain.value, now);
        if (fadeTimeSec > 0.01) {
          track.gain.gain.linearRampToValueAtTime(target, now + fadeTimeSec);
        } else {
          track.gain.gain.setValueAtTime(target, now);
        }
      } catch {}
    }
  }

  public stopBgv(tag?: string, fadeTimeSec = 0.75): void {
    const targets =
      tag && tag.length > 0
        ? this.activeBgv.has(tag)
          ? [this.activeBgv.get(tag)!]
          : []
        : Array.from(this.activeBgv.values());

    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const item of targets) {
      if (item.stopTimer) {
        clearTimeout(item.stopTimer);
        item.stopTimer = null;
      }
      this.activeBgv.delete(item.tag);
      if (this.ctx && item.source) {
        try {
          if (item.gain && fadeTimeSec > 0.01) {
            item.gain.gain.cancelScheduledValues(now);
            item.gain.gain.setValueAtTime(item.gain.gain.value, now);
            item.gain.gain.linearRampToValueAtTime(0, now + fadeTimeSec);
            item.source.stop(now + fadeTimeSec + 0.02);
          } else {
            item.source.stop();
          }
        } catch {}
      }
    }
  }

  public getActiveBgvTracks(): Array<BgvTrackSnapshot & { effectiveVolume: number }> {
    return Array.from(this.activeBgv.values()).map((t) => ({
      tag: t.tag,
      cue: t.cue,
      url: t.url,
      baseVolume: t.baseVolume,
      isVoiceHighlight: t.isVoiceHighlight,
      effectiveVolume: t.effectiveVolume,
    }));
  }

  // ============================================================================
  // SE Channel (Per-Tag Isolation for seplay / sefade / sestop)
  // ============================================================================

  public async playSe(
    tag: string,
    url: string,
    loop = false,
    volume = 1.0,
    fadeInSec = 0,
    cue = ''
  ): Promise<void> {
    if (!url) return;
    const id = tag || `se_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (tag && this.activeSe.has(tag)) {
      this.stopSe(tag, 0.05);
    }

    const clampedVol = this.clamp01(volume);
    const token = this.nextTrackToken++;
    const entry: ActiveSeTrack = {
      id,
      cue: cue || tag || id,
      url,
      volume: clampedVol,
      loop: Boolean(loop),
      token,
      source: null,
      gain: null,
      stopTimer: null,
    };
    this.activeSe.set(id, entry);

    const ctx = this.ensureContext();
    if (!ctx || !this.seGain) return;

    const buffer = await this.loadBuffer(url);
    const current = this.activeSe.get(id);
    if (!buffer || !current || current.token !== token) return;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    if (fadeInSec > 0.01 && current.volume > 0) {
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(current.volume, now + fadeInSec);
    } else {
      gain.gain.setValueAtTime(current.volume, now);
    }
    source.connect(gain);
    gain.connect(this.seGain);
    current.source = source;
    current.gain = gain;
    source.onended = () => {
      const cur = this.activeSe.get(id);
      if (cur && cur.token === token && cur.source === source) {
        this.activeSe.delete(id);
      }
    };
    source.start(0);
  }

  public fadeSe(tag: string, targetVol: number, fadeTimeSec = 0): void {
    const item = this.activeSe.get(tag);
    if (!item) return;
    if (item.stopTimer) {
      clearTimeout(item.stopTimer);
      item.stopTimer = null;
    }

    const clamped = this.clamp01(targetVol);
    if (clamped <= 0.0001) {
      this.stopSe(tag, fadeTimeSec);
      return;
    }

    item.volume = clamped;
    if (this.ctx && item.gain) {
      const now = this.ctx.currentTime;
      try {
        item.gain.gain.cancelScheduledValues(now);
        item.gain.gain.setValueAtTime(item.gain.gain.value, now);
        if (fadeTimeSec > 0.01) {
          item.gain.gain.linearRampToValueAtTime(clamped, now + fadeTimeSec);
        } else {
          item.gain.gain.setValueAtTime(clamped, now);
        }
      } catch {}
    }
  }

  public stopSe(tag?: string, fadeTimeSec = 0.1): void {
    const targets =
      tag && tag.length > 0
        ? this.activeSe.has(tag)
          ? [this.activeSe.get(tag)!]
          : []
        : Array.from(this.activeSe.values());
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const item of targets) {
      if (item.stopTimer) {
        clearTimeout(item.stopTimer);
        item.stopTimer = null;
      }
      this.activeSe.delete(item.id);
      if (this.ctx && item.source) {
        try {
          if (item.gain && fadeTimeSec > 0.01) {
            item.gain.gain.cancelScheduledValues(now);
            item.gain.gain.setValueAtTime(item.gain.gain.value, now);
            item.gain.gain.linearRampToValueAtTime(0, now + fadeTimeSec);
            item.source.stop(now + fadeTimeSec + 0.02);
          } else {
            item.source.stop();
          }
        } catch {}
      }
    }
  }

  public adjustSeVolume(scale: number, fadeTimeSec = 0): void {
    this.seVolumeScale = this.clamp01(scale);
    if (!this.ctx || !this.seGain) return;
    const now = this.ctx.currentTime;
    const target = this.settings.seVolume * this.seVolumeScale;
    if (fadeTimeSec > 0.01) {
      this.seGain.gain.cancelScheduledValues(now);
      this.seGain.gain.setValueAtTime(this.seGain.gain.value, now);
      this.seGain.gain.linearRampToValueAtTime(target, now + fadeTimeSec);
    } else {
      this.seGain.gain.setValueAtTime(target, now);
    }
  }

  public getSeVolumeScale(): number {
    return this.seVolumeScale;
  }

  public getActiveSeTracks(): Array<SeLoopTrackSnapshot & { loop: boolean }> {
    return Array.from(this.activeSe.values()).map((s) => ({
      tag: s.id,
      cue: s.cue,
      url: s.url,
      volume: s.volume,
      loop: s.loop,
    }));
  }

  // ============================================================================
  // Main Voice Channel & Lip-Sync (NovelLipSyncUtility::GetVolume RVA 0x4DF8A70)
  // ============================================================================

  public async playVoice(url: string): Promise<void> {
    this.stopVoice();
    if (!url) return;
    this.activeVoiceUrl = url;
    this.voicePlaying = true;
    this.voiceDurationSec = 0;
    this.syncBgvHighlightDucking(0.07);

    const ctx = this.ensureContext();
    if (!ctx || !this.voiceGain) return;

    const buffer = await this.loadBuffer(url);
    if (!buffer || this.activeVoiceUrl !== url) {
      if (this.activeVoiceUrl === url) {
        this.activeVoiceUrl = null;
        this.voicePlaying = false;
        this.syncBgvHighlightDucking(0.07);
      }
      return;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.voiceGain);
    this.voicePlaying = true;
    this.voiceStartedAt = ctx.currentTime;
    this.voiceDurationSec = buffer.duration;
    this.syncBgvHighlightDucking(0.05);

    source.onended = () => {
      if (this.activeVoiceSource === source) {
        this.activeVoiceSource = null;
        this.activeVoiceUrl = null;
        this.voicePlaying = false;
        this.voiceDurationSec = 0;
        this.syncBgvHighlightDucking(0.07);
      }
    };
    this.activeVoiceSource = source;
    source.start(0);
  }

  public stopVoice(): void {
    const wasPlaying = this.voicePlaying;
    this.activeVoiceUrl = null;
    this.voicePlaying = false;
    this.voiceDurationSec = 0;
    this.smoothedLipLevel = 0;
    if (this.activeVoiceSource) {
      try {
        this.activeVoiceSource.stop();
      } catch {}
      this.activeVoiceSource = null;
    }
    if (wasPlaying) {
      this.syncBgvHighlightDucking(0.07);
    }
  }

  /**
   * Backlog voice replay — plays through voiceGain without disturbing BGM or ambient SE
   */
  public async replayVoice(url: string): Promise<void> {
    if (this.previewVoiceSource) {
      try {
        this.previewVoiceSource.stop();
      } catch {}
      this.previewVoiceSource = null;
    }
    this.stopVoice();
    const ctx = this.ensureContext();
    if (!ctx || !this.voiceGain || !url) return;
    const buffer = await this.loadBuffer(url);
    if (!buffer) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.voiceGain);
    source.onended = () => {
      if (this.previewVoiceSource === source) {
        this.previewVoiceSource = null;
      }
    };
    this.previewVoiceSource = source;
    source.start(0);
  }

  public isVoicePlaying(): boolean {
    return this.voicePlaying;
  }

  public getVoiceRemainingSec(): number | null {
    if (!this.voicePlaying) return null;
    if (!this.ctx || this.voiceDurationSec <= 0) return null;
    const elapsed = Math.max(0, this.ctx.currentTime - this.voiceStartedAt);
    return Math.max(0, this.voiceDurationSec - elapsed);
  }

  public getVoicePlaybackState(): VoicePlaybackProgress {
    const lipLevel = this.getVoiceLipLevel();
    if (!this.voicePlaying || !this.ctx || this.voiceDurationSec <= 0) {
      return {
        playing: this.voicePlaying,
        lipLevel,
        elapsedSec: 0,
        durationSec: this.voiceDurationSec,
        remainingSec: null,
      };
    }
    const elapsedSec = Math.max(0, this.ctx.currentTime - this.voiceStartedAt);
    const remainingSec = Math.max(0, this.voiceDurationSec - elapsedSec);
    return {
      playing: true,
      lipLevel,
      elapsedSec,
      durationSec: this.voiceDurationSec,
      remainingSec,
    };
  }

  /**
   * Real-time [0..1] mouth opening level matching `NovelLipSyncUtility::GetVolume` (RVA 0x4DF8A70):
   * frequency-weighted bands (`100-300Hz * 1 + 300-1000Hz * 10 + 1000-2500Hz * 100`) with `0.45` smoothing.
   */
  public getVoiceLipLevel(): number {
    if (!this.voicePlaying || !this.voiceAnalyser) {
      this.smoothedLipLevel *= 0.45;
      if (this.smoothedLipLevel < 0.002) this.smoothedLipLevel = 0;
      return this.smoothedLipLevel;
    }

    let rawLevel = 0;
    if (this.analyserFreqData && this.ctx) {
      this.voiceAnalyser.getByteFrequencyData(this.analyserFreqData);
      const sr = this.ctx.sampleRate || 48000;
      const binHz = sr / this.voiceAnalyser.fftSize;
      const minDb = this.voiceAnalyser.minDecibels ?? -100;
      const maxDb = this.voiceAnalyser.maxDecibels ?? -30;
      const dbSpan = maxDb - minDb;

      let lowSum = 0;
      let lowCnt = 0;
      let midSum = 0;
      let midCnt = 0;
      let highSum = 0;
      let highCnt = 0;

      const maxBin = Math.min(this.analyserFreqData.length - 1, Math.ceil(2600 / binHz));
      for (let bin = 1; bin <= maxBin; bin++) {
        const hz = bin * binHz;
        if (hz < 100 || hz > 2500) continue;
        const byteVal = this.analyserFreqData[bin];
        if (byteVal <= 0) {
          if (hz < 300) lowCnt++;
          else if (hz < 1000) midCnt++;
          else highCnt++;
          continue;
        }
        const db = minDb + (byteVal / 255) * dbSpan;
        const amp = Math.pow(10, db / 20);
        if (hz < 300) {
          lowSum += amp;
          lowCnt++;
        } else if (hz < 1000) {
          midSum += amp;
          midCnt++;
        } else {
          highSum += amp;
          highCnt++;
        }
      }

      const lowAvg = lowCnt > 0 ? lowSum / lowCnt : 0;
      const midAvg = midCnt > 0 ? midSum / midCnt : 0;
      const highAvg = highCnt > 0 ? highSum / highCnt : 0;
      // Weighted vowel/formant sum * CubismAudioMouthInput Gain (100.0) normalized into [0..1]
      const weighted = lowAvg * 1 + midAvg * 10 + highAvg * 100;
      rawLevel = Math.max(0, Math.min(1, weighted * 1.35));
    } else if (this.analyserTimeData) {
      this.voiceAnalyser.getByteTimeDomainData(this.analyserTimeData);
      let sumSq = 0;
      const len = this.analyserTimeData.length;
      for (let i = 0; i < len; i++) {
        const centered = (this.analyserTimeData[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / len);
      rawLevel = Math.max(0, Math.min(1, (rms - 0.015) * 4.5));
    }

    this.smoothedLipLevel = this.smoothedLipLevel * 0.45 + rawLevel * 0.55;
    return Math.max(0, Math.min(1, this.smoothedLipLevel));
  }

  // ============================================================================
  // Checkpoint Snapshot & Restore (BGM + Looping BGV + Looping SE)
  // ============================================================================

  public snapshot(): AudioStateSnapshot {
    const bgvTracks: BgvTrackSnapshot[] = [];
    for (const t of this.activeBgv.values()) {
      bgvTracks.push({
        tag: t.tag,
        cue: t.cue,
        url: t.url,
        baseVolume: t.baseVolume,
        isVoiceHighlight: t.isVoiceHighlight,
      });
    }

    const seLoopTracks: SeLoopTrackSnapshot[] = [];
    for (const s of this.activeSe.values()) {
      if (s.loop) {
        seLoopTracks.push({
          tag: s.id,
          cue: s.cue,
          url: s.url,
          volume: s.volume,
        });
      }
    }

    return {
      activeBgmKey: this.activeBgmKey,
      activeBgmUrl: this.bgmLoopMeta ? { ...this.bgmLoopMeta } : this.activeBgmUrl,
      bgmVolumeScale: this.bgmVolumeScale,
      bgvTracks,
      seLoopTracks,
    };
  }

  public restore(snap: AudioStateSnapshot | null | undefined): void {
    this.stopVoice();
    if (!snap) {
      this.stopBgm(0.15);
      this.stopBgv(undefined, 0.1);
      this.stopSe(undefined, 0.05);
      return;
    }

    // 1. Restore BGM without restarting if same track key is already active
    if (snap.activeBgmKey && snap.activeBgmUrl) {
      if (this.activeBgmKey === snap.activeBgmKey) {
        this.setBgmScriptVolume(snap.bgmVolumeScale ?? 1.0, 0.15);
      } else {
        void this.playBgm(snap.activeBgmKey, snap.activeBgmUrl, 0.2, snap.bgmVolumeScale ?? 1.0);
      }
    } else {
      this.stopBgm(0.15);
    }

    // 2. Restore looping BGV tracks (preserving active loops with matching tag + url)
    const wantedBgv = new Map<string, BgvTrackSnapshot>();
    for (const t of snap.bgvTracks ?? []) {
      wantedBgv.set(t.tag, t);
    }
    for (const existingTag of Array.from(this.activeBgv.keys())) {
      if (!wantedBgv.has(existingTag)) {
        this.stopBgv(existingTag, 0.1);
      }
    }
    for (const t of wantedBgv.values()) {
      const cur = this.activeBgv.get(t.tag);
      if (cur && cur.url === t.url) {
        cur.cue = t.cue;
        cur.isVoiceHighlight = t.isVoiceHighlight;
        this.fadeBgv(t.tag, t.baseVolume, 0.1);
      } else {
        void this.playBgv(t.tag, t.cue, t.url, t.baseVolume, t.isVoiceHighlight, 0.1);
      }
    }

    // 3. Stop transient one-shot SEs and reconcile looping SE tracks
    const wantedSe = new Map<string, SeLoopTrackSnapshot>();
    for (const s of snap.seLoopTracks ?? []) {
      wantedSe.set(s.tag, s);
    }
    for (const [id, cur] of Array.from(this.activeSe.entries())) {
      if (!cur.loop || !wantedSe.has(id)) {
        this.stopSe(id, 0.05);
      }
    }
    for (const s of wantedSe.values()) {
      const cur = this.activeSe.get(s.tag);
      if (cur && cur.loop && cur.url === s.url) {
        cur.cue = s.cue;
        this.fadeSe(s.tag, s.volume, 0.1);
      } else {
        void this.playSe(s.tag, s.url, true, s.volume, 0.1, s.cue);
      }
    }
  }

  public dispose(): void {
    this.stopBgm(0);
    this.stopBgv(undefined, 0);
    this.stopSe(undefined, 0);
    this.stopVoice();
    if (this.previewVoiceSource) {
      try {
        this.previewVoiceSource.stop();
      } catch {}
      this.previewVoiceSource = null;
    }
    this.bufferCache.clear();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
