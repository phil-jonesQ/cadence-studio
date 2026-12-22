# Cadence Studio: Web-to-Tauri Engine Migration

## Milestone 1 boundary

The React UI depends on the ports in `src/engine/contracts.ts`. `App.tsx` obtains a
`StudioBackend` from `WebStudioBackend`; that backend composes the existing
`LowLatencyAudioEngine`, `SixteenTrackSequencer`, and `MidiInputManager`. The piano
roll receives only `SequencerBackend`. This preserves the browser implementation
while making backend ownership explicit. The interfaces describe the current UI
surface, including track/program/mix state, live note input, playback and recording,
editing/undo, MIDI file transfer, MIDI input selection, and waveform telemetry.

Milestone 2 added the Tauri audio backend while preserving the browser backend.
The desktop frontend keeps an optimistic project cache for responsive editing;
native snapshots reconcile it, and command failures are delivered through
`StudioBackend.subscribeErrors`. `WebStudioBackend` keeps direct synchronous
behavior.

## Tauri v2 IPC contract (Milestone 2)

All commands use `invoke<T>(command, payload)` from `@tauri-apps/api/core`.
Payloads and results are JSON-serializable camelCase objects. MIDI file bytes cross
IPC as `number[]` (Rust `Vec<u8>`); do not send browser `File` or `Blob` objects.
`invoke` rejects on a native error. The adapter reports rejected operations through
`subscribeErrors` and leaves its last confirmed snapshot intact.

### Initialization and audio

| Command | Payload | Result |
| --- | --- | --- |
| `engine_initialize` | `{ soundFontPath?: string }` | `{ sampleRateHz: number, outputDeviceName: string, soundFontLoaded: boolean, soundFontName: string, audioTimeSec: number }` |
| `engine_load_soundfont` | `{ path: string }` | `{ soundFontName: string }` |
| `engine_note_on` | `{ channel: number, note: number, velocity: number, when?: number }` | `void` |
| `engine_note_off` | `{ channel: number, note: number, when?: number }` | `void` |
| `engine_panic` | `{ channel?: number }` | `void` |
| `engine_set_master_volume` | `{ volume: number }` | `void` |
| `engine_set_channel_mix` | `{ channel: number, volume: number, muted: boolean, solo: boolean }` | `void` |
| `engine_set_program` | `{ channel: number, program: number }` | `void` |

`engine_initialize` reports the sample rate actually negotiated by CPAL. Rust must
construct `rustysynth` at that exact rate; neither side assumes 44.1 kHz. The
optional `when` values are absolute audio-clock seconds from the initialization
response; the Rust command queue schedules them at the corresponding rendered
sample frame.
`engine_note_on`, note-off, panic, channel mix, and transport commands enqueue
bounded real-time messages. The CPAL callback performs no allocation, I/O, or
mutex/RwLock waits.

### Project, notes, MIDI files, and transport

| Command | Payload | Result |
| --- | --- | --- |
| `project_get_snapshot` | `{}` | `ProjectSnapshot` |
| `project_replace` | `{ project: ProjectSnapshot }` | `ProjectSnapshot` |
| `project_load_demo` | `{}` | `ProjectSnapshot` |
| `project_push_undo` | `{}` | `void` |
| `project_set_name` | `{ name: string }` | `ProjectSnapshot` |
| `project_set_track` | `{ channel: number, name?: string, program?: number, instrumentId?: string, armed?: boolean }` | `NativeTrack` |
| `project_set_track_mix` | `{ channel: number, volume: number, muted: boolean, solo: boolean }` | `NativeTrack` |
| `project_set_arrangement_bars` | `{ bars: number }` | `number` |
| `notes_add` | `{ channel: number, note: NoteInput }` | `SequencerNote` |
| `notes_insert` | `{ channel: number, notes: NoteInput[] }` | `SequencerNote[]` |
| `notes_update` | `{ channel: number, updates: NoteUpdate[], recordUndo: boolean }` | `SequencerNote[]` |
| `notes_delete` | `{ channel: number, ids: string[] }` | `number` |
| `notes_quantize` | `{ channel: number, ids: string[] | null, grid: QuantizeGrid }` | `number` |
| `notes_trim` | `{ channel: number, startBeats?: number, endBeats?: number, shiftToStart?: boolean }` | `SequencerNote[]` |
| `notes_section_copy` | `{ startBeats: number, endBeats: number, channels: number[] | null }` | `SectionClipboard` |
| `notes_section_paste` | `{ clipboard: SectionClipboard, targetStartBeats: number, targetChannel?: number }` | `number` |
| `notes_section_duplicate` | `{ startBeats: number, endBeats: number, channels: number[] | null }` | `SectionDuplicateResult` |
| `notes_section_clear` | `{ startBeats: number, endBeats: number, channels: number[] | null }` | `number` |
| `project_undo` / `project_redo` | `{}` | `boolean` |
| `midi_import` | `{ fileName: string, bytes: number[] }` | `{ project: ProjectSnapshot, trackCount: number, noteCount: number, name: string }` |
| `midi_export` | `{ title?: string }` | `{ fileName: string, bytes: number[] }` |
| `transport_get_snapshot` | `{}` | `TransportSnapshot` |
| `transport_play` / `transport_pause` | `{}` | `TransportSnapshot` |
| `transport_stop` | `{ resetToStart?: boolean }` | `TransportSnapshot` |
| `transport_seek` | `{ seconds: number }` | `TransportSnapshot` |
| `transport_set_tempo` | `{ bpm: number }` | `TransportSnapshot` |
| `transport_set_recording` | `{ enabled: boolean }` | `TransportSnapshot` |
| `transport_set_loop` | `{ enabled: boolean }` | `TransportSnapshot` |
| `transport_set_metronome` | `{ enabled: boolean }` | `TransportSnapshot` |
| `transport_set_quantize` | `{ grid: QuantizeGrid }` | `TransportSnapshot` |

