import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getInstrumentById, SixteenTrackSequencer } from '../sequencer';
import type {
  AudioBackend,
  QuantizeGrid,
  TrackState,
  TransportSnapshot,
} from './contracts';

interface NativeTrack extends TrackState {
  program: number;
}

interface NativeProjectSnapshot {
  projectName: string;
  bpm: number;
  referenceBpm: number;
  arrangementBars: number;
  tracks: NativeTrack[];
  canUndo: boolean;
  canRedo: boolean;
}

interface NativeProjectEvent {
  project: NativeProjectSnapshot;
}

interface NativeTransportEvent {
  transport: TransportSnapshot;
}

interface MidiImportResponse {
  project: NativeProjectSnapshot;
  trackCount: number;
  noteCount: number;
  name: string;
}

interface MidiExportResponse {
  fileName: string;
  bytes: number[];
}

export class TauriSequencerBackend extends SixteenTrackSequencer {
  private readonly errors = new Set<(message: string) => void>();
  private readonly liveNotes = new Map<string, { note: number; count: number }>();
  private readonly playbackNotes = new Set<number>();
  private commandQueue: Promise<void> = Promise.resolve();
  private backendReady: Promise<void> = Promise.resolve();
  private syncTimer: number | null = null;
  private initializePromise: Promise<void> | null = null;
  private projectUnlisten: UnlistenFn | null = null;
  private transportUnlisten: UnlistenFn | null = null;
  private errorUnlisten: UnlistenFn | null = null;
  private applyingNativeSnapshot = false;
  private suppressSync = false;
  private localRevision = 0;
  private nativeCanUndo = false;
  private nativeCanRedo = false;

  constructor(audio: AudioBackend) {
    super(audio);
    super.subscribe(() => {
      if (!this.applyingNativeSnapshot && !this.suppressSync) this.scheduleProjectSync();
    });
  }

  public initialize(): Promise<void> {
    if (!this.initializePromise) this.initializePromise = this.initializeNative();
    return this.initializePromise;
  }

  public subscribeErrors(listener: (message: string) => void): () => void {
    this.errors.add(listener);
    return () => this.errors.delete(listener);
  }

  public setBackendReady(ready: Promise<void>): void {
    this.backendReady = ready;
  }

  public override pushUndoSnapshot(): void {
    super.pushUndoSnapshot();
    this.runCommand('project_push_undo', {});
  }

  public override canUndo(): boolean {
    return this.nativeCanUndo || super.canUndo();
  }

  public override canRedo(): boolean {
    return this.nativeCanRedo || super.canRedo();
  }

  public override undo(): boolean {
    const pendingProjectSync = this.flushProjectSync();
    this.suppressSync = true;
    const changed = super.undo();
    this.suppressSync = false;
    if (changed) {
      void pendingProjectSync.then(() => this.runCommand('project_undo', {}));
    } else if (this.nativeCanUndo) {
      this.runCommand('project_undo', {});
    }
    return changed || this.nativeCanUndo;
  }

  public override redo(): boolean {
    const pendingProjectSync = this.flushProjectSync();
    this.suppressSync = true;
    const changed = super.redo();
    this.suppressSync = false;
    if (changed) {
      void pendingProjectSync.then(() => this.runCommand('project_redo', {}));
    } else if (this.nativeCanRedo) {
      this.runCommand('project_redo', {});
    }
    return changed || this.nativeCanRedo;
  }

  public override handleLiveNoteOn(
    note: number,
    velocity: number,
    sourceChannel?: number,
    nativeRouted = false
  ): void {
    if (!Number.isInteger(note) || note < 0 || note > 127) return;
    const key = `${sourceChannel ?? 'keyboard'}:${note}`;
    const active = this.liveNotes.get(key);
    this.liveNotes.set(key, { note, count: (active?.count ?? 0) + 1 });
    this.refreshActiveNotes();
    if (!nativeRouted) {
      void this.flushProjectSync().then(() =>
        this.runCommand('sequencer_live_note_on', { note, velocity, sourceChannel })
      );
    }
  }

  public override handleLiveNoteOff(
    note: number,
    sourceChannel?: number,
    nativeRouted = false
  ): void {
    const key = `${sourceChannel ?? 'keyboard'}:${note}`;
    const active = this.liveNotes.get(key);
    if (active && active.count > 1) this.liveNotes.set(key, { ...active, count: active.count - 1 });
    else this.liveNotes.delete(key);
    this.refreshActiveNotes();
    if (!nativeRouted) {
      void this.flushProjectSync().then(() =>
        this.runCommand('sequencer_live_note_off', { note, sourceChannel })
      );
    }
  }

  public override play(): void {
    void this.flushProjectSync().then(() => this.runCommand('transport_play', {}));
  }

  public override pause(): void {
    void this.flushProjectSync().then(() => this.runCommand('transport_pause', {}));
  }

