import { LowLatencyAudioEngine } from '../audio';
import { MidiInputManager } from '../midi';
import { SixteenTrackSequencer } from '../sequencer';
import type { NoteEventCallbacks, StudioBackend } from './contracts';

export class WebStudioBackend implements StudioBackend {
  public readonly audio = new LowLatencyAudioEngine();
  public readonly sequencer = new SixteenTrackSequencer(this.audio);
  private readonly errorListeners = new Set<(message: string) => void>();

  public createMidiInputBackend(callbacks: NoteEventCallbacks): MidiInputManager {
    return new MidiInputManager(callbacks);
  }

  public async initialize(_soundFontPath?: string): Promise<void> {}

  public subscribeErrors(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }
}
