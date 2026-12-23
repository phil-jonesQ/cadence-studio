import type {
  MidiDeviceInfo,
  MidiInputBackend,
  MidiPortInfo,
  NoteEventCallbacks,
} from './engine/contracts';

export type { MidiDeviceInfo, MidiPortInfo, NoteEventCallbacks } from './engine/contracts';

export interface QwertyKeyMapping {
  code: string;
  offset: number;
  label: string;
  isBlack: boolean;
}

// Semitone offsets from C of the current base octave (default baseOctave = 4 -> C4 = MIDI 60)
// Spans UK ISO bottom two rows from '\' (C) through Right Shift (G5) and '#' (G#5)
export const QWERTY_KEY_MAP: QwertyKeyMapping[] = [
  { code: 'IntlBackslash', offset: 0, label: '\\', isBlack: false },
  { code: 'KeyA', offset: 1, label: 'A', isBlack: true },
  { code: 'KeyZ', offset: 2, label: 'Z', isBlack: false },
  { code: 'KeyS', offset: 3, label: 'S', isBlack: true },
  { code: 'KeyX', offset: 4, label: 'X', isBlack: false },
  { code: 'KeyC', offset: 5, label: 'C', isBlack: false },
  { code: 'KeyF', offset: 6, label: 'F', isBlack: true },
  { code: 'KeyV', offset: 7, label: 'V', isBlack: false },
  { code: 'KeyG', offset: 8, label: 'G', isBlack: true },
  { code: 'KeyB', offset: 9, label: 'B', isBlack: false },
  { code: 'KeyH', offset: 10, label: 'H', isBlack: true },
  { code: 'KeyN', offset: 11, label: 'N', isBlack: false },
  { code: 'KeyM', offset: 12, label: 'M', isBlack: false },
  { code: 'KeyK', offset: 13, label: 'K', isBlack: true },
  { code: 'Comma', offset: 14, label: ',', isBlack: false },
  { code: 'KeyL', offset: 15, label: 'L', isBlack: true },
  { code: 'Period', offset: 16, label: '.', isBlack: false },
  { code: 'Slash', offset: 17, label: '/', isBlack: false },
  { code: 'Quote', offset: 18, label: "'", isBlack: true },
  { code: 'ShiftRight', offset: 19, label: 'R⇧', isBlack: false },
  { code: 'Backslash', offset: 20, label: '#', isBlack: true },
];

const QWERTY_BY_CODE = new Map<string, QwertyKeyMapping>(
  QWERTY_KEY_MAP.map((item) => [item.code, item])
);

function resolveQwertyMapping(e: KeyboardEvent): QwertyKeyMapping | undefined {
  if (e.key === '#' || e.key === '~') {
    return QWERTY_BY_CODE.get('Backslash');
  }
  if (e.code === 'IntlBackslash') {
    return QWERTY_BY_CODE.get('IntlBackslash');
  }
  if (e.code === 'Backslash') {
    // On US ANSI keyboards '\' shares Backslash code; on UK ISO '#' uses Backslash code
    return e.key === '\\'
      ? QWERTY_BY_CODE.get('IntlBackslash')
      : QWERTY_BY_CODE.get('Backslash');
  }
  return QWERTY_BY_CODE.get(e.code);
}

export class MidiInputManager implements MidiInputBackend {
  private midiAccess: MIDIAccess | null = null;
  private callbacks: NoteEventCallbacks;
  private baseOctave = 4;
  private qwertyVelocity = 104;
  private activeQwertyNotes = new Map<string, number>();
  private keyboardInitialized = false;
  private boundKeyDown: (e: KeyboardEvent) => void;
  private boundKeyUp: (e: KeyboardEvent) => void;
  private boundBlur: () => void;
  private selectedDeviceId: string | 'all' = 'all';
  private selectedOutputId: string | null = null;

  constructor(callbacks: NoteEventCallbacks) {
    this.callbacks = callbacks;
    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundKeyUp = this.handleKeyUp.bind(this);
    this.boundBlur = this.releaseAllQwerty.bind(this);
  }