  public override stop(resetToStart = false): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_stop', { resetToStart })
    );
  }

  public override toggleRecord(): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_set_recording', {
        enabled: !this.getTransport().isRecording,
      })
    );
  }

  public override seek(targetSec: number): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_seek', { seconds: targetSec })
    );
  }

  public override setBpm(bpm: number): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_set_tempo', { bpm })
    );
  }

  public override setMetronomeEnabled(enabled: boolean): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_set_metronome', { enabled })
    );
  }

  public override setLoopEnabled(enabled: boolean): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_set_loop', { enabled })
    );
  }

  public override setQuantize(quantize: QuantizeGrid): void {
    void this.flushProjectSync().then(() =>
      this.runCommand('transport_set_quantize', { grid: quantize })
    );
  }

  public override importMidiFile(
    fileName: string,
    bytes: number[]
  ): Promise<{ trackCount: number; noteCount: number; name: string }> {
    return this.invokeCommand<MidiImportResponse>('midi_import', { fileName, bytes }).then(
      (result) => {
        this.applyNativeProject(result.project);
        return {
          trackCount: result.trackCount,
          noteCount: result.noteCount,
          name: result.name,
        };
      }
    );
  }

  public override async exportMidiData(titleOverride?: string): Promise<number[]> {
    await this.flushProjectSync();
    const result = await this.invokeCommand<MidiExportResponse>('midi_export', {
      title: titleOverride,
    });
    return result.bytes;
  }

  public override addArrangementBars(bars = 4): number {
    return super.addArrangementBars(bars);
  }

  public override loadDemoArrangement(): void {
    void this.flushProjectSync().then(() => this.runCommand('project_load_demo', {}));
  }

  public dispose(): void {
    if (this.syncTimer !== null) window.clearTimeout(this.syncTimer);
    this.projectUnlisten?.();
    this.transportUnlisten?.();
    this.errorUnlisten?.();
    this.projectUnlisten = null;
    this.transportUnlisten = null;
    this.errorUnlisten = null;
  }

  private async initializeNative(): Promise<void> {
    this.projectUnlisten = await listen<NativeProjectEvent>(
      'studio://project-changed',
      ({ payload }) => this.applyNativeProject(payload.project)
    );
    this.transportUnlisten = await listen<NativeTransportEvent>(
      'studio://transport',
      ({ payload }) => this.applyNativeTransport(payload.transport)
    );
    this.errorUnlisten = await listen<string>('studio://sequencer-error', ({ payload }) => {
      this.reportError(payload);
    });
    const [project, transport] = await Promise.all([
      invoke<NativeProjectSnapshot>('project_get_snapshot'),
      invoke<TransportSnapshot>('transport_get_snapshot'),
    ]);
    if (this.localRevision === 0) this.applyNativeProject(project);
    this.applyNativeTransport(transport);
    if (this.localRevision > 0 && this.syncTimer === null) this.enqueueProjectSync();
  }

  private scheduleProjectSync(): void {
    this.localRevision++;
    if (this.syncTimer !== null) window.clearTimeout(this.syncTimer);
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.enqueueProjectSync();
    }, 30);
  }

  private flushProjectSync(): Promise<void> {
    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
      this.enqueueProjectSync();
    }
    return this.commandQueue;
  }

  private enqueueProjectSync(): void {
    const currentProject = this.projectForNative();
    const transport = this.getTransport();
    const revision = this.localRevision;
    void this.enqueueResult(async () => {
      await invoke<NativeProjectSnapshot>('project_replace', { project: currentProject });
      await invoke('transport_set_tempo', { bpm: transport.bpm });
      await invoke('transport_set_metronome', { enabled: transport.metronomeEnabled });
      await invoke('transport_set_loop', { enabled: transport.loopEnabled });
      await invoke('transport_set_quantize', { grid: transport.quantize });
      if (this.localRevision === revision) this.localRevision = 0;
    }).catch(() => undefined);
  }

  private projectForNative(): NativeProjectSnapshot {
    return {
      projectName: this.getTransport().projectName,
      bpm: this.getTransport().bpm,
      referenceBpm: this.getReferenceBpm(),
      arrangementBars: this.getArrangementBars(),
      tracks: this.getTracks().map((track) => ({
        ...track,
        program: this.programForTrack(track),
      })),
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
  }

  private programForTrack(track: TrackState): number {
    const gmProgram = /^gm_program_(\d+)$/.exec(track.instrumentId);
    if (gmProgram) {
      const program = Number(gmProgram[1]);
      if (Number.isInteger(program) && program >= 0 && program <= 127) return program;
    }
    return getInstrumentById(track.instrumentId).program;
  }

  private applyNativeProject(project: NativeProjectSnapshot): void {
    this.applyingNativeSnapshot = true;
    this.nativeCanUndo = project.canUndo;
    this.nativeCanRedo = project.canRedo;
    this.replaceNativeProject({
      projectName: project.projectName,
      bpm: project.bpm,
      referenceBpm: project.referenceBpm,
      arrangementBars: project.arrangementBars,
      tracks: project.tracks.map(({ program: _program, ...track }) => track),
    });
    this.applyingNativeSnapshot = false;
  }

  private applyNativeTransport(transport: TransportSnapshot): void {
    this.applyingNativeSnapshot = true;
    this.replaceNativeTransport(transport);
    this.playbackNotes.clear();
    for (const note of transport.activeNotes ?? []) this.playbackNotes.add(note);
    this.refreshActiveNotes();
    this.applyingNativeSnapshot = false;
  }

  private refreshActiveNotes(): void {
    this.setNativeActiveNotes([
      ...this.playbackNotes,
      ...Array.from(this.liveNotes.values(), ({ note }) => note),
    ]);
  }

  private runCommand(command: string, payload: Record<string, unknown>): void {
    void this.enqueueResult(() => invoke(command, payload)).catch(() => undefined);
  }

  private async invokeCommand<T>(command: string, payload: Record<string, unknown>): Promise<T> {
    await this.flushProjectSync();
    return this.enqueueResult(() => invoke<T>(command, payload));
  }

  private enqueueResult<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.commandQueue.then(async () => {
      await this.backendReady;
      return operation();
    });
    this.commandQueue = result.then(
      () => undefined,
      (error: unknown) => this.reportError(this.toErrorMessage(error))
    );
    return result;
  }

  private reportError(message: string): void {
    for (const listener of this.errors) listener(message);
  }

  private toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
