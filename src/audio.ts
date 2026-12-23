import type {
  AudioBackend,
  AudioEngineStatus,
  InstrumentPreset,
  SoundFontStatus,
} from './engine/contracts';

export type { InstrumentPreset, SoundFontStatus } from './engine/contracts';

export const GM_INSTRUMENTS: InstrumentPreset[] = [
  {
    id: 'acoustic_grand_piano',
    name: 'Acoustic Grand Piano',
    program: 0,
    category: 'Piano',
    soundfontSlug: 'acoustic_grand_piano',
    adsr: { attack: 0.004, decay: 0.28, sustain: 0.24, release: 0.32 },
    synth: { type: 'triangle', detuneCents: 5, filterHz: 3400 },
  },
  {
    id: 'electric_piano_1',
    name: 'Electric Piano (Rhodes)',
    program: 4,
    category: 'Piano',
    soundfontSlug: 'electric_piano_1',
    adsr: { attack: 0.006, decay: 0.45, sustain: 0.45, release: 0.35 },
    synth: { type: 'sine', detuneCents: 6, filterHz: 2600 },
  },
  {
    id: 'harpsichord',
    name: 'Harpsichord',
    program: 6,
    category: 'Piano',
    soundfontSlug: 'harpsichord',
    adsr: { attack: 0.003, decay: 0.28, sustain: 0.25, release: 0.16 },
    synth: { type: 'sawtooth', detuneCents: 2, filterHz: 4200 },
  },
  {
    id: 'drawbar_organ',
    name: 'Drawbar Organ',
    program: 16,
    category: 'Organ',
    soundfontSlug: 'drawbar_organ',
    adsr: { attack: 0.012, decay: 0.1, sustain: 0.88, release: 0.12 },
    synth: { type: 'sine', detuneCents: 8, filterHz: 3000, subOsc: true },
  },
  {
    id: 'acoustic_guitar_nylon',
    name: 'Nylon Acoustic Guitar',
    program: 24,
    category: 'Guitar',
    soundfontSlug: 'acoustic_guitar_nylon',
    adsr: { attack: 0.005, decay: 0.42, sustain: 0.22, release: 0.25 },
    synth: { type: 'triangle', detuneCents: 3, filterHz: 2400 },
  },
  {
    id: 'electric_guitar_clean',
    name: 'Clean Electric Guitar',
    program: 27,
    category: 'Guitar',
    soundfontSlug: 'electric_guitar_clean',
    adsr: { attack: 0.006, decay: 0.38, sustain: 0.35, release: 0.24 },
    synth: { type: 'triangle', detuneCents: 5, filterHz: 3100 },
  },
  {
    id: 'acoustic_bass',
    name: 'Acoustic Upright Bass',
    program: 32,
    category: 'Bass',
    soundfontSlug: 'acoustic_bass',
    adsr: { attack: 0.008, decay: 0.35, sustain: 0.4, release: 0.22 },
    synth: { type: 'triangle', detuneCents: 2, filterHz: 900, subOsc: true },
  },
  {
    id: 'synth_bass_1',
    name: 'Analog Synth Bass',
    program: 38,
    category: 'Bass',
    soundfontSlug: 'synth_bass_1',
    adsr: { attack: 0.005, decay: 0.22, sustain: 0.65, release: 0.16 },
    synth: { type: 'sawtooth', detuneCents: 10, filterHz: 1100, subOsc: true },
  },
  {
    id: 'string_ensemble_1',
    name: 'String Ensemble',
    program: 48,
    category: 'Strings',
    soundfontSlug: 'string_ensemble_1',
    adsr: { attack: 0.08, decay: 0.25, sustain: 0.85, release: 0.48 },
    synth: { type: 'sawtooth', detuneCents: 14, filterHz: 2200 },
  },
  {
    id: 'trumpet',
    name: 'Studio Brass Trumpet',
    program: 56,
    category: 'Brass',
    soundfontSlug: 'trumpet',
    adsr: { attack: 0.02, decay: 0.18, sustain: 0.78, release: 0.18 },
    synth: { type: 'sawtooth', detuneCents: 5, filterHz: 2800 },
  },
  {
    id: 'tenor_sax',
    name: 'Tenor Saxophone',
    program: 66,
    category: 'Wind',
    soundfontSlug: 'tenor_sax',
    adsr: { attack: 0.025, decay: 0.2, sustain: 0.75, release: 0.2 },
    synth: { type: 'sawtooth', detuneCents: 6, filterHz: 2100 },
  },
  {
    id: 'flute',
    name: 'Concert Flute',
    program: 73,
    category: 'Wind',
    soundfontSlug: 'flute',
    adsr: { attack: 0.035, decay: 0.15, sustain: 0.82, release: 0.22 },
    synth: { type: 'sine', detuneCents: 3, filterHz: 2500 },
  },
  {
    id: 'lead_2_sawtooth',
    name: 'Synth Lead (Saw)',
    program: 81,
    category: 'Synth',
    soundfontSlug: 'lead_2_sawtooth',
    adsr: { attack: 0.008, decay: 0.16, sustain: 0.76, release: 0.22 },
    synth: { type: 'sawtooth', detuneCents: 12, filterHz: 4600, subOsc: true },
  },
  {
    id: 'pad_2_warm',
    name: 'Warm Analog Pad',
    program: 89,
    category: 'Synth',
    soundfontSlug: 'pad_2_warm',
    adsr: { attack: 0.12, decay: 0.35, sustain: 0.82, release: 0.6 },
    synth: { type: 'sawtooth', detuneCents: 16, filterHz: 1600 },
  },
  {
    id: 'marimba',
    name: 'Concert Marimba',
    program: 12,
    category: 'Piano',
    soundfontSlug: 'marimba',
    adsr: { attack: 0.003, decay: 0.26, sustain: 0.12, release: 0.22 },
    synth: { type: 'sine', detuneCents: 0, filterHz: 3400 },
  },
  {
    id: 'standard_drum_kit',
    name: 'Standard Drum Kit',
    program: 0,
    category: 'Drums',
    soundfontSlug: 'synth_drum',
    isDrum: true,
    adsr: { attack: 0.002, decay: 0.22, sustain: 0.0, release: 0.12 },
    synth: { type: 'triangle', detuneCents: 0, filterHz: 5000 },
  },
];

