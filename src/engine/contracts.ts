export interface InstrumentPreset {
  id: string;
  name: string;
  program: number;
  category: 'Piano' | 'Organ' | 'Guitar' | 'Bass' | 'Strings' | 'Brass' | 'Wind' | 'Synth' | 'Drums';
  soundfontSlug: string;
  isDrum?: boolean;
  adsr: {
    attack: number;
    decay: number;
    sustain: number;
    release: number;
  };
  synth: {
    type: OscillatorType;
    detuneCents: number;
    filterHz: number;
    subOsc?: boolean;
  };
}

export type SoundFontStatus = 'idle' | 'loading' | 'ready' | 'fallback';
export type QuantizeGrid = 'off' | '1/4' | '1/8' | '1/16' | '1/32';

export interface AudioEngineStatus {
  backend: 'web' | 'rust';
  sampleRateHz: number | null;
  outputDeviceName: string;
  soundFontLoaded: boolean;
  soundFontName: string;
  message?: string;
}

export interface SequencerNote {
  id: string;
  note: number;
  velocity: number;
  startTime: number;
  duration: number;
  channel: number;
}

export interface TrackState {
  channel: number;
  name: string;
  instrumentId: string;
  volume: number;
  muted: boolean;
  solo: boolean;
  armed: boolean;
  notes: SequencerNote[];
}

export interface SectionClipboardItem {
  channel: number;
  note: number;
  velocity: number;
  offsetBeats: number;
  durationBeats: number;
}

export interface SectionClipboard {
  spanBeats: number;
  allTracks: boolean;
  sourceChannel: number;
  items: SectionClipboardItem[];
}

export interface TransportSnapshot {
  projectName: string;
  isPlaying: boolean;
  isRecording: boolean;
  playheadSec: number;
  totalDurationSec: number;
  referenceDurationSec: number;
  arrangementBars: number;
  bpm: number;
  metronomeEnabled: boolean;
  quantize: QuantizeGrid;
  loopEnabled: boolean;
  currentBar: number;
  currentBeat: number;
  activeNotes?: number[];
}

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface MidiPortInfo extends MidiDeviceInfo {
  direction: 'input' | 'output';
}

export interface NoteEventCallbacks {
  onNoteOn: (
    note: number,
    velocity: number,
    source: 'midi' | 'qwerty' | 'pointer',
    midiChannel?: number,
    nativeRouted?: boolean
  ) => void;
  onNoteOff: (
    note: number,
    source: 'midi' | 'qwerty' | 'pointer',
    midiChannel?: number,
    nativeRouted?: boolean
  ) => void;
  onOctaveChange?: (octave: number) => void;
  onDevicesChange?: (devices: MidiDeviceInfo[], supported: boolean, error?: string) => void;
  onError?: (message: string) => void;
}

export interface AudioBackend {
  getEngineStatus(): AudioEngineStatus;
  getCurrentTime(): number;
  getActiveVoiceCount(): number;
  getOutputLevel(): number;
  getWaveformData(target: Uint8Array<ArrayBuffer>): boolean;
  subscribeStatus(listener: () => void): () => void;
  getInstrumentStatus(instrumentId: string): SoundFontStatus;
  setMasterVolume(volume: number): void;
  setProgram(channel: number, program: number): void;
  updateChannelMix(channel: number, volume: number, muted: boolean, solo: boolean): void;
  loadSoundFont(path: string): Promise<string>;
  preloadInstrument(instrument: InstrumentPreset): Promise<SoundFontStatus>;
  hasAllNotesDecoded(targets: Array<{ instrument: InstrumentPreset; notes: number[] }>): boolean;
  prepareTracksForPlayback(
    targets: Array<{ instrument: InstrumentPreset; notes: number[] }>,
    timeoutMs?: number
  ): Promise<void>;
  noteOn(channel: number, note: number, velocity: number, instrument: InstrumentPreset, when?: number): void;
  noteOff(channel: number, note: number, when?: number): void;
  panic(channel?: number): void;
  playMetronomeClick(isDownbeat: boolean, when?: number): void;
}