  public async init(): Promise<void> {
    this.initKeyboard();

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

  public initKeyboard(): void {
    if (this.keyboardInitialized) return;
    window.addEventListener('keydown', this.boundKeyDown, true);
    window.addEventListener('keyup', this.boundKeyUp, true);
    window.addEventListener('blur', this.boundBlur);
    this.keyboardInitialized = true;
  }

  public destroy(): void {
    if (this.keyboardInitialized) {
      window.removeEventListener('keydown', this.boundKeyDown, true);
      window.removeEventListener('keyup', this.boundKeyUp, true);
      window.removeEventListener('blur', this.boundBlur);
      this.keyboardInitialized = false;
    }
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

  public listPorts(): MidiPortInfo[] {
    if (!this.midiAccess) return [];
    const inputs = Array.from(this.midiAccess.inputs.values()).map((port) => ({
      id: port.id,
      name: port.name || 'USB MIDI Device',
      manufacturer: port.manufacturer || 'Generic',
      state: port.state,
      direction: 'input' as const,
    }));
    const outputs = Array.from(this.midiAccess.outputs.values()).map((port) => ({
      id: port.id,
      name: port.name || 'USB MIDI Device',
      manufacturer: port.manufacturer || 'Generic',
      state: port.state,
      direction: 'output' as const,
    }));
    return [...inputs, ...outputs];
  }

  public setSelectedOutputId(deviceId: string | null): void {
    if (deviceId !== null && !this.midiAccess?.outputs.has(deviceId)) {
      throw new Error(`MIDI output "${deviceId}" is not available`);
    }
    this.selectedOutputId = deviceId;
  }

  public getSelectedOutputId(): string | null {
    return this.selectedOutputId;
  }

  public sendNoteOn(channel: number, note: number, velocity: number): void {
    this.sendOutputMessage(0x90, channel, note, velocity);
  }

  public sendNoteOff(channel: number, note: number): void {
    this.sendOutputMessage(0x80, channel, note, 0);
  }

  private sendOutputMessage(command: number, channel: number, note: number, velocity: number): void {
    if (!this.midiAccess || !this.selectedOutputId) {
      throw new Error('No MIDI output is selected');
    }
    if (!Number.isInteger(channel) || channel < 0 || channel > 15) {
      throw new RangeError('MIDI channel must be between 0 and 15');
    }
    if (!Number.isInteger(note) || note < 0 || note > 127) {
      throw new RangeError('MIDI note must be between 0 and 127');
    }
    if (!Number.isInteger(velocity) || velocity < 0 || velocity > 127) {
      throw new RangeError('MIDI velocity must be between 0 and 127');
    }
    const output = this.midiAccess.outputs.get(this.selectedOutputId);
    if (!output || output.state !== 'connected') {
      throw new Error(`MIDI output "${this.selectedOutputId}" is disconnected`);
    }
    output.send([command | channel, note, velocity]);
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

    if (e.key === '[' || e.code === 'BracketLeft') {
      e.preventDefault();
      this.setBaseOctave(this.baseOctave - 1);
      return;
    }
    if (e.key === ']' || e.code === 'BracketRight') {
      e.preventDefault();
      this.setBaseOctave(this.baseOctave + 1);
      return;
    }

    const mapping = resolveQwertyMapping(e);
    if (!mapping) return;

    e.preventDefault();
    if (this.activeQwertyNotes.has(e.code)) return;

    const midiNote = (this.baseOctave + 1) * 12 + mapping.offset;
    if (midiNote < 0 || midiNote > 127) return;

    this.activeQwertyNotes.set(e.code, midiNote);
    this.callbacks.onNoteOn(midiNote, this.qwertyVelocity, 'qwerty');
  }

  private handleKeyUp(e: KeyboardEvent): void {
    const midiNote = this.activeQwertyNotes.get(e.code);
    if (midiNote === undefined) return;

    this.activeQwertyNotes.delete(e.code);
    this.callbacks.onNoteOff(midiNote, 'qwerty');
  }

  public releaseAllQwerty(): void {
    for (const [, midiNote] of this.activeQwertyNotes) {
      this.callbacks.onNoteOff(midiNote, 'qwerty');
    }
    this.activeQwertyNotes.clear();
  }
}