export function findInstrumentByProgram(program: number, isDrum = false): InstrumentPreset {
  if (isDrum) {
    return GM_INSTRUMENTS.find((inst) => inst.isDrum) ?? GM_INSTRUMENTS[0];
  }
  const exact = GM_INSTRUMENTS.find((inst) => !inst.isDrum && inst.program === program);
  if (exact) return exact;
  // Map General MIDI program families cleanly
  if (program <= 7) return GM_INSTRUMENTS[0]; // Piano
  if (program <= 15) return GM_INSTRUMENTS[14]; // Chromatic Perc -> Marimba
  if (program <= 23) return GM_INSTRUMENTS[3]; // Organ
  if (program <= 31) return GM_INSTRUMENTS[5]; // Guitar
  if (program <= 39) return GM_INSTRUMENTS[7]; // Bass
  if (program <= 55) return GM_INSTRUMENTS[8]; // Strings / Ensemble
  if (program <= 63) return GM_INSTRUMENTS[9]; // Brass
  if (program <= 71) return GM_INSTRUMENTS[10]; // Reed -> Sax
  if (program <= 79) return GM_INSTRUMENTS[11]; // Pipe -> Flute
  if (program <= 87) return GM_INSTRUMENTS[12]; // Synth Lead
  return GM_INSTRUMENTS[13]; // Synth Pad / FX
}

const NOTE_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToNoteName(midi: number, useFlats = false): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const octave = Math.floor(clamped / 12) - 1;
  const pc = clamped % 12;
  return `${(useFlats ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP)[pc]}${octave}`;
}

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface ActiveVoice {
  key: string;
  channel: number;
  note: number;
  startedAt: number;
  stop: (releaseTime?: number) => void;
}

const MAX_POLYPHONY = 24;
const SOUNDFONT_CDNS = [
  'https://gleitz.github.io/midi-js-soundfonts/MusyngKite',
  'https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM',
];

export class LowLatencyAudioEngine implements AudioBackend {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private channelGains: GainNode[] = [];
  private activeVoices = new Map<string, ActiveVoice>();
  private noiseBuffer: AudioBuffer | null = null;

