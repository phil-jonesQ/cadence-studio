import { Midi } from '@tonejs/midi';
import {
  GM_INSTRUMENTS,
  findInstrumentByProgram,
} from './audio';
import type {
  AudioBackend,
  InstrumentPreset,
  QuantizeGrid,
  SectionClipboard,
  SectionClipboardItem,
  SequencerBackend,
  SequencerNote,
  TrackState,
  TransportSnapshot,
} from './engine/contracts';

export type {
  QuantizeGrid,
  SectionClipboard,
  SectionClipboardItem,
  SequencerNote,
  TrackState,
  TransportSnapshot,
} from './engine/contracts';

interface PendingRecordedNote {
  note: number;
  velocity: number;
  startSec: number;
}

const DEFAULT_CHANNEL_INSTRUMENTS: string[] = [
  'acoustic_grand_piano', // Ch 1
  'electric_piano_1',     // Ch 2
  'synth_bass_1',         // Ch 3
  'lead_2_sawtooth',      // Ch 4
  'string_ensemble_1',    // Ch 5
  'acoustic_guitar_nylon',// Ch 6
  'drawbar_organ',        // Ch 7
  'pad_2_warm',           // Ch 8
  'trumpet',              // Ch 9
  'standard_drum_kit',    // Ch 10 (GM Drums)
  'marimba',              // Ch 11
  'tenor_sax',            // Ch 12
  'flute',                // Ch 13
  'electric_guitar_clean',// Ch 14
  'acoustic_bass',        // Ch 15
  'harpsichord',          // Ch 16
];

let noteIdCounter = 1;
function nextNoteId(): string {
  return `n_${noteIdCounter++}`;
}

export function getInstrumentById(id: string): InstrumentPreset {
  const instrument = GM_INSTRUMENTS.find((inst) => inst.id === id);
  if (instrument) return instrument;

  const gmProgram = /^gm_program_(\d{1,3})$/.exec(id);
  if (gmProgram) {
    const program = Number(gmProgram[1]);
    if (program >= 0 && program <= 127) {
      return { ...findInstrumentByProgram(program), id, program };
    }
  }
  return GM_INSTRUMENTS[0];
}

export class SixteenTrackSequencer implements SequencerBackend {
  private audio: AudioBackend;
  private tracks: TrackState[];
  private projectName = 'Untitled Session';
  private bpm = 120;
  private referenceBpm = 120;
  private isPlaying = false;
  private isRecording = false;
  private metronomeEnabled = true;
  private loopEnabled = false;
  private quantize: QuantizeGrid = '1/16';

  private playheadSec = 0; // Song position in real seconds at current bpm
  private lastTickPerformanceMs = 0;
  private lastScheduledSongSec = 0;
  private nextMetroBeat = 0;
  private schedulerTimer: number | null = null;

  private scheduledNoteIds = new Set<string>();
  private activePlaybackNotes = new Map<number, number>(); // midiNote -> refCount
  private activeLiveNotes = new Map<number, number>(); // midiNote -> refCount
  private nativeActiveNotes = new Set<number>();
  private nativeTransport: TransportSnapshot | null = null;
  private pendingRecordedNotes = new Map<number, PendingRecordedNote>();
  private activeVisualTimeouts: number[] = [];
  private recordedInPass = false;
  private playRequestToken = 0;
  private isPreparingPlay = false;
  private minArrangementBars = 8;

  private undoStack: Array<SequencerNote[][]> = [];
  private redoStack: Array<SequencerNote[][]> = [];

  private listeners = new Set<() => void>();
  private visualListeners = new Set<() => void>();

