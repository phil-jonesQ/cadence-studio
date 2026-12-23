import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AudioBackend,
  AudioEngineStatus,
  InstrumentPreset,
  SoundFontStatus,
} from './contracts';

interface NativeEngineStatus extends AudioEngineStatus {
  status: 'ready' | 'error';
  audioTimeSec: number;
}

interface ScopeSnapshot {
  peaks: number[];
  activeVoiceCount: number;
}

interface SoundFontResponse {
  soundFontName: string;
}

export class TauriAudioEngine implements AudioBackend {
  private status: AudioEngineStatus = {
    backend: 'rust',
    sampleRateHz: null,
    outputDeviceName: 'Audio device initializing',
    soundFontLoaded: false,
    soundFontName: 'Fallback Synth',
  };
  private soundFontStatus: SoundFontStatus = 'fallback';
  private peaks = new Uint8Array(128);
  private hasScopeData = false;
  private activeVoiceCount = 0;
  private clockOffset = 0;
  private initializePromise: Promise<void> | null = null;
  private scopeUnlisten: UnlistenFn | null = null;
  private statusUnlisten: UnlistenFn | null = null;
  private readonly statusListeners = new Set<() => void>();
  private readonly errorListeners = new Set<(message: string) => void>();
  private readonly programs = new Uint8Array(16);
  private lastReportedError: string | null = null;

  public initialize(soundFontPath?: string): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = this.initializeNative(soundFontPath);
    }
    return this.initializePromise;
  }

  public getEngineStatus(): AudioEngineStatus {
    return { ...this.status };
  }

  public getCurrentTime(): number {
    return Math.max(0, performance.now() / 1000 + this.clockOffset);
  }

  public getActiveVoiceCount(): number {
    return this.activeVoiceCount;
  }

  public getOutputLevel(): number {
    let peak = 0;
    for (let index = 0; index < this.peaks.length; index++) {
      peak = Math.max(peak, Math.abs(this.peaks[index] - 128) / 128);
    }
    return peak;
  }

  public getWaveformData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.hasScopeData) return false;
    for (let index = 0; index < target.length; index++) {
      const sourceIndex = Math.floor((index * this.peaks.length) / target.length);
      target[index] = this.peaks[sourceIndex] ?? 128;
    }
    return true;
  }

  public subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  public subscribeErrors(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  public getInstrumentStatus(_instrumentId: string): SoundFontStatus {
    return this.soundFontStatus;
  }

  public setMasterVolume(volume: number): void {
    this.dispatch('engine_set_master_volume', { volume });
  }

  public setProgram(channel: number, program: number): void {
    if (channel < 0 || channel > 15 || program < 0 || program > 127) return;
    if (this.programs[channel] === program) return;
    this.programs[channel] = program;
    this.dispatch('engine_set_program', { channel, program });
  }

  public updateChannelMix(channel: number, volume: number, muted: boolean, solo: boolean): void {
    this.dispatch('engine_set_channel_mix', { channel, volume, muted, solo });
  }

  public loadSoundFont(path: string): Promise<string> {
    this.soundFontStatus = 'loading';
    this.notifyStatus();
    return invoke<SoundFontResponse>('engine_load_soundfont', { path })
      .then(({ soundFontName }) => {
        this.status = { ...this.status, soundFontLoaded: true, soundFontName, message: undefined };
        this.soundFontStatus = 'ready';
        this.notifyStatus();
        return soundFontName;
      })
      .catch((error: unknown) => {
        this.soundFontStatus = this.status.soundFontLoaded ? 'ready' : 'fallback';
        this.notifyStatus();
        throw error;
      });
  }

  public preloadInstrument(_instrument: InstrumentPreset): Promise<SoundFontStatus> {
    return Promise.resolve(this.soundFontStatus);
  }

  public hasAllNotesDecoded(_targets: Array<{ instrument: InstrumentPreset; notes: number[] }>): boolean {
    return true;
  }

  public prepareTracksForPlayback(
    _targets: Array<{ instrument: InstrumentPreset; notes: number[] }>,
    _timeoutMs?: number
  ): Promise<void> {
    return Promise.resolve();
  }

  public noteOn(
    channel: number,
    note: number,
    velocity: number,
    instrument: InstrumentPreset,
    when?: number
  ): void {
    this.setProgram(channel, instrument.program);
    this.dispatch('engine_note_on', { channel, note, velocity, when });
  }

  public noteOff(channel: number, note: number, when?: number): void {
    this.dispatch('engine_note_off', { channel, note, when });
  }

  public panic(channel?: number): void {
    this.dispatch('engine_panic', { channel });
  }

  public playMetronomeClick(isDownbeat: boolean, when?: number): void {
    const note = isDownbeat ? 76 : 77;
    this.dispatch('engine_note_on', { channel: 9, note, velocity: 100, when });
    this.noteOff(9, note, when === undefined ? undefined : when + 0.06);
  }

  private async initializeNative(soundFontPath?: string): Promise<void> {
    this.scopeUnlisten = await listen<ScopeSnapshot>('studio://scope', (event) => {
      this.updateScope(event.payload);
    });
    this.statusUnlisten = await listen<NativeEngineStatus>('studio://engine-status', (event) => {
      this.updateNativeStatus(event.payload);
    });

    const status = await invoke<NativeEngineStatus>('engine_initialize', {
      soundFontPath: soundFontPath ?? null,
    });
    this.updateNativeStatus(status);
  }

  private updateScope(snapshot: ScopeSnapshot): void {
    const peakCount = snapshot.peaks.length;
    if (peakCount === 0) return;
    for (let index = 0; index < this.peaks.length; index++) {
      const sample = snapshot.peaks[Math.floor((index * peakCount) / this.peaks.length)] ?? 0;
      this.peaks[index] = Math.max(0, Math.min(255, Math.round(128 + sample * 127)));
    }
    this.activeVoiceCount = snapshot.activeVoiceCount;
    this.hasScopeData = true;
  }

  private updateNativeStatus(status: NativeEngineStatus): void {
    this.status = {
      backend: 'rust',
      sampleRateHz: status.sampleRateHz,
      outputDeviceName: status.outputDeviceName,
      soundFontLoaded: status.soundFontLoaded,
      soundFontName: status.soundFontName,
      message: status.message,
    };
    this.soundFontStatus = status.soundFontLoaded ? 'ready' : 'fallback';
    this.clockOffset = status.audioTimeSec - performance.now() / 1000;
    this.notifyStatus();
    if (status.status === 'ready') this.lastReportedError = null;
    if (status.status === 'error' && status.message) this.reportError(status.message);
  }

  private dispatch(command: string, payload: Record<string, unknown>): void {
    if (!this.initializePromise) {
      this.reportError('Native audio is not initialized yet');
      return;
    }
    void this.initializePromise
      .then(() => invoke(command, payload))
      .catch((error: unknown) => this.reportError(this.toErrorMessage(error)));
  }

  private notifyStatus(): void {
    for (const listener of this.statusListeners) listener();
  }

  private reportError(message: string): void {
    if (message === this.lastReportedError) return;
    this.lastReportedError = message;
    for (const listener of this.errorListeners) listener(message);
  }

  private toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  public dispose(): void {
    this.scopeUnlisten?.();
    this.statusUnlisten?.();
    this.scopeUnlisten = null;
    this.statusUnlisten = null;
  }
}
