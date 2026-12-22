import { getInstrumentById } from '../sequencer';
import type { NoteEventCallbacks, StudioBackend } from './contracts';
import { TauriAudioEngine } from './tauri-audio-engine';
import { TauriMidiInputManager } from './tauri-midi-input';
import { TauriSequencerBackend } from './tauri-sequencer';

export class TauriRustBackend implements StudioBackend {
  public readonly audio = new TauriAudioEngine();
  public readonly sequencer = new TauriSequencerBackend(this.audio);
  private initializePromise: Promise<void> | null = null;

  public createMidiInputBackend(callbacks: NoteEventCallbacks): TauriMidiInputManager {
    return new TauriMidiInputManager(callbacks);
  }

  public async initialize(soundFontPath?: string): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = this.initializeNative(soundFontPath);
      this.sequencer.setBackendReady(this.initializePromise);
    }
    return this.initializePromise;
  }

  public subscribeErrors(listener: (message: string) => void): () => void {
    const unsubscribeAudio = this.audio.subscribeErrors(listener);
    const unsubscribeSequencer = this.sequencer.subscribeErrors(listener);
    return () => {
      unsubscribeAudio();
      unsubscribeSequencer();
    };
  }

  private async initializeNative(soundFontPath?: string): Promise<void> {
    await this.audio.initialize(soundFontPath);
    await this.sequencer.initialize();
    this.audio.setMasterVolume(0.85);
    for (const track of this.sequencer.getTracks()) {
      this.audio.setProgram(track.channel, getInstrumentById(track.instrumentId).program);
      this.audio.updateChannelMix(track.channel, track.volume, track.muted, track.solo);
    }
  }
}