  constructor(audio: AudioBackend) {
    this.audio = audio;
    this.tracks = Array.from({ length: 16 }, (_, ch) => ({
      channel: ch,
      name: ch === 9 ? 'Drums' : `Track ${ch + 1}`,
      instrumentId: DEFAULT_CHANNEL_INSTRUMENTS[ch] ?? 'acoustic_grand_piano',
      volume: 0.82,
      muted: false,
      solo: false,
      armed: ch === 0,
      notes: [],
    }));
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public subscribeVisuals(listener: () => void): () => void {
    this.visualListeners.add(listener);
    return () => this.visualListeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private emitVisuals(): void {
    for (const l of this.visualListeners) l();
  }

  public getTracks(): TrackState[] {
    return this.tracks;
  }

  public getArmedTracks(): TrackState[] {
    const armed = this.tracks.filter((t) => t.armed);
    return armed.length > 0 ? armed : [this.tracks[0]];
  }

  public getPrimaryArmedTrack(): TrackState {
    return this.getArmedTracks()[0];
  }

  public getActiveVisualNotes(): Set<number> {
    const result = new Set<number>(this.nativeActiveNotes);
    for (const [note, count] of this.activeLiveNotes) {
      if (count > 0) result.add(note);
    }
    for (const [note, count] of this.activePlaybackNotes) {
      if (count > 0) result.add(note);
    }
    return result;
  }

  public getTransport(): TransportSnapshot {
    if (this.nativeTransport) {
      return {
        ...this.nativeTransport,
        projectName: this.projectName,
        referenceDurationSec: this.getReferenceDurationSec(),
        totalDurationSec: this.getTotalDurationSec(),
        arrangementBars: this.getArrangementBars(),
      };
    }
    const referenceDurationSec = this.getReferenceDurationSec();
    const totalDurationSec = referenceDurationSec * (this.referenceBpm / this.bpm);
    const beatSec = 60 / this.bpm;
    const totalBeats = this.playheadSec / beatSec;
    const currentBar = Math.floor(totalBeats / 4) + 1;
    const currentBeat = Math.floor(totalBeats % 4) + 1;

    return {
      projectName: this.projectName,
      isPlaying: this.isPlaying,
      isRecording: this.isRecording,
      playheadSec: this.playheadSec,
      totalDurationSec,
      referenceDurationSec,
      arrangementBars: this.getArrangementBars(),
      bpm: this.bpm,
      metronomeEnabled: this.metronomeEnabled,
      quantize: this.quantize,
      loopEnabled: this.loopEnabled,
      currentBar,
      currentBeat,
    };
  }

  public getReferenceDurationSec(): number {
    let maxEnd = 0;
    for (const track of this.tracks) {
      for (const n of track.notes) {
        const end = n.startTime + n.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return maxEnd;
  }

  public getArrangementBars(): number {
    const songBeats = this.refSecToBeats(this.getReferenceDurationSec());
    const songBars = songBeats > 0.001 ? Math.ceil(songBeats / 4) : 0;
    return Math.min(256, Math.max(this.minArrangementBars, songBars));
  }

  public addArrangementBars(bars = 4): number {
    const next = Math.min(256, this.getArrangementBars() + Math.max(1, Math.round(bars)));
    this.minArrangementBars = next;
    this.emit();
    return next;
  }

  public getTotalDurationSec(): number {
    return this.getReferenceDurationSec() * (this.referenceBpm / this.bpm);
  }

  public getReferenceBpm(): number {
    return this.referenceBpm;
  }

  public beatsToRefSec(beats: number): number {
    return (beats * 60) / this.referenceBpm;
  }

  public refSecToBeats(sec: number): number {
    return (sec * this.referenceBpm) / 60;
  }

  private getLivePlayheadSec(): number {
    if (!this.isPlaying) return this.playheadSec;
    const elapsed = Math.max(0, Math.min(0.1, (performance.now() - this.lastTickPerformanceMs) / 1000));
    return this.playheadSec + elapsed;
  }

  public getPlayheadBeats(): number {
    const transport = this.getTransport();
    return (transport.playheadSec * transport.bpm) / 60;
  }

  public seekBeats(beats: number): void {
    this.seek((Math.max(0, beats) * 60) / this.getTransport().bpm);
  }

  public replaceNativeProject(snapshot: {
    projectName: string;
    bpm: number;
    referenceBpm: number;
    arrangementBars: number;
    tracks: TrackState[];
  }): void {
    this.projectName = snapshot.projectName;
    this.bpm = snapshot.bpm;
    this.referenceBpm = snapshot.referenceBpm;
    this.minArrangementBars = snapshot.arrangementBars;
    this.tracks = snapshot.tracks.map((track) => ({
      ...track,
      notes: track.notes.map((note) => ({ ...note })),
    }));
    this.scheduledNoteIds.clear();
    this.emit();
  }

  public replaceNativeTransport(snapshot: TransportSnapshot): void {
    this.nativeTransport = { ...snapshot };
    this.isPlaying = snapshot.isPlaying;
    this.isRecording = snapshot.isRecording;
    this.playheadSec = snapshot.playheadSec;
    this.bpm = snapshot.bpm;
    this.metronomeEnabled = snapshot.metronomeEnabled;
    this.loopEnabled = snapshot.loopEnabled;
    this.quantize = snapshot.quantize;
    this.emit();
    this.emitVisuals();
  }

  public setNativeActiveNotes(notes: Iterable<number>): void {
    this.nativeActiveNotes = new Set(notes);
    this.emitVisuals();
  }

  private captureNotesSnapshot(): SequencerNote[][] {
    return this.tracks.map((t) => t.notes.map((n) => ({ ...n })));
  }

  public pushUndoSnapshot(): void {
    this.undoStack.push(this.captureNotesSnapshot());
    if (this.undoStack.length > 40) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(this.captureNotesSnapshot());
    for (let i = 0; i < this.tracks.length; i++) {
      this.tracks[i].notes = prev[i] ? prev[i].map((n) => ({ ...n })) : [];
    }
    this.scheduledNoteIds.clear();
    this.emit();
    return true;
  }

  public redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.captureNotesSnapshot());
    for (let i = 0; i < this.tracks.length; i++) {
      this.tracks[i].notes = next[i] ? next[i].map((n) => ({ ...n })) : [];
    }
    this.scheduledNoteIds.clear();
    this.emit();
    return true;
  }

  public auditionNote(channel: number, note: number, velocity = 100, durationMs = 170): void {
    const track = this.tracks[channel];
    if (!track) return;
    const inst = getInstrumentById(track.instrumentId);
    const start = this.audio.getCurrentTime();
    this.audio.noteOn(channel, note, velocity, inst, start);
    this.audio.noteOff(channel, note, start + durationMs / 1000);
  }

  public addNote(
    channel: number,
    note: number,
    velocity: number,
    startBeats: number,
    durationBeats: number
  ): string | null {
    const track = this.tracks[channel];
    if (!track) return null;
    this.pushUndoSnapshot();
    const id = nextNoteId();
    const nextNotes = [
      ...track.notes,
      {
        id,
        note: Math.max(0, Math.min(127, Math.round(note))),
        velocity: Math.max(1, Math.min(127, Math.round(velocity))),
        startTime: Math.max(0, this.beatsToRefSec(startBeats)),
        duration: Math.max(0.03, this.beatsToRefSec(durationBeats)),
        channel,
      },
    ];
    nextNotes.sort((a, b) => a.startTime - b.startTime);
    track.notes = nextNotes;
    this.emit();
    return id;
  }

  public updateNotes(
    channel: number,
    updates: Array<{
      id: string;
      note?: number;
      startTime?: number;
      duration?: number;
      velocity?: number;
    }>,
    recordUndo = false
  ): void {
    const track = this.tracks[channel];
    if (!track || updates.length === 0) return;
    if (recordUndo) {
      this.pushUndoSnapshot();
    }
    const byId = new Map(updates.map((u) => [u.id, u]));
    const nextNotes = track.notes.map((n) => {
      const u = byId.get(n.id);
      if (!u) return n;
      return {
        ...n,
        note: u.note !== undefined ? Math.max(0, Math.min(127, Math.round(u.note))) : n.note,
        startTime: u.startTime !== undefined ? Math.max(0, u.startTime) : n.startTime,
        duration: u.duration !== undefined ? Math.max(0.03, u.duration) : n.duration,
        velocity: u.velocity !== undefined ? Math.max(1, Math.min(127, Math.round(u.velocity))) : n.velocity,
      };
    });
    nextNotes.sort((a, b) => a.startTime - b.startTime);
    track.notes = nextNotes;
    this.emit();
  }

  public deleteNotes(channel: number, ids: Set<string>): void {
    const track = this.tracks[channel];
    if (!track || ids.size === 0) return;
    const before = track.notes.length;
    const filtered = track.notes.filter((n) => !ids.has(n.id));
    if (filtered.length === before) return;
    this.pushUndoSnapshot();
    track.notes = filtered;
    this.emit();
  }

  public insertNotes(
    channel: number,
    items: Array<{ note: number; velocity: number; startTime: number; duration: number }>
  ): string[] {
    const track = this.tracks[channel];
    if (!track || items.length === 0) return [];
    this.pushUndoSnapshot();
    const createdIds: string[] = [];
    const added: SequencerNote[] = [];
    for (const item of items) {
      const id = nextNoteId();
      createdIds.push(id);
      added.push({
        id,
        note: Math.max(0, Math.min(127, Math.round(item.note))),
        velocity: Math.max(1, Math.min(127, Math.round(item.velocity))),
        startTime: Math.max(0, item.startTime),
        duration: Math.max(0.03, item.duration),
        channel,
      });
    }
    const nextNotes = [...track.notes, ...added];
    nextNotes.sort((a, b) => a.startTime - b.startTime);
    track.notes = nextNotes;
    this.emit();
    return createdIds;
  }

  public quantizeNotes(
    channel: number,
    ids: Set<string> | null,
    grid: '1/4' | '1/8' | '1/16' | '1/32'
  ): number {
    const track = this.tracks[channel];
    if (!track || track.notes.length === 0) return 0;
    const denom = grid === '1/4' ? 1 : grid === '1/8' ? 2 : grid === '1/16' ? 4 : 8;
    const stepBeats = 1 / denom;
    let movedCount = 0;

    const nextNotes = track.notes.map((n) => {
      if (ids && ids.size > 0 && !ids.has(n.id)) return n;
      const startB = this.refSecToBeats(n.startTime);
      const snappedStart = Math.max(0, Math.round(startB / stepBeats) * stepBeats);
      const newStartTime = this.beatsToRefSec(snappedStart);
      if (Math.abs(newStartTime - n.startTime) > 0.0005) {
        movedCount++;
        return {
          ...n,
          startTime: newStartTime,
          duration: Math.max(0.03, n.duration),
        };
      }
      return n;
    });

    if (movedCount === 0) return 0;

    this.pushUndoSnapshot();
    nextNotes.sort((a, b) => a.startTime - b.startTime);
    track.notes = nextNotes;
    if (this.isPlaying) {
      this.scheduledNoteIds.clear();
    }
    this.emit();
    return movedCount;
  }

  public trimLeadingSilence(channel: number): void {
    const track = this.tracks[channel];
    if (!track || track.notes.length === 0) return;
    const minStart = track.notes.reduce((min, n) => Math.min(min, n.startTime), Infinity);
    if (!Number.isFinite(minStart) || minStart <= 0.001) return;
    this.pushUndoSnapshot();
    track.notes = track.notes.map((n) => ({
      ...n,
      startTime: Math.max(0, n.startTime - minStart),
    }));
    this.emit();
  }

  public trimTrackToRange(
    channel: number,
    startBeats: number,
    endBeats: number,
    shiftToStart = true
  ): void {
    const track = this.tracks[channel];
    if (!track || track.notes.length === 0) return;
    const minSec = Math.max(0, this.beatsToRefSec(Math.min(startBeats, endBeats)));
    const maxSec = Math.max(minSec + 0.05, this.beatsToRefSec(Math.max(startBeats, endBeats)));
    this.pushUndoSnapshot();
    const trimmed: SequencerNote[] = [];
    for (const n of track.notes) {
      const noteEnd = n.startTime + n.duration;
      if (noteEnd <= minSec || n.startTime >= maxSec) continue;
      const clampedStart = Math.max(minSec, n.startTime);
      const clampedEnd = Math.min(maxSec, noteEnd);
      const dur = clampedEnd - clampedStart;
      if (dur < 0.02) continue;
      trimmed.push({
        ...n,
        startTime: shiftToStart ? clampedStart - minSec : clampedStart,
        duration: dur,
      });
    }
    track.notes = trimmed;
    this.emit();
  }

  public copySection(
    startBeats: number,
    endBeats: number,
    channels: number[] | null
  ): SectionClipboard {
    const s = Math.max(0, Math.min(startBeats, endBeats));
    const e = Math.max(s + 0.25, Math.max(startBeats, endBeats));
    const items: SectionClipboardItem[] = [];
    const targetTracks =
      channels === null
        ? this.tracks
        : channels.map((ch) => this.tracks[ch]).filter((t): t is TrackState => Boolean(t));
    const selectedChannels = targetTracks.map((t) => t.channel);

    for (const track of targetTracks) {
      for (const n of track.notes) {
        const noteStartBeats = this.refSecToBeats(n.startTime);
        if (noteStartBeats >= s - 0.001 && noteStartBeats < e - 0.001) {
          items.push({
            channel: track.channel,
            note: n.note,
            velocity: n.velocity,
            offsetBeats: Math.max(0, noteStartBeats - s),
            durationBeats: Math.max(0.05, this.refSecToBeats(n.duration)),
          });
        }
      }
    }

    return {
      spanBeats: e - s,
      allTracks: channels === null || selectedChannels.length > 1,
      sourceChannel: selectedChannels[0] ?? 0,
      items,
    };
  }

  public pasteSection(
    clipboard: SectionClipboard,
    targetStartBeats: number,
    targetChannel?: number
  ): number {
    if (!clipboard || clipboard.items.length === 0) return 0;
    const baseBeats = Math.max(0, targetStartBeats);
    this.pushUndoSnapshot();

    const grouped = new Map<number, SequencerNote[]>();
    let pastedCount = 0;

    for (const item of clipboard.items) {
      const destChannel = clipboard.allTracks
        ? item.channel
        : targetChannel ?? clipboard.sourceChannel;
      const track = this.tracks[destChannel];
      if (!track) continue;

      let list = grouped.get(destChannel);
      if (!list) {
        list = [...track.notes];
        grouped.set(destChannel, list);
      }
      list.push({
        id: nextNoteId(),
        note: item.note,
        velocity: item.velocity,
        startTime: this.beatsToRefSec(baseBeats + item.offsetBeats),
        duration: Math.max(0.03, this.beatsToRefSec(item.durationBeats)),
        channel: destChannel,
      });
      pastedCount++;
    }

    for (const [ch, list] of grouped) {
      list.sort((a, b) => a.startTime - b.startTime);
      this.tracks[ch].notes = list;
    }

    const neededBars = Math.ceil((baseBeats + clipboard.spanBeats) / 4);
    if (neededBars > this.minArrangementBars) {
      this.minArrangementBars = Math.min(256, neededBars);
    }

    if (this.isPlaying) {
      this.scheduledNoteIds.clear();
    }
    this.emit();
    return pastedCount;
  }

  public duplicateSection(
    startBeats: number,
    endBeats: number,
    channels: number[] | null
  ): { copied: number; pasted: number; nextStartBeats: number; nextEndBeats: number } {
    const s = Math.max(0, Math.min(startBeats, endBeats));
    const e = Math.max(s + 0.25, Math.max(startBeats, endBeats));
    const clip = this.copySection(s, e, channels);
    if (clip.items.length === 0) {
      return { copied: 0, pasted: 0, nextStartBeats: s, nextEndBeats: e };
    }
    const singleCh = channels && channels.length === 1 ? channels[0] : undefined;
    const pasted = this.pasteSection(clip, e, singleCh);
    return {
      copied: clip.items.length,
      pasted,
      nextStartBeats: e,
      nextEndBeats: e + clip.spanBeats,
    };
  }

  public clearSection(
    startBeats: number,
    endBeats: number,
    channels: number[] | null
  ): number {
    const s = Math.max(0, Math.min(startBeats, endBeats));
    const e = Math.max(s + 0.25, Math.max(startBeats, endBeats));
    const targetTracks =
      channels === null
        ? this.tracks
        : channels.map((ch) => this.tracks[ch]).filter((t): t is TrackState => Boolean(t));

    let removed = 0;
    const pendingChanges: Array<{ ch: number; nextNotes: SequencerNote[] }> = [];

    for (const track of targetTracks) {
      if (track.notes.length === 0) continue;
      const filtered = track.notes.filter((n) => {
        const startB = this.refSecToBeats(n.startTime);
        const inside = startB >= s - 0.001 && startB < e - 0.001;
        if (inside) removed++;
        return !inside;
      });
      if (filtered.length !== track.notes.length) {
        pendingChanges.push({ ch: track.channel, nextNotes: filtered });
      }
    }

    if (removed === 0) return 0;
    this.pushUndoSnapshot();
    for (const change of pendingChanges) {
      this.tracks[change.ch].notes = change.nextNotes;
    }
    if (this.isPlaying) {
      this.scheduledNoteIds.clear();
    }
    this.emit();
    return removed;
  }

  public setBpm(nextBpm: number): void {
    const clamped = Math.max(40, Math.min(240, Math.round(nextBpm)));
    if (clamped === this.bpm) return;
    const ratio = this.bpm / clamped;
    this.playheadSec *= ratio;
    this.lastScheduledSongSec *= ratio;
    this.bpm = clamped;
    const beatSec = 60 / this.bpm;
    this.nextMetroBeat = Math.ceil(this.playheadSec / beatSec);
    this.emit();
  }

  public setMetronomeEnabled(enabled: boolean): void {
    this.metronomeEnabled = enabled;
    this.emit();
  }

  public setLoopEnabled(enabled: boolean): void {
    this.loopEnabled = enabled;
    this.emit();
  }

  public setQuantize(quantize: QuantizeGrid): void {
    this.quantize = quantize;
    this.emit();
  }

  public setProjectName(name: string): void {
    const trimmed = name.trim().slice(0, 64);
    const nextName = trimmed || 'Untitled Session';
    if (this.projectName === nextName) return;
    this.projectName = nextName;
    this.emit();
  }

  public setTrackName(channel: number, name: string): void {
    const track = this.tracks[channel];
    if (!track) return;
    const trimmed = name.trim().slice(0, 28);
    const fallback = channel === 9 ? 'Drums' : `Track ${channel + 1}`;
    const nextName = trimmed || fallback;
    if (track.name === nextName) return;
    track.name = nextName;
    this.emit();
  }

  public setTrackInstrument(channel: number, instrumentId: string): void {
    const track = this.tracks[channel];
    if (!track) return;
    track.instrumentId = instrumentId;
    const inst = getInstrumentById(instrumentId);
    this.audio.setProgram(channel, inst.program);
    void this.audio.preloadInstrument(inst);
    this.emit();
  }

  public setTrackVolume(channel: number, volume: number): void {
    const track = this.tracks[channel];
    if (!track) return;
    track.volume = Math.max(0, Math.min(1, volume));
    this.audio.updateChannelMix(channel, track.volume, track.muted, track.solo);
    this.emit();
  }

  public toggleTrackMute(channel: number): void {
    const track = this.tracks[channel];
    if (!track) return;
    track.muted = !track.muted;
    this.audio.updateChannelMix(channel, track.volume, track.muted, track.solo);
    if (track.muted) {
      this.audio.panic(channel);
    }
    this.emit();
  }

  public toggleTrackSolo(channel: number): void {
    const track = this.tracks[channel];
    if (!track) return;
    track.solo = !track.solo;
    this.audio.updateChannelMix(channel, track.volume, track.muted, track.solo);
    const anySolo = this.tracks.some((t) => t.solo);
    for (const t of this.tracks) {
      const audible = !t.muted && (!anySolo || t.solo);
      if (!audible) {
        this.audio.panic(t.channel);
      }
    }
    this.emit();
  }

  public setTrackArmed(channel: number, exclusive = true): void {
    if (exclusive) {
      for (const t of this.tracks) {
        t.armed = t.channel === channel;
      }
    } else {
      const track = this.tracks[channel];
      if (track) track.armed = !track.armed;
    }
    const primary = this.getPrimaryArmedTrack();
    void this.audio.preloadInstrument(getInstrumentById(primary.instrumentId));
    this.emit();
  }

  public clearTrack(channel: number): void {
    const track = this.tracks[channel];
    if (!track) return;
    if (track.notes.length > 0) {
      this.pushUndoSnapshot();
    }
    track.notes = [];
    this.emit();
  }

  public clearAllTracks(): void {
    this.stop(true);
    const hasAnyNotes = this.tracks.some((t) => t.notes.length > 0);
    if (hasAnyNotes) {
      this.pushUndoSnapshot();
    }
    for (const track of this.tracks) {
      track.notes = [];
      track.name = track.channel === 9 ? 'Drums' : `Track ${track.channel + 1}`;
    }
    this.projectName = 'Untitled Session';
    this.minArrangementBars = 8;
    this.emit();
  }

  public handleLiveNoteOn(note: number, velocity: number, sourceChannel?: number): void {
    this.audio.getCurrentTime();
    this.activeLiveNotes.set(note, (this.activeLiveNotes.get(note) ?? 0) + 1);
    this.emitVisuals();

    // Route live input to armed tracks (or specific MIDI channel if multi-timbral hardware)
    const targetTracks =
      sourceChannel !== undefined && this.tracks[sourceChannel]?.armed
        ? [this.tracks[sourceChannel]]
        : this.getArmedTracks();

    for (const track of targetTracks) {
      const inst = getInstrumentById(track.instrumentId);
      this.audio.noteOn(track.channel, note, velocity, inst);
    }

    if (this.isRecording && this.isPlaying) {
      this.pendingRecordedNotes.set(note, {
        note,
        velocity,
        startSec: this.getLivePlayheadSec(),
      });
    }
  }

  public handleLiveNoteOff(note: number): void {
    const count = (this.activeLiveNotes.get(note) ?? 1) - 1;
    if (count <= 0) {
      this.activeLiveNotes.delete(note);
    } else {
      this.activeLiveNotes.set(note, count);
    }
    this.emitVisuals();

    for (const track of this.getArmedTracks()) {
      this.audio.noteOff(track.channel, note);
    }

    if (this.isRecording && this.isPlaying) {
      const pending = this.pendingRecordedNotes.get(note);
      if (pending) {
        this.pendingRecordedNotes.delete(note);
        this.commitRecordedNote(
          pending.note,
          pending.velocity,
          pending.startSec,
          this.getLivePlayheadSec()
        );
      }
    }
  }

  private commitRecordedNote(
    note: number,
    velocity: number,
    rawStartSec: number,
    rawEndSec: number
  ): void {
    if (!this.recordedInPass) {
      this.pushUndoSnapshot();
      this.recordedInPass = true;
    }

    const toRefScale = this.bpm / this.referenceBpm;
    let startSec = Math.max(0, rawStartSec);
    const durationSec = Math.max(0.06, rawEndSec - rawStartSec);

    if (this.quantize !== 'off') {
      const denom =
        this.quantize === '1/4'
          ? 1
          : this.quantize === '1/8'
          ? 2
          : this.quantize === '1/16'
          ? 4
          : 8;
      const stepSec = 60 / this.bpm / denom;
      startSec = Math.max(0, Math.round(rawStartSec / stepSec) * stepSec);
    }

    for (const track of this.getArmedTracks()) {
      const id = nextNoteId();
      this.scheduledNoteIds.add(id);
      const nextNotes = [
        ...track.notes,
        {
          id,
          note,
          velocity,
          startTime: startSec * toRefScale,
          duration: durationSec * toRefScale,
          channel: track.channel,
        },
      ];
      nextNotes.sort((a, b) => a.startTime - b.startTime);
      track.notes = nextNotes;
    }
    this.emit();
  }

  public play(): void {
    this.audio.getCurrentTime();
    if (this.isPlaying) return;

    const token = ++this.playRequestToken;
    const targets = this.tracks
      .filter((t) => t.notes.length > 0 || t.armed)
      .map((t) => ({
        instrument: getInstrumentById(t.instrumentId),
        notes: Array.from(new Set(t.notes.map((n) => n.note))),
      }));

    if (targets.length === 0 || this.audio.hasAllNotesDecoded(targets)) {
      this.startPlaybackLoop();
      return;
    }

    this.isPreparingPlay = true;
    void this.audio.prepareTracksForPlayback(targets, 1500).then(() => {
      if (this.playRequestToken === token && !this.isPlaying) {
        this.isPreparingPlay = false;
        this.startPlaybackLoop();
      }
    });
  }

  private startPlaybackLoop(): void {
    this.isPlaying = true;
    this.lastTickPerformanceMs = performance.now();
    this.lastScheduledSongSec = Math.max(0, this.playheadSec - 0.005);
    this.scheduledNoteIds.clear();
    const beatSec = 60 / this.bpm;
    this.nextMetroBeat = Math.ceil(this.playheadSec / beatSec);

    if (this.schedulerTimer === null) {
      this.schedulerTimer = window.setInterval(() => this.schedulerTick(), 25);
    }
    this.schedulerTick();
    this.emit();
  }

  public pause(): void {
    this.playRequestToken++;
    this.isPreparingPlay = false;
    if (!this.isPlaying) {
      if (this.isRecording) {
        this.isRecording = false;
        this.recordedInPass = false;
        this.emit();
      }
      return;
    }
    this.flushPendingRecordedNotes();
    this.isPlaying = false;
    this.isRecording = false;
    this.stopSchedulerTimer();
    this.clearVisualTimeouts();
    this.activePlaybackNotes.clear();
    this.audio.panic();
    this.emitVisuals();
    this.emit();
  }

  public stop(resetToStart = false): void {
    const wasActive = this.isPlaying || this.isRecording || this.isPreparingPlay;
    this.playRequestToken++;
    this.isPreparingPlay = false;
    this.flushPendingRecordedNotes();
    this.isPlaying = false;
    this.isRecording = false;
    if (resetToStart || !wasActive) {
      this.playheadSec = 0;
      this.lastScheduledSongSec = 0;
      this.nextMetroBeat = 0;
    }
    this.scheduledNoteIds.clear();
    this.stopSchedulerTimer();
    this.clearVisualTimeouts();
    this.activePlaybackNotes.clear();
    this.audio.panic();
    this.emitVisuals();
    this.emit();
  }

  public toggleRecord(): void {
    if (this.isRecording) {
      this.flushPendingRecordedNotes();
      this.isRecording = false;
      this.recordedInPass = false;
      this.emit();
      return;
    }
    this.recordedInPass = false;
    this.isRecording = true;
    if (!this.isPlaying) {
      this.play();
    } else {
      this.emit();
    }
  }

  public seek(targetSec: number): void {
    const maxSong = Math.max(0, this.getTotalDurationSec());
    const arrangementSec = (60 / this.bpm) * (this.getArrangementBars() * 4);
    const maxEditable = Math.max(maxSong, arrangementSec, (60 / this.bpm) * 256);
    const upperBound = this.isPlaying ? Math.max(maxSong, arrangementSec) : maxEditable;
    const clamped = Math.max(0, Math.min(upperBound, targetSec));
    const wasPlaying = this.isPlaying;
    if (wasPlaying) {
      this.audio.panic();
      this.clearVisualTimeouts();
      this.activePlaybackNotes.clear();
      this.emitVisuals();
    }
    this.playheadSec = clamped;
    this.lastScheduledSongSec = Math.max(0, clamped - 0.005);
    this.scheduledNoteIds.clear();
    const beatSec = 60 / this.bpm;
    this.nextMetroBeat = Math.ceil(clamped / beatSec);
    this.lastTickPerformanceMs = performance.now();
    this.emit();
  }

  private flushPendingRecordedNotes(): void {
    const endSec = this.getLivePlayheadSec();
    for (const [, pending] of this.pendingRecordedNotes) {
      this.commitRecordedNote(pending.note, pending.velocity, pending.startSec, endSec);
    }
    this.pendingRecordedNotes.clear();
    this.recordedInPass = false;
  }

  private stopSchedulerTimer(): void {
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private clearVisualTimeouts(): void {
    for (const id of this.activeVisualTimeouts) {
      window.clearTimeout(id);
    }
    this.activeVisualTimeouts = [];
  }

  private schedulerTick(): void {
    if (!this.isPlaying) return;

    const nowPerf = performance.now();
    const deltaSec = Math.min(0.1, (nowPerf - this.lastTickPerformanceMs) / 1000);
    this.lastTickPerformanceMs = nowPerf;
    this.playheadSec += deltaSec;

    const ctxNow = this.audio.getCurrentTime();
    const lookaheadSec = 0.12;
    const windowStart = this.lastScheduledSongSec;
    const windowEnd = this.playheadSec + lookaheadSec;
    const scale = this.referenceBpm / this.bpm;

    // Schedule metronome clicks
    if (this.metronomeEnabled) {
      const beatSec = 60 / this.bpm;
      while (this.nextMetroBeat * beatSec <= windowEnd) {
        const beatTime = this.nextMetroBeat * beatSec;
        if (beatTime >= windowStart - 0.01) {
          const offsetFromNow = Math.max(0, beatTime - this.playheadSec);
          this.audio.playMetronomeClick(this.nextMetroBeat % 4 === 0, ctxNow + offsetFromNow);
        }
        this.nextMetroBeat++;
      }
    }

    // Schedule notes across all 16 tracks
    const anySolo = this.tracks.some((t) => t.solo);
    for (const track of this.tracks) {
      if (track.notes.length === 0) continue;
      const inst = getInstrumentById(track.instrumentId);
      const audible = !track.muted && (!anySolo || track.solo);

      for (const note of track.notes) {
        if (this.scheduledNoteIds.has(note.id)) continue;
        const noteStart = note.startTime * scale;
        if (noteStart > windowEnd) break;

        if (noteStart >= windowStart - 0.02) {
          this.scheduledNoteIds.add(note.id);
          if (!audible) continue;

          const noteDur = Math.max(0.04, note.duration * scale);
          const delaySec = Math.max(0, noteStart - this.playheadSec);
          const audioStart = ctxNow + delaySec;

          this.audio.noteOn(track.channel, note.note, note.velocity, inst, audioStart);
          this.audio.noteOff(track.channel, note.note, audioStart + noteDur);

          const onTimer = window.setTimeout(() => {
            if (!this.isPlaying) return;
            this.activePlaybackNotes.set(
              note.note,
              (this.activePlaybackNotes.get(note.note) ?? 0) + 1
            );
            this.emitVisuals();
          }, delaySec * 1000);

          const offTimer = window.setTimeout(() => {
            const c = (this.activePlaybackNotes.get(note.note) ?? 1) - 1;
            if (c <= 0) this.activePlaybackNotes.delete(note.note);
            else this.activePlaybackNotes.set(note.note, c);
            this.emitVisuals();
          }, (delaySec + noteDur) * 1000);

          this.activeVisualTimeouts.push(onTimer, offTimer);
        }
      }
    }

    this.lastScheduledSongSec = windowEnd;

    const totalDur = this.getTotalDurationSec();
    if (!this.isRecording && totalDur > 0 && this.playheadSec >= totalDur + 0.15) {
      if (this.loopEnabled) {
        this.seek(0);
      } else {
        this.stop(true);
        return;
      }
    }

    this.emit();
  }

  public async importMidiFile(
    fileName: string,
    bytes: number[]
  ): Promise<{ trackCount: number; noteCount: number; name: string }> {
    const midi = new Midi(Uint8Array.from(bytes).buffer);

    this.stop(true);
    this.clearAllTracks();

    const baseFileName = fileName.replace(/\.(mid|midi)$/i, '').trim();
    const headerTitle = midi.header.name?.trim();
    this.projectName = (headerTitle || baseFileName || 'Imported Session').slice(0, 64);

    const importedTempo = midi.header.tempos[0]?.bpm;
    if (importedTempo && importedTempo >= 40 && importedTempo <= 240) {
      this.bpm = Math.round(importedTempo);
      this.referenceBpm = this.bpm;
    } else {
      this.referenceBpm = this.bpm;
    }

    let usedChannels = 0;
    let totalNotes = 0;

    // Assign each MIDI track onto the 16 channel tracks cleanly
    for (const midiTrack of midi.tracks) {
      if (midiTrack.notes.length === 0) continue;

      let ch = Math.max(0, Math.min(15, midiTrack.channel ?? 0));
      const isPercussion = ch === 9 || midiTrack.instrument.percussion;
      if (isPercussion) {
        ch = 9;
      } else if (this.tracks[ch].notes.length > 0) {
        // Find next available non-drum channel so overlapping tracks don't collide
        const free = this.tracks.find((t) => t.channel !== 9 && t.notes.length === 0);
        if (free) ch = free.channel;
      }

      const target = this.tracks[ch];
      const preset = findInstrumentByProgram(midiTrack.instrument.number ?? 0, isPercussion);
      target.instrumentId = preset.id;
      const volumeChange = midiTrack.controlChanges[7]?.find((change) => change.ticks === 0);
      if (volumeChange) {
        target.volume = Math.max(0, Math.min(1, volumeChange.value));
        this.audio.updateChannelMix(ch, target.volume, target.muted, target.solo);
      }
      if (midiTrack.name && midiTrack.name.trim()) {
        target.name = midiTrack.name.trim().slice(0, 28);
      } else if (target.notes.length === 0) {
        target.name = preset.name.slice(0, 24);
      }

      for (const n of midiTrack.notes) {
        target.notes.push({
          id: nextNoteId(),
          note: n.midi,
          velocity: Math.max(1, Math.min(127, Math.round(n.velocity * 127))),
          startTime: n.time,
          duration: Math.max(0.04, n.duration),
          channel: ch,
        });
        totalNotes++;
      }
      target.notes.sort((a, b) => a.startTime - b.startTime);
      void this.audio.preloadInstrument(preset);
    }

    usedChannels = this.tracks.filter((t) => t.notes.length > 0).length;
    const firstActive = this.tracks.find((t) => t.notes.length > 0);
    if (firstActive) {
      this.setTrackArmed(firstActive.channel, true);
    }

    this.emit();
    return { trackCount: usedChannels, noteCount: totalNotes, name: fileName };
  }

  public exportMidiData(titleOverride?: string): number[] | Promise<number[]> {
    const midi = new Midi();
    const exportTitle = (titleOverride?.trim() || this.projectName).slice(0, 64);
    midi.header.name = exportTitle;
    midi.header.setTempo(this.bpm);
    const scale = this.referenceBpm / this.bpm;

    for (const track of this.tracks) {
      if (track.notes.length === 0) continue;
      const midiTrack = midi.addTrack();
      midiTrack.name = track.name;
      midiTrack.channel = track.channel;
      const inst = getInstrumentById(track.instrumentId);
      midiTrack.instrument.number = inst.program;
      midiTrack.addCC({ number: 7, value: track.volume, time: 0 });

      for (const n of track.notes) {
        midiTrack.addNote({
          midi: n.note,
          time: n.startTime * scale,
          duration: Math.max(0.05, n.duration * scale),
          velocity: Math.max(0.01, Math.min(1, n.velocity / 127)),
        });
      }
    }

    const bytes = midi.toArray();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return Array.from(copy);
  }

  public loadDemoArrangement(): void {
    this.stop(true);
    this.clearAllTracks();
    this.projectName = 'Cadence Demo Groove';
    this.bpm = 116;
    this.referenceBpm = 116;
    const beat = 60 / this.bpm;

    // Track 1: Rhodes Electric Piano chords (4 bars)
    const chords = [
      { bar: 0, notes: [60, 64, 67, 71] }, // Cmaj7
      { bar: 1, notes: [57, 60, 64, 69] }, // Am7
      { bar: 2, notes: [53, 57, 60, 64] }, // Fmaj7
      { bar: 3, notes: [55, 59, 62, 67] }, // G6
    ];
    this.tracks[1].name = 'Rhodes Chords';
    this.tracks[1].instrumentId = 'electric_piano_1';
    this.tracks[1].volume = 0.78;
    for (const c of chords) {
      for (const n of c.notes) {
        this.tracks[1].notes.push({
          id: nextNoteId(),
          note: n,
          velocity: 84,
          startTime: c.bar * 4 * beat,
          duration: 3.6 * beat,
          channel: 1,
        });
      }
    }

    // Track 2: Synth Bass groove
    const bassRoot = [36, 33, 29, 31];
    this.tracks[2].name = 'Analog Bass';
    this.tracks[2].instrumentId = 'synth_bass_1';
    this.tracks[2].volume = 0.85;
    bassRoot.forEach((root, bar) => {
      const pattern = [0, 0.75, 1.5, 2.0, 2.75, 3.5];
      pattern.forEach((offset, idx) => {
        this.tracks[2].notes.push({
          id: nextNoteId(),
          note: idx === 5 ? root + 12 : root,
          velocity: idx % 2 === 0 ? 105 : 88,
          startTime: (bar * 4 + offset) * beat,
          duration: 0.42 * beat,
          channel: 2,
        });
      });
    });

    // Track 0: Acoustic Piano lead motif
    const melody: Array<[number, number, number]> = [
      [0.5, 76, 0.7], [1.5, 74, 0.4], [2.0, 72, 1.2],
      [4.5, 76, 0.7], [5.5, 79, 0.6], [6.5, 76, 1.0],
      [8.5, 74, 0.7], [9.5, 72, 0.5], [10.0, 69, 1.4],
      [12.5, 71, 0.6], [13.5, 74, 0.6], [14.5, 76, 1.2],
    ];
    this.tracks[0].name = 'Grand Piano Lead';
    this.tracks[0].instrumentId = 'acoustic_grand_piano';
    this.tracks[0].armed = true;
    for (const [b, n, dur] of melody) {
      this.tracks[0].notes.push({
        id: nextNoteId(),
        note: n,
        velocity: 96,
        startTime: b * beat,
        duration: dur * beat,
        channel: 0,
      });
    }

    // Track 9: Drum Kit groove
    this.tracks[9].name = 'Studio Drums';
    this.tracks[9].instrumentId = 'standard_drum_kit';
    this.tracks[9].volume = 0.88;
    for (let b = 0; b < 16; b++) {
      // Kick on 1 & 3 (+ syncopation)
      if (b % 4 === 0 || b % 4 === 2) {
        this.tracks[9].notes.push({
          id: nextNoteId(),
          note: 36,
          velocity: 112,
          startTime: b * beat,
          duration: 0.25 * beat,
          channel: 9,
        });
      }
      // Snare on 2 & 4
      if (b % 4 === 1 || b % 4 === 3) {
        this.tracks[9].notes.push({
          id: nextNoteId(),
          note: 38,
          velocity: 102,
          startTime: b * beat,
          duration: 0.2 * beat,
          channel: 9,
        });
      }
      // Eighth-note closed hi-hat
      for (const sub of [0, 0.5]) {
        this.tracks[9].notes.push({
          id: nextNoteId(),
          note: sub === 0.5 && b % 4 === 3 ? 46 : 42,
          velocity: sub === 0 ? 86 : 64,
          startTime: (b + sub) * beat,
          duration: 0.15 * beat,
          channel: 9,
        });
      }
    }

    for (const ch of [0, 1, 2, 9]) {
      void this.audio.preloadInstrument(getInstrumentById(this.tracks[ch].instrumentId));
    }

    this.emit();
  }
}