  // SoundFont encoded data URI store: instrumentSlug -> Map<noteName, dataUri>
  private rawSoundfonts = new Map<string, Map<string, string>>();
  // Decoded AudioBuffer cache: `${slug}:${noteName}` -> AudioBuffer
  private decodedBuffers = new Map<string, AudioBuffer>();
  private decodedGains = new Map<string, number>();
  private decodingPromises = new Map<string, Promise<AudioBuffer | null>>();
  private loadingPromises = new Map<string, Promise<SoundFontStatus>>();
  private instrumentStatus = new Map<string, SoundFontStatus>();
  private statusListeners = new Set<() => void>();

  // Master & channel mix state
  private masterVolume = 0.85;
  private channelStates = Array.from({ length: 16 }, () => ({
    volume: 0.8,
    muted: false,
    solo: false,
  }));

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });

      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.setValueAtTime(-5, this.ctx.currentTime);
      this.compressor.knee.setValueAtTime(12, this.ctx.currentTime);
      this.compressor.ratio.setValueAtTime(6, this.ctx.currentTime);
      this.compressor.attack.setValueAtTime(0.002, this.ctx.currentTime);
      this.compressor.release.setValueAtTime(0.12, this.ctx.currentTime);

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.setValueAtTime(this.masterVolume, this.ctx.currentTime);

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;

      this.masterGain.connect(this.compressor);
      this.compressor.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      this.channelGains = Array.from({ length: 16 }, (_, idx) => {
        const g = this.ctx!.createGain();
        g.gain.setValueAtTime(this.computeEffectiveChannelGain(idx), this.ctx!.currentTime);
        g.connect(this.masterGain!);
        return g;
      });

      this.noiseBuffer = this.createNoiseBuffer(this.ctx);

      // Decode core range for any SoundFonts that finished downloading before first user gesture
      for (const [slug, noteMap] of this.rawSoundfonts) {
        void this.predecodeCoreRange(slug, noteMap);
      }
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }

    return this.ctx;
  }

  public getCurrentTime(): number {
    return this.ensureContext().currentTime;
  }

  public getEngineStatus(): AudioEngineStatus {
    return {
      backend: 'web',
      sampleRateHz: this.ctx?.sampleRate ?? null,
      outputDeviceName: 'Browser Audio',
      soundFontLoaded: this.rawSoundfonts.size > 0,
      soundFontName: this.rawSoundfonts.size > 0 ? 'Web SoundFonts' : 'Built-in Synth',
    };
  }

  public async loadSoundFont(_path: string): Promise<string> {
    throw new Error('Loading a local SoundFont is only available in the desktop app.');
  }

  public getActiveVoiceCount(): number {
    return this.activeVoices.size;
  }

  public getOutputLevel(): number {
    if (!this.analyser) return 0;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i] - 128) / 128;
      if (v > peak) peak = v;
    }
    return peak;
  }

  public getWaveformData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    this.analyser.getByteTimeDomainData(target);
    return true;
  }

  public subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private notifyStatus(): void {
    for (const listener of this.statusListeners) {
      listener();
    }
  }

  public getInstrumentStatus(instrumentId: string): SoundFontStatus {
    return this.instrumentStatus.get(instrumentId) ?? 'idle';
  }

  public setMasterVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.01);
    }
  }

  public setProgram(_channel: number, _program: number): void {}

  public updateChannelMix(channel: number, volume: number, muted: boolean, solo: boolean): void {
    if (channel < 0 || channel > 15) return;
    this.channelStates[channel] = { volume, muted, solo };
    this.syncAllChannelGains();
  }

  private computeEffectiveChannelGain(channel: number): number {
    const anySolo = this.channelStates.some((c) => c.solo);
    const ch = this.channelStates[channel];
    if (ch.muted) return 0;
    if (anySolo && !ch.solo) return 0;
    return ch.volume;
  }

  private syncAllChannelGains(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (let i = 0; i < 16; i++) {
      const gainNode = this.channelGains[i];
      if (gainNode) {
        gainNode.gain.setTargetAtTime(this.computeEffectiveChannelGain(i), now, 0.012);
      }
    }
  }

  public async preloadInstrument(instrument: InstrumentPreset): Promise<SoundFontStatus> {
    if (instrument.isDrum) {
      this.instrumentStatus.set(instrument.id, 'ready');
      this.notifyStatus();
      return 'ready';
    }

    const existing = this.instrumentStatus.get(instrument.id);
    if (existing === 'ready') return 'ready';

    const inFlight = this.loadingPromises.get(instrument.id);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<SoundFontStatus> => {
      this.instrumentStatus.set(instrument.id, 'loading');
      this.notifyStatus();

      for (const cdnBase of SOUNDFONT_CDNS) {
        try {
          const url = `${cdnBase}/${instrument.soundfontSlug}-mp3.js`;
          const response = await fetch(url, { mode: 'cors' });
          if (!response.ok) continue;

          const scriptText = await response.text();
          const noteMap = this.parseSoundFontJs(scriptText);
          if (noteMap.size === 0) continue;

          this.rawSoundfonts.set(instrument.soundfontSlug, noteMap);

          // Pre-decode core playable range (C3..C6) if AudioContext exists
          if (this.ctx) {
            void this.predecodeCoreRange(instrument.soundfontSlug, noteMap);
          }

          this.instrumentStatus.set(instrument.id, 'ready');
          this.notifyStatus();
          return 'ready';
        } catch {
          // Try next CDN or fall back cleanly to built-in Web Audio synthesis
        }
      }

      this.instrumentStatus.set(instrument.id, 'fallback');
      this.notifyStatus();
      return 'fallback';
    })();

    this.loadingPromises.set(instrument.id, promise);
    try {
      return await promise;
    } finally {
      this.loadingPromises.delete(instrument.id);
    }
  }

  private parseSoundFontJs(text: string): Map<string, string> {
    const map = new Map<string, string>();
    const entryRegex = /"([A-G]b?-?\d+)"\s*:\s*"(data:audio\/[^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = entryRegex.exec(text)) !== null) {
      map.set(match[1], match[2]);
    }
    return map;
  }

  public hasAllNotesDecoded(
    targets: Array<{ instrument: InstrumentPreset; notes: number[] }>
  ): boolean {
    if (!this.ctx) return false;
    for (const target of targets) {
      if (target.instrument.isDrum) continue;
      if (this.getInstrumentStatus(target.instrument.id) === 'fallback') continue;
      if (!this.rawSoundfonts.has(target.instrument.soundfontSlug)) return false;
      for (const midi of target.notes) {
        const flatName = midiToNoteName(midi, true);
        if (!this.decodedBuffers.has(`${target.instrument.soundfontSlug}:${flatName}`)) {
          const noteMap = this.rawSoundfonts.get(target.instrument.soundfontSlug);
          if (noteMap?.has(flatName)) return false;
        }
      }
    }
    return true;
  }

  public async prepareTracksForPlayback(
    targets: Array<{ instrument: InstrumentPreset; notes: number[] }>,
    timeoutMs = 1500
  ): Promise<void> {
    this.ensureContext();
    const uniqueInsts = new Map<string, InstrumentPreset>();
    for (const t of targets) {
      if (!t.instrument.isDrum) {
        uniqueInsts.set(t.instrument.id, t.instrument);
      }
    }

    const work = (async () => {
      await Promise.all(
        Array.from(uniqueInsts.values()).map((inst) => this.preloadInstrument(inst))
      );

      const decodeJobs: Promise<AudioBuffer | null>[] = [];
      const seen = new Set<string>();
      for (const t of targets) {
        if (t.instrument.isDrum) continue;
        const slug = t.instrument.soundfontSlug;
        for (const midi of t.notes) {
          const flatName = midiToNoteName(midi, true);
          const key = `${slug}:${flatName}`;
          if (!seen.has(key) && !this.decodedBuffers.has(key)) {
            seen.add(key);
            decodeJobs.push(this.decodeNoteBuffer(slug, flatName));
          }
        }
      }
      if (decodeJobs.length > 0) {
        await Promise.all(decodeJobs);
      }
    })();

    await Promise.race([
      work,
      new Promise<void>((resolve) => window.setTimeout(resolve, timeoutMs)),
    ]);
  }

  private async predecodeCoreRange(slug: string, noteMap: Map<string, string>): Promise<void> {
    const jobs: Promise<AudioBuffer | null>[] = [];
    for (let midi = 48; midi <= 84; midi++) {
      const name = midiToNoteName(midi, true);
      if (noteMap.has(name) && !this.decodedBuffers.has(`${slug}:${name}`)) {
        jobs.push(this.decodeNoteBuffer(slug, name));
      }
    }
    if (jobs.length > 0) {
      await Promise.all(jobs);
    }
  }

  private async decodeNoteBuffer(slug: string, noteName: string): Promise<AudioBuffer | null> {
    const cacheKey = `${slug}:${noteName}`;
    const cached = this.decodedBuffers.get(cacheKey);
    if (cached) return cached;

    const pending = this.decodingPromises.get(cacheKey);
    if (pending) return pending;

    const noteMap = this.rawSoundfonts.get(slug);
    const dataUri = noteMap?.get(noteName);
    if (!dataUri || !this.ctx) return null;

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const commaIdx = dataUri.indexOf(',');
        if (commaIdx === -1) return null;
        const base64 = dataUri.slice(commaIdx + 1);
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        const buffer = await this.ctx!.decodeAudioData(bytes.buffer.slice(0));
        this.decodedBuffers.set(cacheKey, buffer);
        this.decodedGains.set(cacheKey, this.computeSampleMakeupGain(buffer));
        return buffer;
      } catch {
        return null;
      } finally {
        this.decodingPromises.delete(cacheKey);
      }
    })();

    this.decodingPromises.set(cacheKey, promise);
    return promise;
  }

  private computeSampleMakeupGain(buffer: AudioBuffer): number {
    const channelCount = buffer.numberOfChannels;
    const windowSamples = Math.min(buffer.length, Math.floor(buffer.sampleRate * 0.45));
    if (windowSamples <= 0 || channelCount === 0) return 1;

    let peak = 0;
    let sumSq = 0;
    let count = 0;

    for (let ch = 0; ch < channelCount; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < windowSamples; i += 2) {
        const s = data[i];
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
        sumSq += s * s;
        count++;
      }
    }

    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    if (peak < 0.002 && rms < 0.0005) return 1;

    // Target balanced studio level (~0.72 peak / ~0.16 RMS) without over-boosting silence
    const peakGain = peak > 0.002 ? 0.72 / peak : 3.5;
    const rmsGain = rms > 0.001 ? 0.16 / rms : 3.5;
    const blended = Math.min(peakGain, rmsGain * 1.15);
    return Math.max(0.7, Math.min(4.2, blended));
  }

  public noteOn(
    channel: number,
    note: number,
    velocity: number,
    instrument: InstrumentPreset,
    when?: number
  ): void {
    const ctx = this.ensureContext();
    const startTime = Math.max(ctx.currentTime, when ?? ctx.currentTime);
    const clampedNote = Math.max(0, Math.min(127, Math.round(note)));
    const velGain = Math.max(0.04, Math.min(1, velocity / 127));
    const dest = this.channelGains[channel] ?? this.masterGain!;

    if (instrument.isDrum || channel === 9) {
      this.triggerDrumVoice(clampedNote, velGain, dest, startTime);
      return;
    }

    const voiceKey = `${channel}:${clampedNote}`;

    // Release existing voice on same channel + note cleanly
    const prev = this.activeVoices.get(voiceKey);
    if (prev) {
      prev.stop(0.025);
      this.activeVoices.delete(voiceKey);
    }

    // Voice stealing if polyphony exceeds cap
    if (this.activeVoices.size >= MAX_POLYPHONY) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.activeVoices) {
        if (v.startedAt < oldestTime) {
          oldestTime = v.startedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        this.activeVoices.get(oldestKey)?.stop(0.02);
        this.activeVoices.delete(oldestKey);
      }
    }

    // Try cached decoded SoundFont sample first for zero-latency playback
    const flatName = midiToNoteName(clampedNote, true);
    const cacheKey = `${instrument.soundfontSlug}:${flatName}`;
    const buffer = this.decodedBuffers.get(cacheKey);
    const makeupGain = this.decodedGains.get(cacheKey) ?? 1;

    if (buffer) {
      this.startSampleVoice(
        voiceKey,
        channel,
        clampedNote,
        velGain,
        buffer,
        makeupGain,
        instrument,
        dest,
        startTime
      );
    } else {
      // Trigger zero-latency Web Audio ADSR synth immediately while decoding sample for next strike
      this.startSynthVoice(voiceKey, channel, clampedNote, velGain, instrument, dest, startTime);
      if (this.rawSoundfonts.has(instrument.soundfontSlug)) {
        void this.decodeNoteBuffer(instrument.soundfontSlug, flatName);
      } else if (this.getInstrumentStatus(instrument.id) === 'idle') {
        void this.preloadInstrument(instrument);
      }
    }
  }

  public noteOff(channel: number, note: number, when?: number): void {
    if (!this.ctx) return;
    const clampedNote = Math.max(0, Math.min(127, Math.round(note)));
    const voiceKey = `${channel}:${clampedNote}`;
    const voice = this.activeVoices.get(voiceKey);
    if (!voice) return;

    const releaseDelay = Math.max(0, (when ?? this.ctx.currentTime) - this.ctx.currentTime);
    if (releaseDelay > 0.002) {
      window.setTimeout(() => {
        const current = this.activeVoices.get(voiceKey);
        if (current === voice) {
          current.stop();
          this.activeVoices.delete(voiceKey);
        }
      }, releaseDelay * 1000);
    } else {
      voice.stop();
      this.activeVoices.delete(voiceKey);
    }
  }

  public panic(channel?: number): void {
    for (const [key, voice] of this.activeVoices) {
      if (channel === undefined || voice.channel === channel) {
        voice.stop(0.015);
        this.activeVoices.delete(key);
      }
    }
  }

  private startSampleVoice(
    voiceKey: string,
    channel: number,
    note: number,
    velGain: number,
    buffer: AudioBuffer,
    makeupGain: number,
    instrument: InstrumentPreset,
    dest: AudioNode,
    startTime: number
  ): void {
    const ctx = this.ctx!;
    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const env = ctx.createGain();
    // SoundFont samples already contain the instrument's natural acoustic decay/sustain;
    // only shape a click-free attack and a smooth release on noteOff.
    const peak = velGain * makeupGain * 0.88;
    const attack = Math.min(0.015, Math.max(0.002, instrument.adsr.attack));
    const { release } = instrument.adsr;

    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(peak, startTime + attack);

    source.connect(env);
    env.connect(dest);
    source.start(startTime);

    let stopped = false;
    const stop = (customRelease?: number) => {
      if (stopped) return;
      stopped = true;
      const now = ctx.currentTime;
      const rel = customRelease ?? release;
      try {
        env.gain.cancelScheduledValues(now);
        env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), now);
        env.gain.exponentialRampToValueAtTime(0.0001, now + Math.max(0.015, rel));
        source.stop(now + Math.max(0.02, rel) + 0.02);
      } catch {
        // Already stopped
      }
    };

    source.onended = () => {
      const current = this.activeVoices.get(voiceKey);
      if (current && current.startedAt === startTime) {
        this.activeVoices.delete(voiceKey);
      }
    };

    this.activeVoices.set(voiceKey, { key: voiceKey, channel, note, startedAt: startTime, stop });
  }

  private startSynthVoice(
    voiceKey: string,
    channel: number,
    note: number,
    velGain: number,
    instrument: InstrumentPreset,
    dest: AudioNode,
    startTime: number
  ): void {
    const ctx = this.ctx!;
    const freq = midiToFrequency(note);
    const { attack, decay, sustain, release } = instrument.adsr;
    const { type, detuneCents, filterHz, subOsc } = instrument.synth;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(14000, filterHz * (0.65 + velGain * 0.65)), startTime);
    filter.Q.setValueAtTime(1.2, startTime);

    const env = ctx.createGain();
    const waveformGain =
      type === 'sawtooth' || type === 'square' ? 0.28 : type === 'triangle' ? 0.42 : 0.48;
    const peak = velGain * waveformGain;
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(peak, startTime + Math.max(0.004, attack));
    env.gain.exponentialRampToValueAtTime(
      Math.max(0.001, peak * Math.max(0.08, sustain)),
      startTime + attack + Math.max(0.02, decay)
    );

    const osc1 = ctx.createOscillator();
    osc1.type = type;
    osc1.frequency.setValueAtTime(freq, startTime);
    osc1.detune.setValueAtTime(-detuneCents, startTime);

    const osc2 = ctx.createOscillator();
    osc2.type = type === 'sine' ? 'triangle' : type;
    osc2.frequency.setValueAtTime(freq, startTime);
    osc2.detune.setValueAtTime(detuneCents, startTime);

    const osc2Gain = ctx.createGain();
    osc2Gain.gain.setValueAtTime(0.55, startTime);

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);

    let sub: OscillatorNode | null = null;
    if (subOsc) {
      sub = ctx.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(freq * 0.5, startTime);
      const subGain = ctx.createGain();
      subGain.gain.setValueAtTime(0.35, startTime);
      sub.connect(subGain);
      subGain.connect(filter);
      sub.start(startTime);
    }

    filter.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);

    let stopped = false;
    const stop = (customRelease?: number) => {
      if (stopped) return;
      stopped = true;
      const now = ctx.currentTime;
      const rel = customRelease ?? release;
      try {
        env.gain.cancelScheduledValues(now);
        env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), now);
        env.gain.exponentialRampToValueAtTime(0.0001, now + Math.max(0.02, rel));
        const endAt = now + Math.max(0.025, rel) + 0.02;
        osc1.stop(endAt);
        osc2.stop(endAt);
        sub?.stop(endAt);
      } catch {
        // Already stopped
      }
    };

    this.activeVoices.set(voiceKey, { key: voiceKey, channel, note, startedAt: startTime, stop });
  }

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = ctx.sampleRate * 1.0;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  private triggerDrumVoice(note: number, velGain: number, dest: AudioNode, startTime: number): void {
    const ctx = this.ctx!;
    // Kick (35, 36)
    if (note === 35 || note === 36) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, startTime);
      osc.frequency.exponentialRampToValueAtTime(42, startTime + 0.11);
      gain.gain.setValueAtTime(velGain * 0.95, startTime);
      gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.28);
      osc.connect(gain);
      gain.connect(dest);
      osc.start(startTime);
      osc.stop(startTime + 0.3);
      return;
    }

    // Snare / Rim / Clap (37, 38, 39, 40)
    if (note >= 37 && note <= 40) {
      if (this.noiseBuffer) {
        const noise = ctx.createBufferSource();
        noise.buffer = this.noiseBuffer;
        const filter = ctx.createBiquadFilter();
        filter.type = 'highpass';
        filter.frequency.setValueAtTime(note === 39 ? 1400 : 900, startTime);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(velGain * 0.65, startTime);
        ng.gain.exponentialRampToValueAtTime(0.001, startTime + 0.18);
        noise.connect(filter);
        filter.connect(ng);
        ng.connect(dest);
        noise.start(startTime);
        noise.stop(startTime + 0.2);
      }
      const body = ctx.createOscillator();
      const bg = ctx.createGain();
      body.type = 'triangle';
      body.frequency.setValueAtTime(195, startTime);
      body.frequency.exponentialRampToValueAtTime(110, startTime + 0.08);
      bg.gain.setValueAtTime(velGain * 0.45, startTime);
      bg.gain.exponentialRampToValueAtTime(0.001, startTime + 0.12);
      body.connect(bg);
      bg.connect(dest);
      body.start(startTime);
      body.stop(startTime + 0.14);
      return;
    }

    // Closed / Pedal / Open Hi-Hats & Cymbals (42, 44, 46, 49, 51, 52, 55, 57, 59)
    if (note === 42 || note === 44 || note === 46 || note >= 49) {
      if (this.noiseBuffer) {
        const isOpen = note === 46 || note >= 49;
        const noise = ctx.createBufferSource();
        noise.buffer = this.noiseBuffer;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.setValueAtTime(note >= 49 ? 5200 : 7200, startTime);
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(velGain * 0.4, startTime);
        gain.gain.exponentialRampToValueAtTime(0.001, startTime + (isOpen ? 0.38 : 0.065));
        noise.connect(hp);
        hp.connect(gain);
        gain.connect(dest);
        noise.start(startTime);
        noise.stop(startTime + (isOpen ? 0.42 : 0.08));
      }
      return;
    }

    // Toms / Percussion (41, 43, 45, 47, 48, 50, etc.)
    const baseFreq = 85 + ((note - 41) % 12) * 22;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(baseFreq * 1.4, startTime);
    osc.frequency.exponentialRampToValueAtTime(baseFreq, startTime + 0.14);
    gain.gain.setValueAtTime(velGain * 0.72, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.22);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + 0.24);
  }

  public playMetronomeClick(isDownbeat: boolean, when?: number): void {
    const ctx = this.ensureContext();
    const startTime = Math.max(ctx.currentTime, when ?? ctx.currentTime);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isDownbeat ? 1320 : 880, startTime);
    gain.gain.setValueAtTime(isDownbeat ? 0.28 : 0.16, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.045);
    osc.connect(gain);
    gain.connect(this.masterGain!);
    osc.start(startTime);
    osc.stop(startTime + 0.055);
  }
}
