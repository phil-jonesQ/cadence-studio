export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface NoteEventCallbacks {
  onNoteOn: (note: number, velocity: number, source: 'midi' | 'qwerty' | 'pointer', midiChannel?: number) => void;
  onNoteOff: (note: number, source: 'midi' | 'qwerty' | 'pointer', midiChannel?: number) => void;
  onOctaveChange?: (octave: number) => void;
  onDevicesChange?: (devices: MidiDeviceInfo[], supported: boolean, error?: string) => void;
}

// Semitone offsets from C of the current base octave (default baseOctave = 4 -> C4 = MIDI 60)
export const QWERTY_KEY_MAP: Record<string, { offset: number; label: string; isBlack: boolean }> = {
  z: { offset: 0, label: 'Z', isBlack: false },
  s: { offset: 1, label: 'S', isBlack: true },
  x: { offset: 2, label: 'X', isBlack: false },
  d: { offset: 3, label: 'D', isBlack: true },
  c: { offset: 4, label: 'C', isBlack: false },
  v: { offset: 5, label: 'V', isBlack: false },
  g: { offset: 6, label: 'G', isBlack: true },
  b: { offset: 7, label: 'B', isBlack: false },
  h: { offset: 8, label: 'H', isBlack: true },
  n: { offset: 9, label: 'N', isBlack: false },
  j: { offset: 10, label: 'J', isBlack: true },
  m: { offset: 11, label: 'M', isBlack: false },
  ',': { offset: 12, label: ',', isBlack: false },
};

export class MidiInputManager {
  private midiAccess: MIDIAccess | null = null;
  private callbacks: NoteEventCallbacks;
  private baseOctave = 4;
  private qwertyVelocity = 104;
  private activeQwertyNotes = new Map<string, number>();
  private boundKeyDown: (e: KeyboardEvent) => void;
  private boundKeyUp: (e: KeyboardEvent) => void;
  private boundBlur: () => void;
  private selectedDeviceId: string | 'all' = 'all';

  constructor(callbacks: NoteEventCallbacks) {
    this.callbacks = callbacks;
    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundKeyUp = this.handleKeyUp.bind(this);
    this.boundBlur = this.releaseAllQwerty.bind(this);
  }

  public async init(): Promise<void> {
    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);

    if (!('requestMIDIAccess' in navigator)) {
      this.callbacks.onDevicesChange?.([], false, 'Web MIDI API is not supported in this browser');
      return;
    }

    try {
      this.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
      this.attachMidiListeners();
      this.midiAccess.onstatechange = () => {
        this.attachMidiListeners();
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'MIDI access denied';
      this.callbacks.onDevicesChange?.([], true, msg);
    }
  }

  public destroy(): void {
    window.removeEventListener('keydown', this.boundKeyDown);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('blur', this.boundBlur);
    this.releaseAllQwerty();

    if (this.midiAccess) {
      this.midiAccess.onstatechange = null;
      for (const input of this.midiAccess.inputs.values()) {
        input.onmidimessage = null;
      }
    }
  }

  public setBaseOctave(octave: number): number {
    const clamped = Math.max(1, Math.min(7, octave));
    if (clamped !== this.baseOctave) {
      this.baseOctave = clamped;
      this.callbacks.onOctaveChange?.(clamped);
    }
    return this.baseOctave;
  }

  public getBaseOctave(): number {
    return this.baseOctave;
  }

  public setSelectedDeviceId(deviceId: string | 'all'): void {
    this.selectedDeviceId = deviceId;
    this.attachMidiListeners();
  }

  public getSelectedDeviceId(): string | 'all' {
    return this.selectedDeviceId;
  }

  private attachMidiListeners(): void {
    if (!this.midiAccess) return;
    const devices: MidiDeviceInfo[] = [];

    for (const input of this.midiAccess.inputs.values()) {
      const isConnected = input.state === 'connected';
      if (isConnected) {
        devices.push({
          id: input.id,
          name: input.name || 'USB MIDI Device',
          manufacturer: input.manufacturer || 'Generic',
          state: input.state,
        });
      }

      if (isConnected && (this.selectedDeviceId === 'all' || this.selectedDeviceId === input.id)) {
        input.onmidimessage = (event: MIDIMessageEvent) => this.handleMidiMessage(event);
      } else {
        input.onmidimessage = null;
      }
    }

    this.callbacks.onDevicesChange?.(devices, true);
  }

  private handleMidiMessage(event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length < 2) return;

    const status = data[0];
    const command = status & 0xf0;
    const channel = status & 0x0f;
    const note = data[1];
    const velocity = data.length > 2 ? data[2] : 0;

    if (command === 0x90 && velocity > 0) {
      this.callbacks.onNoteOn(note, velocity, 'midi', channel);
    } else if (command === 0x80 || (command === 0x90 && velocity === 0)) {
      this.callbacks.onNoteOff(note, 'midi', channel);
    }
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.repeat) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const target = e.target as HTMLElement | null;
    if (target) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        return;
      }
    }

    if (e.key === '[') {
      e.preventDefault();
      this.setBaseOctave(this.baseOctave - 1);
      return;
    }
    if (e.key === ']') {
      e.preventDefault();
      this.setBaseOctave(this.baseOctave + 1);
      return;
    }

    const key = e.key.toLowerCase();
    const mapping = QWERTY_KEY_MAP[key];
    if (!mapping) return;

    e.preventDefault();
    if (this.activeQwertyNotes.has(key)) return;

    const midiNote = (this.baseOctave + 1) * 12 + mapping.offset;
    if (midiNote < 0 || midiNote > 127) return;

    this.activeQwertyNotes.set(key, midiNote);
    this.callbacks.onNoteOn(midiNote, this.qwertyVelocity, 'qwerty');
  }

  private handleKeyUp(e: KeyboardEvent): void {
    const key = e.key.toLowerCase();
    const midiNote = this.activeQwertyNotes.get(key);
    if (midiNote === undefined) return;

    this.activeQwertyNotes.delete(key);
    this.callbacks.onNoteOff(midiNote, 'qwerty');
  }

  public releaseAllQwerty(): void {
    for (const [, midiNote] of this.activeQwertyNotes) {
      this.callbacks.onNoteOff(midiNote, 'qwerty');
    }
    this.activeQwertyNotes.clear();
  }
}
