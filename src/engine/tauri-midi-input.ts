import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { MidiInputManager } from '../midi';
import type {
  MidiDeviceInfo,
  MidiInputBackend,
  MidiPortInfo,
  NoteEventCallbacks,
} from './contracts';

type NativeMidiPort = MidiPortInfo;

interface NativeMidiPorts {
  inputs: NativeMidiPort[];
  outputs: NativeMidiPort[];
}

interface NativeMidiInputEvent {
  kind: 'noteOn' | 'noteOff';
  channel: number;
  note: number;
  velocity: number;
}

export class TauriMidiInputManager implements MidiInputBackend {
  private readonly callbacks: NoteEventCallbacks;
  private readonly keyboard: MidiInputManager;
  private ports: MidiPortInfo[] = [];
  private selectedDeviceId: string | 'all' = 'all';
  private selectedOutputId: string | null = null;
  private inputUnlisten: UnlistenFn | null = null;
  private portsUnlisten: UnlistenFn | null = null;
  private errorUnlisten: UnlistenFn | null = null;

  constructor(callbacks: NoteEventCallbacks) {
    this.callbacks = callbacks;
    this.keyboard = new MidiInputManager(callbacks);
  }

  public async init(): Promise<void> {
    this.keyboard.initKeyboard();
    try {
      this.inputUnlisten = await listen<NativeMidiInputEvent>('midi://input-event', ({ payload }) => {
        if (payload.kind === 'noteOn') {
          this.callbacks.onNoteOn(payload.note, payload.velocity, 'midi', payload.channel, true);
        } else {
          this.callbacks.onNoteOff(payload.note, 'midi', payload.channel, true);
        }
      });
      this.portsUnlisten = await listen<NativeMidiPorts>('midi://ports-changed', ({ payload }) => {
        this.updatePorts(payload);
      });
      this.errorUnlisten = await listen<string>('studio://midi-error', ({ payload }) => {
        this.callbacks.onError?.(payload);
      });

      const ports = await invoke<NativeMidiPorts>('midi_list_ports');
      this.updatePorts(ports);
      await invoke('midi_select_input', { id: null });
    } catch (error) {
      const message = this.toErrorMessage(error);
      this.callbacks.onDevicesChange?.([], true, message);
      this.callbacks.onError?.(`MIDI initialization failed: ${message}`);
    }
  }

  public destroy(): void {
    this.keyboard.destroy();
    this.inputUnlisten?.();
    this.portsUnlisten?.();
    this.errorUnlisten?.();
    this.inputUnlisten = null;
    this.portsUnlisten = null;
    this.errorUnlisten = null;
    void invoke('midi_disconnect_inputs').catch((error: unknown) => {
      this.callbacks.onError?.(`Could not disconnect MIDI input: ${this.toErrorMessage(error)}`);
    });
  }

  public releaseAllQwerty(): void {
    this.keyboard.releaseAllQwerty();
  }

  public listPorts(): MidiPortInfo[] {
    return [...this.ports];
  }

  public setBaseOctave(octave: number): number {
    return this.keyboard.setBaseOctave(octave);
  }

  public getBaseOctave(): number {
    return this.keyboard.getBaseOctave();
  }

  public setSelectedDeviceId(deviceId: string | 'all'): void {
    this.selectedDeviceId = deviceId;
    void invoke('midi_select_input', { id: deviceId === 'all' ? null : deviceId }).catch(
      (error: unknown) => this.callbacks.onError?.(this.toErrorMessage(error))
    );
  }

  public getSelectedDeviceId(): string | 'all' {
    return this.selectedDeviceId;
  }

  public setSelectedOutputId(deviceId: string | null): void {
    this.selectedOutputId = deviceId;
    void invoke('midi_select_output', { id: deviceId }).catch((error: unknown) =>
      this.callbacks.onError?.(this.toErrorMessage(error))
    );
  }

  public getSelectedOutputId(): string | null {
    return this.selectedOutputId;
  }

  public sendNoteOn(channel: number, note: number, velocity: number): void {
    this.sendOutput('midi_output_note_on', { channel, note, velocity });
  }

  public sendNoteOff(channel: number, note: number): void {
    this.sendOutput('midi_output_note_off', { channel, note });
  }

  private sendOutput(command: string, payload: Record<string, number>): void {
    void invoke(command, payload).catch((error: unknown) =>
      this.callbacks.onError?.(this.toErrorMessage(error))
    );
  }

  private updatePorts(ports: NativeMidiPorts): void {
    this.ports = [...ports.inputs, ...ports.outputs];
    const inputs: MidiDeviceInfo[] = ports.inputs.map(({ id, name, manufacturer, state }) => ({
      id,
      name,
      manufacturer,
      state,
    }));
    this.callbacks.onDevicesChange?.(inputs, true);

    if (
      this.selectedDeviceId !== 'all' &&
      !ports.inputs.some((port) => port.id === this.selectedDeviceId)
    ) {
      this.selectedDeviceId = 'all';
      void invoke('midi_select_input', { id: null }).catch((error: unknown) =>
        this.callbacks.onError?.(this.toErrorMessage(error))
      );
    }
    if (this.selectedOutputId && !ports.outputs.some((port) => port.id === this.selectedOutputId)) {
      this.selectedOutputId = null;
      void invoke('midi_select_output', { id: null }).catch((error: unknown) =>
        this.callbacks.onError?.(this.toErrorMessage(error))
      );
    }
  }

  private toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