`NoteInput` is `{ note: number, velocity: number, startTime: number, duration: number }`;
`NoteUpdate` is `{ id: string, note?: number, startTime?: number, duration?: number, velocity?: number }`.
`ProjectSnapshot` is `{ projectName: string, bpm: number, referenceBpm: number,
tracks: TrackState[], arrangementBars: number, canUndo: boolean, canRedo: boolean }`.
Rust is authoritative for
transport and the project snapshot used by playback;
undo/redo, section edits, import, and program selection must keep the same response
semantics as the current sequencer.

### MIDI devices and events

| Command | Payload | Result |
| --- | --- | --- |
| `midi_list_ports` | `{}` | `{ inputs: MidiPort[], outputs: MidiPort[] }` |
| `midi_select_input` | `{ id: string | null }` (`null` means all inputs) | `string | null` |
| `midi_disconnect_inputs` | `{}` | `void` |
| `midi_select_output` | `{ id: string | null }` | `string | null` |
| `midi_output_note_on` | `{ channel: number, note: number, velocity: number }` | `void` |
| `midi_output_note_off` | `{ channel: number, note: number }` | `void` |

`MidiPort` is `{ id: string, name: string, manufacturer: string, state: string,
direction: 'input' | 'output' }`. Subscribe to `midi://input-event` with
`{ kind: 'noteOn' | 'noteOff', channel: number, note: number, velocity: number }`
and `midi://ports-changed` with `{ inputs: MidiPort[], outputs: MidiPort[] }`.
The ports-changed event is emitted for initial enumeration and hot-plug updates.
The native watcher polls every 1.5 seconds and only emits for a changed port list.
Native input callbacks route notes directly to CPAL and recording in Rust before
emitting `midi://input-event`; the event is UI illumination only and must not be
sent back as another audio note.

### Telemetry and lifecycle events

- `studio://transport` emits `{ transport: TransportSnapshot }` at 30 Hz while
  playing and on state changes while stopped. It includes seconds, bar/beat,
  tempo, record, loop, metronome state, and the active audible note numbers.
- `studio://project-changed` emits `{ project: ProjectSnapshot }` after committed
  note, track, import, undo, or redo changes, not once per audio buffer.
- `studio://scope` emits `{ peaks: number[], activeVoiceCount: number }` at about
  30 Hz. `peaks` contains signed, downsampled stereo-mix peak samples for the
  oscilloscope.
- `studio://engine-status` emits `{ status: string, message?: string,
  sampleRateHz: number, outputDeviceName: string, soundFontLoaded: boolean,
  soundFontName: string, audioTimeSec: number }`.
- Errors are also returned as rejected command invocations. Listener setup and
  teardown use Tauri v2 `listen`/`UnlistenFn`; events are not polled per buffer.

## Milestone 3 implementation

Tauri mode uses `TauriSequencerBackend` and `TauriMidiInputManager`. The TypeScript
sequencer model is only an optimistic editing cache; it does not schedule notes or
own desktop transport. Rust owns the authoritative project, undo/redo, transport,
recording, native MIDI routing, and MIDI file parsing/export. Edited snapshots are
debounced through `project_replace`; edits are reflected immediately in the local
cache and reconciled from `studio://project-changed`. The browser
`WebStudioBackend` remains on the original Web Audio/Web MIDI/JavaScript scheduler.

The CPAL callback advances transport by rendered frame count at the negotiated
sample rate. Rust compiles project edits to immutable, beat-sorted
`Arc<CompiledSong>` snapshots and sends them through the audio command ring; replaced
snapshots are returned to a separate ring for reclamation off the callback. Note
starts/ends, loop wraps, stop/pause/seek releases, and metronome clicks are handled
at sample boundaries. A 30 Hz worker emits transport snapshots from a separate
cache and never locks the project state from the audio callback.

Additional native events and commands:

- `transport_get_snapshot` returns the initial `TransportSnapshot`; each transport
  snapshot includes `activeNotes` for currently audible sequencer notes.
- `midi_disconnect_inputs` releases native input connections when the MIDI adapter
  is destroyed. `midi_select_input` with a null ID still selects all inputs.
- Native MIDI input events carry a routed marker for UI-only piano illumination;
  QWERTY and piano-dock notes still route through Rust commands. Both input types
  record against the CPAL transport beat and active quantize grid.
- Native MIDI parsing/export uses `midly`. It supports metrical timing and tempo
  changes on import; SMPTE-timed files are rejected explicitly.
- `project_load_demo` creates the same four-bar demo arrangement natively.
- Development builds optimize `rustysynth` and `cpal` at level 3 so DSP and
  SoundFont parsing are not left at the default debug optimization level.

## Real-time ownership

CPAL owns the negotiated output stream and sample rate. The render callback only
drains lock-free, bounded commands, renders into its provided output buffer, and
updates preallocated telemetry. UI/MIDI threads enqueue note, track-mix, and
transport changes; the callback never accesses a mutex, allocates, or performs I/O.
Telemetry is aggregated in shared atomics/preallocated buffers and sampled through
the events above. MIDI port enumeration and `.mid` parsing/export stay off the
audio thread.