export interface MidiInputBackend {
  init(): Promise<void>;
  destroy(): void;
  releaseAllQwerty(): void;
  listPorts(): MidiPortInfo[];
  setBaseOctave(octave: number): number;
  getBaseOctave(): number;
  setSelectedDeviceId(deviceId: string | 'all'): void;
  getSelectedDeviceId(): string | 'all';
  setSelectedOutputId(deviceId: string | null): void;
  getSelectedOutputId(): string | null;
  sendNoteOn(channel: number, note: number, velocity: number): void;
  sendNoteOff(channel: number, note: number): void;
}

export interface SequencerBackend {
  subscribe(listener: () => void): () => void;
  subscribeVisuals(listener: () => void): () => void;
  getTracks(): TrackState[];
  getArmedTracks(): TrackState[];
  getPrimaryArmedTrack(): TrackState;
  getActiveVisualNotes(): Set<number>;
  getTransport(): TransportSnapshot;
  getReferenceDurationSec(): number;
  getArrangementBars(): number;
  addArrangementBars(bars?: number): number;
  getTotalDurationSec(): number;
  getReferenceBpm(): number;
  beatsToRefSec(beats: number): number;
  refSecToBeats(sec: number): number;
  getPlayheadBeats(): number;
  seekBeats(beats: number): void;
  pushUndoSnapshot(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): boolean;
  redo(): boolean;
  auditionNote(channel: number, note: number, velocity?: number, durationMs?: number): void;
  addNote(channel: number, note: number, velocity: number, startBeats: number, durationBeats: number): string | null;
  updateNotes(
    channel: number,
    updates: Array<{ id: string; note?: number; startTime?: number; duration?: number; velocity?: number }>,
    recordUndo?: boolean
  ): void;
  deleteNotes(channel: number, ids: Set<string>): void;
  insertNotes(
    channel: number,
    items: Array<{ note: number; velocity: number; startTime: number; duration: number }>
  ): string[];
  quantizeNotes(
    channel: number,
    ids: Set<string> | null,
    grid: '1/4' | '1/8' | '1/16' | '1/32'
  ): number;
  trimLeadingSilence(channel: number): void;
  trimTrackToRange(channel: number, startBeats: number, endBeats: number, shiftToStart?: boolean): void;
  copySection(startBeats: number, endBeats: number, channels: number[] | null): SectionClipboard;
  pasteSection(clipboard: SectionClipboard, targetStartBeats: number, targetChannel?: number): number;
  duplicateSection(
    startBeats: number,
    endBeats: number,
    channels: number[] | null
  ): { copied: number; pasted: number; nextStartBeats: number; nextEndBeats: number };
  clearSection(startBeats: number, endBeats: number, channels: number[] | null): number;
  setBpm(nextBpm: number): void;
  setMetronomeEnabled(enabled: boolean): void;
  setLoopEnabled(enabled: boolean): void;
  setQuantize(quantize: QuantizeGrid): void;
  setProjectName(name: string): void;
  setTrackName(channel: number, name: string): void;
  setTrackInstrument(channel: number, instrumentId: string): void;
  setTrackVolume(channel: number, volume: number): void;
  toggleTrackMute(channel: number): void;
  toggleTrackSolo(channel: number): void;
  setTrackArmed(channel: number, exclusive?: boolean): void;
  clearTrack(channel: number): void;
  clearAllTracks(): void;
  handleLiveNoteOn(
    note: number,
    velocity: number,
    sourceChannel?: number,
    nativeRouted?: boolean
  ): void;
  handleLiveNoteOff(note: number, sourceChannel?: number, nativeRouted?: boolean): void;
  play(): void;
  pause(): void;
  stop(resetToStart?: boolean): void;
  toggleRecord(): void;
  seek(targetSec: number): void;
  importMidiFile(
    fileName: string,
    bytes: number[]
  ): Promise<{ trackCount: number; noteCount: number; name: string }>;
  exportMidiData(titleOverride?: string): number[] | Promise<number[]>;
  loadDemoArrangement(): void;
}

export interface StudioBackend {
  readonly audio: AudioBackend;
  readonly sequencer: SequencerBackend;
  createMidiInputBackend(callbacks: NoteEventCallbacks): MidiInputBackend;
  initialize(soundFontPath?: string): Promise<void>;
  subscribeErrors(listener: (message: string) => void): () => void;
}
