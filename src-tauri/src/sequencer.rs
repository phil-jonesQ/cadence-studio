use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use midly::{
    num::{u15, u24, u28, u4, u7},
    Format, Header, MetaMessage, MidiMessage, Smf, Timing, TrackEvent, TrackEventKind,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::audio_engine::{
    AudioCommand, AudioEngine, CompiledChannel, CompiledNote, CompiledSong, TransportCommand,
};

const TRACK_COUNT: usize = 16;
const MAX_UNDO_STEPS: usize = 40;
const TELEMETRY_INTERVAL: Duration = Duration::from_millis(33);

const DEFAULT_INSTRUMENTS: [&str; TRACK_COUNT] = [
    "acoustic_grand_piano",
    "electric_piano_1",
    "synth_bass_1",
    "lead_2_sawtooth",
    "string_ensemble_1",
    "acoustic_guitar_nylon",
    "drawbar_organ",
    "pad_2_warm",
    "trumpet",
    "standard_drum_kit",
    "marimba",
    "tenor_sax",
    "flute",
    "electric_guitar_clean",
    "acoustic_bass",
    "harpsichord",
];
const DEFAULT_PROGRAMS: [u8; TRACK_COUNT] =
    [0, 4, 32, 81, 48, 24, 16, 89, 56, 0, 12, 66, 73, 27, 32, 6];

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequencerNote {
    pub id: String,
    pub note: u8,
    pub velocity: u8,
    pub start_time: f64,
    pub duration: f64,
    pub channel: u8,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInput {
    #[serde(default)]
    pub id: Option<String>,
    pub note: u8,
    pub velocity: u8,
    pub start_time: f64,
    pub duration: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteUpdate {
    pub id: String,
    pub note: Option<u8>,
    pub start_time: Option<f64>,
    pub duration: Option<f64>,
    pub velocity: Option<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionClipboardItem {
    pub channel: u8,
    pub note: u8,
    pub velocity: u8,
    pub offset_beats: f64,
    pub duration_beats: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionClipboard {
    pub span_beats: f64,
    pub all_tracks: bool,
    pub source_channel: u8,
    pub items: Vec<SectionClipboardItem>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionDuplicateResult {
    pub copied: usize,
    pub pasted: usize,
    pub next_start_beats: f64,
    pub next_end_beats: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTrack {
    pub channel: u8,
    pub name: String,
    pub instrument_id: String,
    pub program: u8,
    pub volume: f32,
    pub muted: bool,
    pub solo: bool,
    pub armed: bool,
    pub notes: Vec<SequencerNote>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshot {
    pub project_name: String,
    pub bpm: f64,
    pub reference_bpm: f64,
    pub arrangement_bars: u32,
    pub tracks: Vec<NativeTrack>,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportSnapshot {
    pub project_name: String,
    pub is_playing: bool,
    pub is_recording: bool,
    pub playhead_sec: f64,
    pub total_duration_sec: f64,
    pub reference_duration_sec: f64,
    pub arrangement_bars: u32,
    pub bpm: f64,
    pub metronome_enabled: bool,
    pub quantize: String,
    pub loop_enabled: bool,
    pub current_bar: u32,
    pub current_beat: u32,
    pub active_notes: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectChangedEvent {
    project: ProjectSnapshot,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransportEvent {
    transport: TransportSnapshot,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiImportResult {
    project: ProjectSnapshot,
    track_count: usize,
    note_count: usize,
    name: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiExportResult {
    file_name: String,
    bytes: Vec<u8>,
}

#[derive(Clone)]
struct PendingLiveNote {
    note: u8,
    velocity: u8,
    start_beats: f64,
    channels: Vec<u8>,
    recorded: bool,
}

struct ProjectState {
    project_name: String,
    bpm: f64,
    reference_bpm: f64,
    min_arrangement_bars: u32,
    tracks: Vec<NativeTrack>,
    is_playing: bool,
    is_recording: bool,
    metronome_enabled: bool,
    loop_enabled: bool,
    quantize: String,
    playhead_sec: f64,
    scheduled_note_ids: HashSet<String>,
    pending_live_notes: HashMap<(u8, u8), VecDeque<PendingLiveNote>>,
    recorded_in_pass: bool,
    undo_stack: Vec<Vec<Vec<SequencerNote>>>,
    redo_stack: Vec<Vec<Vec<SequencerNote>>>,
    next_note_id: u64,
}

impl Default for ProjectState {
    fn default() -> Self {
        let tracks = (0..TRACK_COUNT)
            .map(|channel| NativeTrack {
                channel: channel as u8,
                name: if channel == 9 {
                    "Drums".to_string()
                } else {
                    format!("Track {}", channel + 1)
                },
                instrument_id: DEFAULT_INSTRUMENTS[channel].to_string(),
                program: DEFAULT_PROGRAMS[channel],
                volume: 0.82,
                muted: false,
                solo: false,
                armed: channel == 0,
                notes: Vec::new(),
            })
            .collect();
        Self {
            project_name: "Untitled Session".to_string(),
            bpm: 120.0,
            reference_bpm: 120.0,
            min_arrangement_bars: 8,
            tracks,
            is_playing: false,
            is_recording: false,
            metronome_enabled: true,
            loop_enabled: false,
            quantize: "1/16".to_string(),
            playhead_sec: 0.0,
            scheduled_note_ids: HashSet::new(),
            pending_live_notes: HashMap::new(),
            recorded_in_pass: false,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            next_note_id: 1,
        }
    }
}

impl ProjectState {
    fn reference_duration_sec(&self) -> f64 {
        self.tracks
            .iter()
            .flat_map(|track| &track.notes)
            .map(|note| note.start_time + note.duration)
            .fold(0.0_f64, f64::max)
    }

    fn arrangement_bars(&self) -> u32 {
        let song_beats = self.reference_duration_sec() * self.reference_bpm / 60.0;
        let song_bars = if song_beats > 0.001 {
            (song_beats / 4.0).ceil() as u32
        } else {
            0
        };
        self.min_arrangement_bars.max(song_bars).clamp(1, 256)
    }

    fn project_snapshot(&self) -> ProjectSnapshot {
        ProjectSnapshot {
            project_name: self.project_name.clone(),
            bpm: self.bpm,
            reference_bpm: self.reference_bpm,
            arrangement_bars: self.arrangement_bars(),
            tracks: self.tracks.clone(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    fn transport_snapshot(&self) -> TransportSnapshot {
        let reference_duration_sec = self.reference_duration_sec();
        let total_duration_sec = reference_duration_sec * self.reference_bpm / self.bpm;
        let beat_sec = 60.0 / self.bpm;
        let total_beats = self.playhead_sec / beat_sec;
        let scale = self.reference_bpm / self.bpm;
        let any_solo = self.tracks.iter().any(|track| track.solo);
        let active_notes = self
            .tracks
            .iter()
            .filter(|track| !track.muted && (!any_solo || track.solo))
            .flat_map(|track| track.notes.iter())
            .filter(|note| {
                let start = note.start_time * scale;
                let end = start + note.duration * scale;
                self.is_playing && self.playhead_sec >= start && self.playhead_sec < end
            })
            .map(|note| note.note)
            .collect();
        TransportSnapshot {
            project_name: self.project_name.clone(),
            is_playing: self.is_playing,
            is_recording: self.is_recording,
            playhead_sec: self.playhead_sec,
            total_duration_sec,
            reference_duration_sec,
            arrangement_bars: self.arrangement_bars(),
            bpm: self.bpm,
            metronome_enabled: self.metronome_enabled,
            quantize: self.quantize.clone(),
            loop_enabled: self.loop_enabled,
            current_bar: (total_beats / 4.0).floor() as u32 + 1,
            current_beat: (total_beats % 4.0).floor() as u32 + 1,
            active_notes,
        }
    }

    fn next_id(&mut self) -> String {
        let id = format!("n_{}", self.next_note_id);
        self.next_note_id = self.next_note_id.wrapping_add(1).max(1);
        id
    }

    fn capture_notes(&self) -> Vec<Vec<SequencerNote>> {
        self.tracks
            .iter()
            .map(|track| track.notes.clone())
            .collect()
    }

    fn push_undo(&mut self) {
        self.push_undo_snapshot(self.capture_notes());
    }

    fn push_undo_snapshot(&mut self, snapshot: Vec<Vec<SequencerNote>>) {
        self.undo_stack.push(snapshot);
        if self.undo_stack.len() > MAX_UNDO_STEPS {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
    }

    fn get_armed_channels(&self) -> Vec<u8> {
        let armed: Vec<u8> = self
            .tracks
            .iter()
            .filter(|track| track.armed)
            .map(|track| track.channel)
            .collect();
        if armed.is_empty() {
            vec![0]
        } else {
            armed
        }
    }

    fn set_notes(&mut self, notes: Vec<Vec<SequencerNote>>) {
        for (index, track) in self.tracks.iter_mut().enumerate() {
            track.notes = notes.get(index).cloned().unwrap_or_default();
        }
        self.scheduled_note_ids.clear();
    }
}

pub struct SequencerEngine {
    project: Arc<Mutex<ProjectState>>,
    transport_cache: Arc<Mutex<TransportSnapshot>>,
    worker_stop: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl Default for SequencerEngine {
    fn default() -> Self {
        let project = ProjectState::default();
        let transport_cache = Arc::new(Mutex::new(project.transport_snapshot()));
        Self {
            project: Arc::new(Mutex::new(project)),
            transport_cache,
            worker_stop: Arc::new(AtomicBool::new(false)),
            worker: Mutex::new(None),
        }
    }
}

impl Drop for SequencerEngine {
    fn drop(&mut self) {
        self.worker_stop.store(true, Ordering::Release);
        if let Ok(worker) = self.worker.get_mut() {
            if let Some(worker) = worker.take() {
                let _ = worker.join();
            }
        }
    }
}

impl SequencerEngine {
    pub(crate) fn handle_live_note_on(
        &self,
        audio: &AudioEngine,
        note: u8,
        velocity: u8,
        source_channel: Option<u8>,
    ) -> Result<(), String> {
        if note > 127 || velocity == 0 || velocity > 127 {
            return Err("Live note and velocity must be in MIDI range".to_string());
        }
        let position = audio.transport_position()?;
        let start_beats =
            sample_pos_to_beats(position.sample_pos, position.sample_rate, position.bpm);
        let mut project = self
            .project
            .lock()
            .map_err(|_| "Project state is unavailable".to_string())?;
        sync_playhead(&mut project, position);
        let targets = if let Some(channel) = source_channel.filter(|channel| *channel < 16) {
            if project.tracks[channel as usize].armed {
                vec![channel]
            } else {
                project.get_armed_channels()
            }
        } else {
            project.get_armed_channels()
        };
        let recorded = position.recording && position.playing;
        let key = (source_channel.unwrap_or(16), note);
        project
            .pending_live_notes
            .entry(key)
            .or_default()
            .push_back(PendingLiveNote {
                note,
                velocity,
                start_beats,
                channels: targets.clone(),
                recorded,
            });
        drop(project);
        for channel in targets {
            audio.enqueue(
                AudioCommand::NoteOn {
                    channel,
                    note,
                    velocity,
                },
                None,
            )?;
        }
        Ok(())
    }

    pub(crate) fn handle_live_note_off(
        &self,
        app: &AppHandle,
        audio: &AudioEngine,
        note: u8,
        source_channel: Option<u8>,
    ) -> Result<(), String> {
        if note > 127 {
            return Err("Live note must be in MIDI range".to_string());
        }
        let position = audio.transport_position()?;
        let end_beats =
            sample_pos_to_beats(position.sample_pos, position.sample_rate, position.bpm);
        let mut project = self
            .project
            .lock()
            .map_err(|_| "Project state is unavailable".to_string())?;
        sync_playhead(&mut project, position);
        let key = (source_channel.unwrap_or(16), note);
        let pending = project
            .pending_live_notes
            .get_mut(&key)
            .and_then(VecDeque::pop_front);
        if project
            .pending_live_notes
            .get(&key)
            .is_some_and(VecDeque::is_empty)
        {
            project.pending_live_notes.remove(&key);
        }
        let channels = pending
            .as_ref()
            .map(|pending| pending.channels.clone())
            .unwrap_or_else(|| project.get_armed_channels());
        let mut project_changed = false;
        if let Some(pending) = pending.filter(|pending| pending.recorded) {
            let start_beats = quantize_recorded_beat(pending.start_beats, &project.quantize)?;
            let end_beats = end_beats.max(start_beats + 0.06 * project.reference_bpm / 60.0);
            let reference_bpm = project.reference_bpm;
            if !project.recorded_in_pass {
                project.push_undo();
                project.recorded_in_pass = true;
            }
            for channel in pending.channels {
                let id = project.next_id();
                let track = get_track_mut(&mut project, channel)?;
                track.notes.push(SequencerNote {
                    id,
                    note: pending.note,
                    velocity: pending.velocity,
                    start_time: start_beats * 60.0 / reference_bpm,
                    duration: (end_beats - start_beats) * 60.0 / reference_bpm,
                    channel,
                });
                sort_notes(track);
            }
            project_changed = true;
        }
        drop(project);
        for channel in channels {
            audio.enqueue(AudioCommand::NoteOff { channel, note }, None)?;
        }
        if project_changed {
            self.emit_project(app);
        }
        Ok(())
    }

    fn ensure_worker(&self, app: AppHandle) -> Result<(), String> {
        let mut worker = self
            .worker
            .lock()
            .map_err(|_| "Sequencer worker state is unavailable".to_string())?;
        if worker.is_none() {
            self.worker_stop.store(false, Ordering::Release);
            let project = Arc::clone(&self.project);
            let transport_cache = Arc::clone(&self.transport_cache);
            let stop = Arc::clone(&self.worker_stop);
            *worker = Some(
                thread::Builder::new()
                    .name("cadence-sequencer".to_string())
                    .spawn(move || scheduler_loop(app, project, transport_cache, stop))
                    .map_err(|error| format!("Could not start sequencer: {error}"))?,
            );
        }
        Ok(())
    }

    fn project_snapshot(&self) -> Result<ProjectSnapshot, String> {
        self.project
            .lock()
            .map(|state| state.project_snapshot())
            .map_err(|_| "Project state is unavailable".to_string())
    }

    fn emit_project(&self, app: &AppHandle) {
        if let Ok(project) = self.project_snapshot() {
            if let Err(error) = self.publish_compiled_song(app) {
                let _ = app.emit("studio://sequencer-error", error);
            }
            let _ = self.refresh_transport_cache();
            let _ = app.emit("studio://project-changed", ProjectChangedEvent { project });
        }
    }

    fn publish_compiled_song(&self, app: &AppHandle) -> Result<(), String> {
        let project = self
            .project
            .lock()
            .map_err(|_| "Project state is unavailable".to_string())?;
        let mut notes = Vec::new();
        let mut programs = [0; TRACK_COUNT];
        let mut channels = [CompiledChannel::DEFAULT; TRACK_COUNT];
        for track in &project.tracks {
            let channel = track.channel as usize;
            programs[channel] = track.program;
            channels[channel] = CompiledChannel {
                volume: track.volume,
                muted: track.muted,
                solo: track.solo,
            };
            for note in &track.notes {
                let start_beat = note.start_time * project.reference_bpm / 60.0;
                let duration_beats = note.duration * project.reference_bpm / 60.0;
                notes.push(CompiledNote {
                    start_beat,
                    end_beat: start_beat + duration_beats.max(0.001),
                    channel: note.channel,
                    note: note.note,
                    velocity: note.velocity,
                });
            }
        }
        notes.sort_by(|left, right| left.start_beat.total_cmp(&right.start_beat));
        let length_beats = notes
            .iter()
            .map(|note| note.end_beat)
            .fold(0.0_f64, f64::max);
        drop(project);
        app.state::<AudioEngine>().enqueue(
            AudioCommand::InstallSong(Arc::new(CompiledSong {
                notes,
                programs,
                channels,
                length_beats,
            })),
            None,
        )
    }

    fn emit_transport(&self, app: &AppHandle) {
        if let Ok(transport) = self.refresh_transport_cache() {
            let _ = app.emit("studio://transport", TransportEvent { transport });
        }
    }

    fn refresh_transport_cache(&self) -> Result<TransportSnapshot, String> {
        let transport = self
            .project
            .lock()
            .map_err(|_| "Transport state is unavailable".to_string())?
            .transport_snapshot();
        *self
            .transport_cache
            .lock()
            .map_err(|_| "Transport snapshot is unavailable".to_string())? = transport.clone();
        Ok(transport)
    }
}

fn scheduler_loop(
    app: AppHandle,
    project: Arc<Mutex<ProjectState>>,
    transport_cache: Arc<Mutex<TransportSnapshot>>,
    stop: Arc<AtomicBool>,
) {
    let mut last_transport_emit = Instant::now();
    let mut last_playing = false;
    let mut last_recording = false;
    while !stop.load(Ordering::Acquire) {
        if last_transport_emit.elapsed() >= TELEMETRY_INTERVAL {
            let audio_state = app.state::<AudioEngine>();
            let position = audio_state.transport_position();
            if let (Ok(position), Ok(mut project)) = (position, project.lock()) {
                let transport_changed =
                    last_playing != position.playing || last_recording != position.recording;
                let transport = update_transport_snapshot(&mut project, position);
                drop(project);
                if let Ok(mut cached_transport) = transport_cache.lock() {
                    *cached_transport = transport.clone();
                    if position.playing || transport_changed {
                        let _ = app.emit("studio://transport", TransportEvent { transport });
                    }
                }
                last_playing = position.playing;
                last_recording = position.recording;
            }
            last_transport_emit = Instant::now();
        }
        thread::sleep(TELEMETRY_INTERVAL);
    }
}

#[tauri::command]
pub fn project_get_snapshot(state: State<'_, SequencerEngine>) -> Result<ProjectSnapshot, String> {
    state.project_snapshot()
}

#[tauri::command]
pub fn project_replace(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    project: ProjectSnapshot,
) -> Result<ProjectSnapshot, String> {
    if !project.bpm.is_finite()
        || !project.reference_bpm.is_finite()
        || project.tracks.len() != TRACK_COUNT
    {
        return Err("Project snapshot has invalid tempo or track count".to_string());
    }
    let mut channels = HashSet::new();
    let mut note_ids = HashSet::new();
    for track in &project.tracks {
        if track.channel >= TRACK_COUNT as u8
            || !channels.insert(track.channel)
            || !track.volume.is_finite()
            || track.program > 127
            || track.notes.len() > 100_000
            || track.notes.iter().any(|note| {
                note.channel != track.channel
                    || note.note > 127
                    || note.velocity > 127
                    || !note.start_time.is_finite()
                    || !note.duration.is_finite()
                    || !note_ids.insert(note.id.clone())
            })
        {
            return Err("Project snapshot contains invalid track or note data".to_string());
        }
    }

    let mut native = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    native.project_name = safe_project_name(&project.project_name);
    native.bpm = project.bpm.round().clamp(40.0, 240.0);
    native.reference_bpm = project.reference_bpm.clamp(40.0, 240.0);
    native.min_arrangement_bars = project.arrangement_bars.clamp(1, 256);
    let next_note_id = project
        .tracks
        .iter()
        .flat_map(|track| track.notes.iter())
        .filter_map(|note| note.id.strip_prefix("n_")?.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(1);
    native.next_note_id = native.next_note_id.max(next_note_id);
    native.tracks = project.tracks;
    native.scheduled_note_ids.clear();
    let tracks = native.tracks.clone();
    let snapshot = native.project_snapshot();
    drop(native);
    for track in tracks {
        audio.enqueue(
            AudioCommand::ProgramChange {
                channel: track.channel,
                program: track.program,
            },
            None,
        )?;
        audio.enqueue(
            AudioCommand::ChannelMix {
                channel: track.channel,
                volume: track.volume.clamp(0.0, 1.0),
                muted: track.muted,
                solo: track.solo,
            },
            None,
        )?;
    }
    state.emit_project(&app);
    Ok(snapshot)
}

#[tauri::command]
pub fn project_load_demo(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
) -> Result<ProjectSnapshot, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    project.push_undo();
    project.tracks = ProjectState::default().tracks;
    project.project_name = "Cadence Demo Groove".to_string();
    project.bpm = 116.0;
    project.reference_bpm = 116.0;
    project.playhead_sec = 0.0;
    project.is_playing = false;
    project.is_recording = false;
    project.pending_live_notes.clear();
    project.recorded_in_pass = false;
    project.min_arrangement_bars = 8;

    project.tracks[1].name = "Rhodes Chords".to_string();
    project.tracks[1].instrument_id = "electric_piano_1".to_string();
    project.tracks[1].program = 4;
    project.tracks[1].volume = 0.78;
    let chords = [
        (0.0, [60, 64, 67, 71]),
        (4.0, [57, 60, 64, 69]),
        (8.0, [53, 57, 60, 64]),
        (12.0, [55, 59, 62, 67]),
    ];
    for (bar_beat, notes) in chords {
        for note in notes {
            add_demo_note(&mut project, 1, note, 84, bar_beat, 3.6)?;
        }
    }

    project.tracks[2].name = "Analog Bass".to_string();
    project.tracks[2].instrument_id = "synth_bass_1".to_string();
    project.tracks[2].program = 32;
    project.tracks[2].volume = 0.85;
    let bass_roots = [36, 33, 29, 31];
    let bass_pattern = [0.0, 0.75, 1.5, 2.0, 2.75, 3.5];
    for (bar, root) in bass_roots.into_iter().enumerate() {
        for (index, offset) in bass_pattern.into_iter().enumerate() {
            let note = if index == 5 { root + 12 } else { root };
            let velocity = if index % 2 == 0 { 105 } else { 88 };
            add_demo_note(
                &mut project,
                2,
                note,
                velocity,
                bar as f64 * 4.0 + offset,
                0.42,
            )?;
        }
    }

    project.tracks[0].name = "Grand Piano Lead".to_string();
    project.tracks[0].instrument_id = "acoustic_grand_piano".to_string();
    project.tracks[0].program = 0;
    project.tracks[0].armed = true;
    let melody = [
        (0.5, 76, 0.7),
        (1.5, 74, 0.4),
        (2.0, 72, 1.2),
        (4.5, 76, 0.7),
        (5.5, 79, 0.6),
        (6.5, 76, 1.0),
        (8.5, 74, 0.7),
        (9.5, 72, 0.5),
        (10.0, 69, 1.4),
        (12.5, 71, 0.6),
        (13.5, 74, 0.6),
        (14.5, 76, 1.2),
    ];
    for (start, note, duration) in melody {
        add_demo_note(&mut project, 0, note, 96, start, duration)?;
    }

    project.tracks[9].name = "Studio Drums".to_string();
    project.tracks[9].instrument_id = "standard_drum_kit".to_string();
    project.tracks[9].program = 0;
    project.tracks[9].volume = 0.88;
    for beat in 0..16 {
        let bar_beat = beat % 4;
        if bar_beat == 0 || bar_beat == 2 {
            add_demo_note(&mut project, 9, 36, 112, beat as f64, 0.25)?;
        }
        if bar_beat == 1 || bar_beat == 3 {
            add_demo_note(&mut project, 9, 38, 102, beat as f64, 0.2)?;
        }
        add_demo_note(&mut project, 9, 42, 86, beat as f64, 0.15)?;
        add_demo_note(
            &mut project,
            9,
            if bar_beat == 3 { 46 } else { 42 },
            64,
            beat as f64 + 0.5,
            0.15,
        )?;
    }
    for track in &mut project.tracks {
        sort_notes(track);
    }
    project.scheduled_note_ids.clear();
    let snapshot = project.project_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::Stop {
            position_beats: 0.0,
        }),
        None,
    )?;
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(snapshot)
}

fn add_demo_note(
    project: &mut ProjectState,
    channel: u8,
    note: u8,
    velocity: u8,
    start_beats: f64,
    duration_beats: f64,
) -> Result<(), String> {
    let id = project.next_id();
    let start_time = start_beats * 60.0 / project.reference_bpm;
    let duration = duration_beats * 60.0 / project.reference_bpm;
    let track = get_track_mut(project, channel)?;
    track.notes.push(SequencerNote {
        id,
        note,
        velocity,
        start_time,
        duration,
        channel,
    });
    Ok(())
}

#[tauri::command]
pub fn project_push_undo(state: State<'_, SequencerEngine>) -> Result<(), String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    project.push_undo();
    Ok(())
}

#[tauri::command]
pub fn project_set_name(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    name: String,
) -> Result<ProjectSnapshot, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    project.project_name = safe_project_name(&name);
    let snapshot = project.project_snapshot();
    drop(project);
    state.emit_project(&app);
    Ok(snapshot)
}

#[tauri::command]
pub fn project_set_track(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    channel: u8,
    name: Option<String>,
    program: Option<u8>,
    instrument_id: Option<String>,
    armed: Option<bool>,
) -> Result<NativeTrack, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let track = get_track_mut(&mut project, channel)?;
    if let Some(name) = name {
        track.name = safe_track_name(channel, &name);
    }
    if let Some(program) = program {
        if program > 127 {
            return Err("MIDI program must be between 0 and 127".to_string());
        }
        track.program = program;
    }
    if let Some(instrument_id) = instrument_id {
        track.instrument_id = instrument_id;
    }
    if let Some(armed) = armed {
        track.armed = armed;
    }
    let result = track.clone();
    drop(project);
    if program.is_some() {
        audio.enqueue(
            AudioCommand::ProgramChange {
                channel,
                program: result.program,
            },
            None,
        )?;
    }
    state.emit_project(&app);
    Ok(result)
}

#[tauri::command]
pub fn project_set_track_mix(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    channel: u8,
    volume: f32,
    muted: bool,
    solo: bool,
) -> Result<NativeTrack, String> {
    if !volume.is_finite() {
        return Err("Track volume must be finite".to_string());
    }
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let track = get_track_mut(&mut project, channel)?;
    track.volume = volume.clamp(0.0, 1.0);
    track.muted = muted;
    track.solo = solo;
    let result = track.clone();
    let inaudible: Vec<u8> = project
        .tracks
        .iter()
        .filter(|track| {
            track.muted || (project.tracks.iter().any(|candidate| candidate.solo) && !track.solo)
        })
        .map(|track| track.channel)
        .collect();
    drop(project);
    audio.enqueue(
        AudioCommand::ChannelMix {
            channel,
            volume: result.volume,
            muted,
            solo,
        },
        None,
    )?;
    for channel in inaudible {
        audio.enqueue(AudioCommand::Panic(Some(channel)), None)?;
    }
    state.emit_project(&app);
    Ok(result)
}

#[tauri::command]
pub fn notes_add(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    mut note: NoteInput,
) -> Result<SequencerNote, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    validate_note_input(&note)?;
    get_track_mut(&mut project, channel)?;
    project.push_undo();
    let id = note
        .id
        .take()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| project.next_id());
    let note = make_note(id, channel, note);
    let track = get_track_mut(&mut project, channel)?;
    track.notes.push(note.clone());
    sort_notes(track);
    project.scheduled_note_ids.clear();
    drop(project);
    state.emit_project(&app);
    Ok(note)
}

#[tauri::command]
pub fn notes_insert(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    notes: Vec<NoteInput>,
) -> Result<Vec<SequencerNote>, String> {
    if notes.len() > 100_000 {
        return Err("A single insert cannot contain more than 100,000 notes".to_string());
    }
    for note in &notes {
        validate_note_input(note)?;
    }
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    get_track_mut(&mut project, channel)?;
    if notes.is_empty() {
        return Ok(Vec::new());
    }
    project.push_undo();
    let mut added = Vec::with_capacity(notes.len());
    for mut input in notes {
        let id = input
            .id
            .take()
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| project.next_id());
        added.push(make_note(id, channel, input));
    }
    let track = get_track_mut(&mut project, channel)?;
    track.notes.extend(added.iter().cloned());
    sort_notes(track);
    project.scheduled_note_ids.clear();
    drop(project);
    state.emit_project(&app);
    Ok(added)
}

#[tauri::command]
pub fn notes_update(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    updates: Vec<NoteUpdate>,
    record_undo: bool,
) -> Result<Vec<SequencerNote>, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    get_track_mut(&mut project, channel)?;
    if updates.iter().any(|update| {
        update.start_time.is_some_and(|value| !value.is_finite())
            || update.duration.is_some_and(|value| !value.is_finite())
    }) {
        return Err("Note timing values must be finite".to_string());
    }
    if record_undo {
        project.push_undo();
    }
    let updates: HashMap<String, NoteUpdate> = updates
        .into_iter()
        .map(|update| (update.id.clone(), update))
        .collect();
    let track = get_track_mut(&mut project, channel)?;
    for note in &mut track.notes {
        if let Some(update) = updates.get(&note.id) {
            if let Some(value) = update.note {
                note.note = value.min(127);
            }
            if let Some(value) = update.velocity {
                note.velocity = value.clamp(1, 127);
            }
            if let Some(value) = update.start_time {
                note.start_time = value.max(0.0);
            }
            if let Some(value) = update.duration {
                note.duration = value.max(0.03);
            }
        }
    }
    sort_notes(track);
    let result = track.notes.clone();
    project.scheduled_note_ids.clear();
    drop(project);
    state.emit_project(&app);
    Ok(result)
}

#[tauri::command]
pub fn notes_delete(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    ids: Vec<String>,
) -> Result<usize, String> {
    let ids: HashSet<String> = ids.into_iter().collect();
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let track = get_track_mut(&mut project, channel)?;
    let before = track.notes.len();
    let remaining: Vec<SequencerNote> = track
        .notes
        .iter()
        .filter(|note| !ids.contains(&note.id))
        .cloned()
        .collect();
    let deleted = before - remaining.len();
    if deleted == 0 {
        return Ok(0);
    }
    project.push_undo();
    get_track_mut(&mut project, channel)?.notes = remaining;
    project.scheduled_note_ids.clear();
    drop(project);
    state.emit_project(&app);
    Ok(deleted)
}

#[tauri::command]
pub fn project_undo(app: AppHandle, state: State<'_, SequencerEngine>) -> Result<bool, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let Some(previous) = project.undo_stack.pop() else {
        return Ok(false);
    };
    let current = project.capture_notes();
    project.redo_stack.push(current);
    project.set_notes(previous);
    drop(project);
    state.emit_project(&app);
    Ok(true)
}

#[tauri::command]
pub fn project_redo(app: AppHandle, state: State<'_, SequencerEngine>) -> Result<bool, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let Some(next) = project.redo_stack.pop() else {
        return Ok(false);
    };
    let current = project.capture_notes();
    project.undo_stack.push(current);
    project.set_notes(next);
    drop(project);
    state.emit_project(&app);
    Ok(true)
}

#[tauri::command]
pub fn notes_quantize(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    ids: Option<Vec<String>>,
    grid: String,
) -> Result<usize, String> {
    let denominator = grid_denominator(&grid)?;
    let selected: Option<HashSet<String>> = ids.map(|values| values.into_iter().collect());
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let reference_bpm = project.reference_bpm;
    let track = project
        .tracks
        .get(channel as usize)
        .filter(|track| track.channel == channel)
        .ok_or_else(|| "MIDI channel must be between 0 and 15".to_string())?;
    let step_beats = 1.0 / denominator as f64;
    let mut updates = Vec::new();
    for note in &track.notes {
        if selected
            .as_ref()
            .is_some_and(|selected| !selected.is_empty() && !selected.contains(&note.id))
        {
            continue;
        }
        let start_beats = note.start_time * reference_bpm / 60.0;
        let quantized = (start_beats / step_beats).round().max(0.0) * step_beats;
        let start_time = quantized * 60.0 / reference_bpm;
        if (start_time - note.start_time).abs() > 0.0005 {
            updates.push((note.id.clone(), start_time));
        }
    }
    let moved = updates.len();
    if moved > 0 {
        project.push_undo();
        let track = get_track_mut(&mut project, channel)?;
        for note in &mut track.notes {
            if let Some((_, start_time)) = updates.iter().find(|(id, _)| id == &note.id) {
                note.start_time = *start_time;
                note.duration = note.duration.max(0.03);
            }
        }
        sort_notes(track);
        project.scheduled_note_ids.clear();
        drop(project);
        state.emit_project(&app);
    }
    Ok(moved)
}

#[tauri::command]
pub fn notes_trim(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    channel: u8,
    start_beats: Option<f64>,
    end_beats: Option<f64>,
    shift_to_start: Option<bool>,
) -> Result<Vec<SequencerNote>, String> {
    if start_beats.is_some_and(|value| !value.is_finite())
        || end_beats.is_some_and(|value| !value.is_finite())
    {
        return Err("Trim range must be finite".to_string());
    }
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let undo_snapshot = project.capture_notes();
    let reference_bpm = project.reference_bpm;
    let track = get_track_mut(&mut project, channel)?;
    if track.notes.is_empty() {
        return Ok(Vec::new());
    }
    let mut changed = false;
    if start_beats.is_none() && end_beats.is_none() {
        let min_start = track
            .notes
            .iter()
            .map(|note| note.start_time)
            .fold(f64::INFINITY, f64::min);
        if min_start > 0.001 && min_start.is_finite() {
            for note in &mut track.notes {
                note.start_time = (note.start_time - min_start).max(0.0);
            }
            changed = true;
        }
    } else {
        let start = start_beats.unwrap_or(0.0);
        let end = end_beats.unwrap_or_else(|| {
            track
                .notes
                .iter()
                .map(|note| (note.start_time + note.duration) * reference_bpm / 60.0)
                .fold(start + 0.25, f64::max)
        });
        let min_sec = start.min(end).max(0.0) * 60.0 / reference_bpm;
        let max_sec =
            (start.max(end)).max((min_sec * reference_bpm / 60.0) + 0.05) * 60.0 / reference_bpm;
        let shift = shift_to_start.unwrap_or(true);
        let mut trimmed = Vec::new();
        for note in &track.notes {
            let note_end = note.start_time + note.duration;
            if note_end <= min_sec || note.start_time >= max_sec {
                changed = true;
                continue;
            }
            let clamped_start = note.start_time.max(min_sec);
            let clamped_end = note_end.min(max_sec);
            let duration = clamped_end - clamped_start;
            if duration < 0.02 {
                changed = true;
                continue;
            }
            if clamped_start != note.start_time || duration != note.duration {
                changed = true;
            }
            let mut trimmed_note = note.clone();
            trimmed_note.start_time = if shift {
                clamped_start - min_sec
            } else {
                clamped_start
            };
            trimmed_note.duration = duration;
            trimmed.push(trimmed_note);
        }
        track.notes = trimmed;
    }
    if changed {
        project.push_undo_snapshot(undo_snapshot);
        let track = get_track_mut(&mut project, channel)?;
        sort_notes(track);
        project.scheduled_note_ids.clear();
    }
    let result = get_track_mut(&mut project, channel)?.notes.clone();
    drop(project);
    if changed {
        state.emit_project(&app);
    }
    Ok(result)
}

#[tauri::command]
pub fn notes_section_copy(
    state: State<'_, SequencerEngine>,
    start_beats: f64,
    end_beats: f64,
    channels: Option<Vec<u8>>,
) -> Result<SectionClipboard, String> {
    validate_finite(&[start_beats, end_beats])?;
    let project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    Ok(copy_section_state(
        &project,
        start_beats,
        end_beats,
        channels.as_deref(),
    ))
}

#[tauri::command]
pub fn notes_section_paste(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    clipboard: SectionClipboard,
    target_start_beats: f64,
    target_channel: Option<u8>,
) -> Result<usize, String> {
    validate_finite(&[target_start_beats, clipboard.span_beats])?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let pasted = paste_section_state(&mut project, &clipboard, target_start_beats, target_channel)?;
    drop(project);
    if pasted > 0 {
        state.emit_project(&app);
    }
    Ok(pasted)
}

#[tauri::command]
pub fn notes_section_duplicate(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    start_beats: f64,
    end_beats: f64,
    channels: Option<Vec<u8>>,
) -> Result<SectionDuplicateResult, String> {
    validate_finite(&[start_beats, end_beats])?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let start = start_beats.min(end_beats).max(0.0);
    let end = start_beats.max(end_beats).max(start + 0.25);
    let clip = copy_section_state(&project, start, end, channels.as_deref());
    let copied = clip.items.len();
    if copied == 0 {
        return Ok(SectionDuplicateResult {
            copied: 0,
            pasted: 0,
            next_start_beats: start,
            next_end_beats: end,
        });
    }
    let target_channel = channels
        .as_ref()
        .and_then(|values| (values.len() == 1).then_some(values[0]));
    let pasted = paste_section_state(&mut project, &clip, end, target_channel)?;
    drop(project);
    state.emit_project(&app);
    Ok(SectionDuplicateResult {
        copied,
        pasted,
        next_start_beats: end,
        next_end_beats: end + clip.span_beats,
    })
}

#[tauri::command]
pub fn notes_section_clear(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    start_beats: f64,
    end_beats: f64,
    channels: Option<Vec<u8>>,
) -> Result<usize, String> {
    validate_finite(&[start_beats, end_beats])?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let start = start_beats.min(end_beats).max(0.0);
    let end = start_beats.max(end_beats).max(start + 0.25);
    let target_channels = normalize_channels(&project, channels.as_deref());
    let ref_bpm = project.reference_bpm;
    let mut changes = Vec::new();
    let mut removed = 0;
    for channel in target_channels {
        let track = get_track_mut(&mut project, channel)?;
        let kept: Vec<SequencerNote> = track
            .notes
            .iter()
            .filter(|note| {
                let beats = note.start_time * ref_bpm / 60.0;
                let inside = beats >= start - 0.001 && beats < end - 0.001;
                if inside {
                    removed += 1;
                }
                !inside
            })
            .cloned()
            .collect();
        changes.push((channel, kept));
    }
    if removed == 0 {
        return Ok(0);
    }
    project.push_undo();
    for (channel, notes) in changes {
        get_track_mut(&mut project, channel)?.notes = notes;
    }
    project.scheduled_note_ids.clear();
    drop(project);
    state.emit_project(&app);
    Ok(removed)
}

#[tauri::command]
pub fn project_set_arrangement_bars(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    bars: u32,
) -> Result<u32, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    project.min_arrangement_bars = bars.clamp(1, 256);
    let result = project.arrangement_bars();
    drop(project);
    state.emit_project(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_play(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
) -> Result<TransportSnapshot, String> {
    state.ensure_worker(app.clone())?;
    let position = audio.transport_position()?;
    let position_beats =
        sample_pos_to_beats(position.sample_pos, position.sample_rate, position.bpm);
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    if !project.is_playing {
        project.is_playing = true;
    }
    let bpm = project.bpm;
    let recording = project.is_recording;
    let loop_enabled = project.loop_enabled;
    let metronome_enabled = project.metronome_enabled;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::Start {
            position_beats,
            bpm,
            recording,
            loop_enabled,
            metronome_enabled,
        }),
        None,
    )?;
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_get_snapshot(
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
) -> Result<TransportSnapshot, String> {
    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    let result = project.transport_snapshot();
    drop(project);
    Ok(result)
}

#[tauri::command]
pub fn transport_pause(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
) -> Result<TransportSnapshot, String> {
    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    flush_recorded_notes(&mut project)?;
    project.is_playing = false;
    project.is_recording = false;
    project.scheduled_note_ids.clear();
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(AudioCommand::Transport(TransportCommand::Pause), None)?;
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_stop(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    reset_to_start: Option<bool>,
) -> Result<TransportSnapshot, String> {
    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    let was_active = project.is_playing || project.is_recording;
    flush_recorded_notes(&mut project)?;
    project.is_playing = false;
    project.is_recording = false;
    if reset_to_start.unwrap_or(false) || !was_active {
        project.playhead_sec = 0.0;
    }
    let position_beats = project.playhead_sec * project.bpm / 60.0;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::Stop { position_beats }),
        None,
    )?;
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_seek(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    seconds: f64,
) -> Result<TransportSnapshot, String> {
    if !seconds.is_finite() {
        return Err("Seek position must be finite".to_string());
    }
    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    let max_song = project.reference_duration_sec() * project.reference_bpm / project.bpm;
    let arrangement_sec = (60.0 / project.bpm) * (project.arrangement_bars() as f64 * 4.0);
    let max_editable = max_song
        .max(arrangement_sec)
        .max((60.0 / project.bpm) * 256.0);
    let upper_bound = if project.is_playing {
        max_song.max(arrangement_sec)
    } else {
        max_editable
    };
    project.playhead_sec = seconds.max(0.0).min(upper_bound);
    let position_beats = project.playhead_sec * project.bpm / 60.0;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::Seek { position_beats }),
        None,
    )?;
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_set_tempo(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    bpm: f64,
) -> Result<TransportSnapshot, String> {
    if !bpm.is_finite() {
        return Err("Tempo must be finite".to_string());
    }
    let position = audio.transport_position()?;
    let position_beats =
        sample_pos_to_beats(position.sample_pos, position.sample_rate, position.bpm);
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    let next_bpm = bpm.round().clamp(40.0, 240.0);
    if next_bpm != project.bpm {
        project.bpm = next_bpm;
        project.playhead_sec = position_beats * 60.0 / next_bpm;
    }
    let current_bpm = project.bpm;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::SetTempo {
            bpm: current_bpm,
            position_beats,
        }),
        None,
    )?;
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_set_recording(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    enabled: bool,
) -> Result<TransportSnapshot, String> {
    if enabled {
        state.ensure_worker(app.clone())?;
    }
    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    let position_beats =
        sample_pos_to_beats(position.sample_pos, position.sample_rate, position.bpm);
    let was_playing = project.is_playing;
    if enabled {
        project.recorded_in_pass = false;
        project.is_recording = true;
        if !was_playing {
            project.is_playing = true;
        }
    } else {
        flush_recorded_notes(&mut project)?;
        project.is_recording = false;
    }
    let result = project.transport_snapshot();
    let bpm = project.bpm;
    let loop_enabled = project.loop_enabled;
    let metronome_enabled = project.metronome_enabled;
    drop(project);
    if enabled && !was_playing {
        audio.enqueue(
            AudioCommand::Transport(TransportCommand::Start {
                position_beats,
                bpm,
                recording: true,
                loop_enabled,
                metronome_enabled,
            }),
            None,
        )?;
    } else {
        audio.enqueue(
            AudioCommand::Transport(TransportCommand::SetRecording(enabled)),
            None,
        )?;
    }
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_set_loop(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    enabled: bool,
) -> Result<TransportSnapshot, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    project.loop_enabled = enabled;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::SetLoop(enabled)),
        None,
    )?;
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_set_metronome(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    enabled: bool,
) -> Result<TransportSnapshot, String> {
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    project.metronome_enabled = enabled;
    let result = project.transport_snapshot();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::SetMetronome(enabled)),
        None,
    )?;
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn transport_set_quantize(
    app: AppHandle,
    state: State<'_, SequencerEngine>,
    grid: String,
) -> Result<TransportSnapshot, String> {
    quantize_denominator(&grid)?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Transport state is unavailable".to_string())?;
    project.quantize = grid;
    let result = project.transport_snapshot();
    drop(project);
    state.emit_transport(&app);
    Ok(result)
}

#[tauri::command]
pub fn sequencer_live_note_on(
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    note: u8,
    velocity: u8,
    source_channel: Option<u8>,
) -> Result<(), String> {
    state.handle_live_note_on(&audio, note, velocity, source_channel)
}

#[tauri::command]
pub fn sequencer_live_note_off(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    note: u8,
    source_channel: Option<u8>,
) -> Result<(), String> {
    state.handle_live_note_off(&app, &audio, note, source_channel)
}

fn get_track_mut(project: &mut ProjectState, channel: u8) -> Result<&mut NativeTrack, String> {
    project
        .tracks
        .get_mut(channel as usize)
        .filter(|track| track.channel == channel)
        .ok_or_else(|| "MIDI channel must be between 0 and 15".to_string())
}

fn sample_pos_to_beats(sample_pos: u64, sample_rate: u32, bpm: f64) -> f64 {
    if sample_rate == 0 || !bpm.is_finite() || bpm <= 0.0 {
        return 0.0;
    }
    sample_pos as f64 * bpm / (sample_rate as f64 * 60.0)
}

fn quantize_recorded_beat(beat: f64, grid: &str) -> Result<f64, String> {
    if !beat.is_finite() {
        return Err("Recorded beat position must be finite".to_string());
    }
    if grid == "off" {
        return Ok(beat.max(0.0));
    }
    let divisions = quantize_denominator(grid)? as f64;
    Ok((beat * divisions).round().max(0.0) / divisions)
}

fn sync_playhead(project: &mut ProjectState, position: crate::audio_engine::TransportPosition) {
    project.playhead_sec = position.sample_pos as f64 / position.sample_rate as f64;
    project.is_playing = position.playing;
    project.is_recording = position.recording;
}

fn update_transport_snapshot(
    project: &mut ProjectState,
    position: crate::audio_engine::TransportPosition,
) -> TransportSnapshot {
    sync_playhead(project, position);
    project.loop_enabled = position.loop_enabled;
    project.metronome_enabled = position.metronome_enabled;
    project.transport_snapshot()
}

fn safe_project_name(name: &str) -> String {
    let name = name.trim().chars().take(64).collect::<String>();
    if name.is_empty() {
        "Untitled Session".to_string()
    } else {
        name
    }
}

fn safe_track_name(channel: u8, name: &str) -> String {
    let name = name.trim().chars().take(28).collect::<String>();
    if name.is_empty() {
        if channel == 9 {
            "Drums".to_string()
        } else {
            format!("Track {}", channel + 1)
        }
    } else {
        name
    }
}

fn validate_note_input(note: &NoteInput) -> Result<(), String> {
    if note.note > 127 || note.velocity > 127 {
        return Err("MIDI note and velocity must be in range 0-127".to_string());
    }
    if !note.start_time.is_finite() || !note.duration.is_finite() {
        return Err("Note timing values must be finite".to_string());
    }
    Ok(())
}

fn make_note(id: String, channel: u8, input: NoteInput) -> SequencerNote {
    SequencerNote {
        id,
        note: input.note.min(127),
        velocity: input.velocity.clamp(1, 127),
        start_time: input.start_time.max(0.0),
        duration: input.duration.max(0.03),
        channel,
    }
}

fn sort_notes(track: &mut NativeTrack) {
    track
        .notes
        .sort_by(|left, right| left.start_time.total_cmp(&right.start_time));
}

fn validate_finite(values: &[f64]) -> Result<(), String> {
    if values.iter().all(|value| value.is_finite()) {
        Ok(())
    } else {
        Err("Values must be finite".to_string())
    }
}

fn grid_denominator(grid: &str) -> Result<u32, String> {
    match grid {
        "1/4" => Ok(1),
        "1/8" => Ok(2),
        "1/16" => Ok(4),
        "1/32" => Ok(8),
        _ => Err("Unsupported quantize grid".to_string()),
    }
}

fn quantize_denominator(grid: &str) -> Result<u32, String> {
    if grid == "off" {
        Ok(1)
    } else {
        grid_denominator(grid)
    }
}

fn normalize_channels(project: &ProjectState, channels: Option<&[u8]>) -> Vec<u8> {
    let mut result = Vec::new();
    match channels {
        None => result.extend(project.tracks.iter().map(|track| track.channel)),
        Some(channels) => {
            for channel in channels {
                if (*channel as usize) < project.tracks.len() && !result.contains(channel) {
                    result.push(*channel);
                }
            }
        }
    }
    result
}

fn copy_section_state(
    project: &ProjectState,
    start_beats: f64,
    end_beats: f64,
    channels: Option<&[u8]>,
) -> SectionClipboard {
    let start = start_beats.min(end_beats).max(0.0);
    let end = start_beats.max(end_beats).max(start + 0.25);
    let target_channels = normalize_channels(project, channels);
    let mut items = Vec::new();
    for channel in &target_channels {
        if let Some(track) = project.tracks.get(*channel as usize) {
            for note in &track.notes {
                let note_start = note.start_time * project.reference_bpm / 60.0;
                if note_start >= start - 0.001 && note_start < end - 0.001 {
                    items.push(SectionClipboardItem {
                        channel: *channel,
                        note: note.note,
                        velocity: note.velocity,
                        offset_beats: (note_start - start).max(0.0),
                        duration_beats: (note.duration * project.reference_bpm / 60.0).max(0.05),
                    });
                }
            }
        }
    }
    SectionClipboard {
        span_beats: end - start,
        all_tracks: channels.is_none() || target_channels.len() > 1,
        source_channel: target_channels.first().copied().unwrap_or(0),
        items,
    }
}

fn paste_section_state(
    project: &mut ProjectState,
    clipboard: &SectionClipboard,
    target_start_beats: f64,
    target_channel: Option<u8>,
) -> Result<usize, String> {
    if clipboard.items.is_empty() {
        return Ok(0);
    }
    let base_beats = target_start_beats.max(0.0);
    let mut added: HashMap<u8, Vec<SequencerNote>> = HashMap::new();
    for item in &clipboard.items {
        if item.note > 127
            || item.velocity > 127
            || !item.offset_beats.is_finite()
            || !item.duration_beats.is_finite()
        {
            return Err("Section clipboard contains invalid note data".to_string());
        }
        let channel = if clipboard.all_tracks {
            item.channel
        } else {
            target_channel.unwrap_or(clipboard.source_channel)
        };
        if channel >= TRACK_COUNT as u8 {
            continue;
        }
        let id = project.next_id();
        added.entry(channel).or_default().push(SequencerNote {
            id,
            note: item.note,
            velocity: item.velocity.clamp(1, 127),
            start_time: (base_beats + item.offset_beats.max(0.0)) * 60.0 / project.reference_bpm,
            duration: (item.duration_beats.max(0.0) * 60.0 / project.reference_bpm).max(0.03),
            channel,
        });
    }
    let count = added.values().map(Vec::len).sum();
    if count == 0 {
        return Ok(0);
    }
    project.push_undo();
    for (channel, notes) in added {
        let track = get_track_mut(project, channel)?;
        track.notes.extend(notes);
        sort_notes(track);
    }
    let required_bars = ((base_beats + clipboard.span_beats.max(0.0)) / 4.0).ceil() as u32;
    project.min_arrangement_bars = project.min_arrangement_bars.max(required_bars.min(256));
    project.scheduled_note_ids.clear();
    Ok(count)
}

fn flush_recorded_notes(project: &mut ProjectState) -> Result<(), String> {
    let mut recorded = Vec::new();
    for (_, mut queue) in project.pending_live_notes.drain() {
        while let Some(pending) = queue.pop_front() {
            if pending.recorded {
                recorded.push(pending);
            }
        }
    }
    if recorded.is_empty() {
        project.recorded_in_pass = false;
        return Ok(());
    }
    if !project.recorded_in_pass {
        project.push_undo();
        project.recorded_in_pass = true;
    }
    let current_beats = project.playhead_sec * project.bpm / 60.0;
    let reference_bpm = project.reference_bpm;
    for pending in recorded {
        let start_beats = quantize_recorded_beat(pending.start_beats, &project.quantize)?;
        let end_beats = current_beats.max(start_beats + 0.06 * reference_bpm / 60.0);
        for channel in pending.channels {
            let id = project.next_id();
            if let Ok(track) = get_track_mut(project, channel) {
                track.notes.push(SequencerNote {
                    id,
                    note: pending.note,
                    velocity: pending.velocity,
                    start_time: start_beats * 60.0 / reference_bpm,
                    duration: (end_beats - start_beats) * 60.0 / reference_bpm,
                    channel,
                });
                sort_notes(track);
            }
        }
    }
    project.recorded_in_pass = false;
    Ok(())
}

#[derive(Default)]
struct RawMidiChannel {
    program: u8,
    volume: Option<u8>,
    notes: Vec<(u64, u64, u8, u8)>,
}

#[derive(Default)]
struct RawMidiTrack {
    name: Option<String>,
    channels: HashMap<u8, RawMidiChannel>,
}

fn midi_import_destination_channel(
    source_channel: u8,
    used_channels: &HashSet<u8>,
) -> Result<u8, String> {
    if source_channel == 9 {
        return Ok(9);
    }
    if !used_channels.contains(&source_channel) {
        return Ok(source_channel);
    }
    (0..TRACK_COUNT as u8)
        .find(|channel| *channel != 9 && !used_channels.contains(channel))
        .ok_or_else(|| "MIDI file has more than 16 independent note tracks".to_string())
}

fn merge_imported_midi_track(
    target: &mut NativeTrack,
    name: String,
    program: u8,
    volume: Option<f32>,
    instrument_id: String,
    notes: Vec<SequencerNote>,
) {
    target.name = name;
    target.program = program;
    if let Some(volume) = volume {
        target.volume = volume.clamp(0.0, 1.0);
    }
    target.instrument_id = instrument_id;
    target.notes.extend(notes);
    sort_notes(target);
}

fn volume_from_midi_cc(value: u8) -> f32 {
    value.min(127) as f32 / 127.0
}

fn initial_midi_volume(tick: u64, controller: u8, value: u8) -> Option<u8> {
    (tick == 0 && controller == 7).then_some(value)
}

fn volume_to_midi_cc(volume: f32) -> u8 {
    (volume.clamp(0.0, 1.0) * 127.0).floor() as u8
}

#[tauri::command]
pub fn midi_import(
    app: AppHandle,
    audio: State<'_, AudioEngine>,
    state: State<'_, SequencerEngine>,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<MidiImportResult, String> {
    if bytes.len() > 128 * 1024 * 1024 {
        return Err("MIDI files larger than 128 MiB are not supported".to_string());
    }
    let smf = Smf::parse(&bytes).map_err(|error| format!("Could not parse MIDI file: {error}"))?;
    let ticks_per_beat = match smf.header.timing {
        Timing::Metrical(ticks) if ticks.as_int() > 0 => ticks.as_int() as u64,
        Timing::Metrical(_) => {
            return Err("MIDI file has an invalid ticks-per-beat value".to_string())
        }
        Timing::Timecode(_, _) => {
            return Err("SMPTE-timed MIDI files are not supported".to_string())
        }
    };

    let mut tempos = vec![(0_u64, 500_000_u32)];
    for track in &smf.tracks {
        let mut tick = 0_u64;
        for event in track {
            tick = tick.saturating_add(event.delta.as_int() as u64);
            if let TrackEventKind::Meta(MetaMessage::Tempo(tempo)) = event.kind {
                if tempo.as_int() > 0 {
                    tempos.push((tick, tempo.as_int()));
                }
            }
        }
    }
    tempos.sort_by_key(|(tick, _)| *tick);
    let mut normalized_tempos = Vec::<(u64, u32)>::new();
    for tempo in tempos {
        if normalized_tempos
            .last()
            .is_some_and(|last| last.0 == tempo.0)
        {
            *normalized_tempos.last_mut().expect("tempo exists") = tempo;
        } else {
            normalized_tempos.push(tempo);
        }
    }
    let initial_bpm = 60_000_000.0 / normalized_tempos[0].1 as f64;
    let bpm = if (40.0..=240.0).contains(&initial_bpm) {
        initial_bpm
    } else {
        120.0
    };

    let mut parsed_tracks = Vec::new();
    for midi_track in &smf.tracks {
        let mut parsed = RawMidiTrack::default();
        let mut pending = HashMap::<(u8, u8), VecDeque<(u64, u8)>>::new();
        let mut tick = 0_u64;
        for event in midi_track {
            tick = tick.saturating_add(event.delta.as_int() as u64);
            match event.kind {
                TrackEventKind::Meta(MetaMessage::TrackName(name)) => {
                    parsed.name = Some(String::from_utf8_lossy(name).trim().to_string());
                }
                TrackEventKind::Midi { channel, message } => {
                    let channel = channel.as_int();
                    match message {
                        MidiMessage::ProgramChange { program } => {
                            parsed.channels.entry(channel).or_default().program = program.as_int();
                        }
                        MidiMessage::Controller { controller, value } => {
                            if let Some(volume) =
                                initial_midi_volume(tick, controller.as_int(), value.as_int())
                            {
                                parsed
                                    .channels
                                    .entry(channel)
                                    .or_default()
                                    .volume
                                    .get_or_insert(volume);
                            }
                        }
                        MidiMessage::NoteOn { key, vel } if vel.as_int() > 0 => {
                            pending
                                .entry((channel, key.as_int()))
                                .or_default()
                                .push_back((tick, vel.as_int()));
                        }
                        MidiMessage::NoteOff { key, .. } | MidiMessage::NoteOn { key, vel: _ } => {
                            if let Some(start_queue) = pending.get_mut(&(channel, key.as_int())) {
                                if let Some((start, velocity)) = start_queue.pop_front() {
                                    parsed.channels.entry(channel).or_default().notes.push((
                                        start,
                                        tick.max(start + 1),
                                        key.as_int(),
                                        velocity,
                                    ));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        parsed_tracks.push(parsed);
    }

    let position = audio.transport_position()?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    sync_playhead(&mut project, position);
    flush_recorded_notes(&mut project)?;
    project.is_playing = false;
    project.is_recording = false;
    project.playhead_sec = 0.0;
    project.scheduled_note_ids.clear();
    project.pending_live_notes.clear();
    project.bpm = bpm.round().clamp(40.0, 240.0);
    project.reference_bpm = project.bpm;
    project.project_name = safe_project_name(
        file_name
            .rsplit_once('.')
            .map(|(stem, _)| stem)
            .unwrap_or(&file_name),
    );
    project.min_arrangement_bars = 8;
    project.push_undo();
    project.tracks = ProjectState::default().tracks;

    let mut used_channels = HashSet::new();
    let mut note_count = 0;
    for midi_track in parsed_tracks {
        for (source_channel, raw_channel) in midi_track.channels {
            if raw_channel.notes.is_empty() {
                continue;
            }
            let destination_channel =
                midi_import_destination_channel(source_channel, &used_channels)?;
            used_channels.insert(destination_channel);
            let name = midi_track
                .name
                .as_deref()
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if destination_channel == 9 {
                        "Drums".to_string()
                    } else {
                        format!("Track {}", destination_channel + 1)
                    }
                });
            let instrument_id = if destination_channel == 9 {
                "standard_drum_kit".to_string()
            } else {
                format!("gm_program_{}", raw_channel.program)
            };
            let mut imported_notes = Vec::with_capacity(raw_channel.notes.len());
            for (start_tick, end_tick, note, velocity) in raw_channel.notes {
                let start_sec = ticks_to_seconds(start_tick, ticks_per_beat, &normalized_tempos);
                let end_sec = ticks_to_seconds(end_tick, ticks_per_beat, &normalized_tempos);
                imported_notes.push(SequencerNote {
                    id: project.next_id(),
                    note,
                    velocity: velocity.clamp(1, 127),
                    start_time: start_sec,
                    duration: (end_sec - start_sec).max(0.04),
                    channel: destination_channel,
                });
                note_count += 1;
            }
            let track = get_track_mut(&mut project, destination_channel)?;
            merge_imported_midi_track(
                track,
                safe_track_name(destination_channel, &name),
                raw_channel.program,
                raw_channel.volume.map(volume_from_midi_cc),
                instrument_id,
                imported_notes,
            );
        }
    }
    if let Some(channel) = used_channels.iter().copied().min() {
        for track in &mut project.tracks {
            track.armed = track.channel == channel;
        }
    }
    let track_count = used_channels.len();
    let snapshot = project.project_snapshot();
    let tracks = project.tracks.clone();
    drop(project);
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::Stop {
            position_beats: 0.0,
        }),
        None,
    )?;
    audio.enqueue(
        AudioCommand::Transport(TransportCommand::SetTempo {
            bpm: snapshot.bpm,
            position_beats: 0.0,
        }),
        None,
    )?;
    for track in tracks {
        audio.enqueue(
            AudioCommand::ProgramChange {
                channel: track.channel,
                program: track.program,
            },
            None,
        )?;
        audio.enqueue(
            AudioCommand::ChannelMix {
                channel: track.channel,
                volume: track.volume,
                muted: track.muted,
                solo: track.solo,
            },
            None,
        )?;
    }
    state.emit_project(&app);
    state.emit_transport(&app);
    Ok(MidiImportResult {
        project: snapshot,
        track_count,
        note_count,
        name: file_name,
    })
}

#[tauri::command]
pub fn midi_export(
    state: State<'_, SequencerEngine>,
    title: Option<String>,
) -> Result<MidiExportResult, String> {
    let project = state
        .project
        .lock()
        .map_err(|_| "Project state is unavailable".to_string())?;
    let title = title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(&project.project_name)
        .chars()
        .take(64)
        .collect::<String>();
    let file_name = format!("{}.mid", safe_file_stem(&title));
    let ticks_per_beat = 480_u16;
    let header = Header {
        format: Format::Parallel,
        timing: Timing::Metrical(u15::new(ticks_per_beat)),
    };
    let mut tracks = Vec::new();
    let tempo = (60_000_000.0 / project.bpm)
        .round()
        .clamp(1.0, 0x00ff_ffff as f64) as u32;
    for track in project
        .tracks
        .iter()
        .filter(|track| !track.notes.is_empty())
    {
        let mut events: Vec<(u64, u8, TrackEventKind<'_>)> = Vec::new();
        events.push((
            0,
            0,
            TrackEventKind::Meta(MetaMessage::TrackName(track.name.as_bytes())),
        ));
        if tracks.is_empty() {
            events.push((
                0,
                1,
                TrackEventKind::Meta(MetaMessage::Tempo(u24::new(tempo))),
            ));
        }
        let channel = u4::new(track.channel as u8);
        events.push((
            0,
            2,
            TrackEventKind::Midi {
                channel,
                message: MidiMessage::ProgramChange {
                    program: u7::new(track.program),
                },
            },
        ));
        events.push((
            0,
            3,
            TrackEventKind::Midi {
                channel,
                message: MidiMessage::Controller {
                    controller: u7::new(7),
                    value: u7::new(volume_to_midi_cc(track.volume)),
                },
            },
        ));
        let mut last_tick = 0_u64;
        for note in &track.notes {
            let start_tick = (note.start_time * project.reference_bpm / 60.0
                * ticks_per_beat as f64)
                .round()
                .max(0.0) as u64;
            let duration_tick = (note.duration * project.reference_bpm / 60.0
                * ticks_per_beat as f64)
                .round()
                .max(1.0) as u64;
            let end_tick = start_tick.saturating_add(duration_tick);
            last_tick = last_tick.max(end_tick);
            events.push((
                start_tick,
                4,
                TrackEventKind::Midi {
                    channel,
                    message: MidiMessage::NoteOn {
                        key: u7::new(note.note),
                        vel: u7::new(note.velocity),
                    },
                },
            ));
            events.push((
                end_tick,
                3,
                TrackEventKind::Midi {
                    channel,
                    message: MidiMessage::NoteOff {
                        key: u7::new(note.note),
                        vel: u7::new(0),
                    },
                },
            ));
        }
        events.push((last_tick, 5, TrackEventKind::Meta(MetaMessage::EndOfTrack)));
        events.sort_by_key(|(tick, order, _)| (*tick, *order));
        let mut previous_tick = 0_u64;
        let mut smf_track = Vec::with_capacity(events.len());
        for (tick, _, kind) in events {
            let delta = tick.saturating_sub(previous_tick);
            if delta > 0x0fff_ffff {
                return Err("MIDI export exceeds the Standard MIDI event time limit".to_string());
            }
            smf_track.push(TrackEvent {
                delta: u28::new(delta as u32),
                kind,
            });
            previous_tick = tick;
        }
        tracks.push(smf_track);
    }
    if tracks.is_empty() {
        tracks.push(vec![TrackEvent {
            delta: u28::new(0),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        }]);
    }
    let smf = Smf { header, tracks };
    let mut bytes = Vec::new();
    smf.write_std(&mut bytes)
        .map_err(|error| format!("Could not encode MIDI file: {error}"))?;
    Ok(MidiExportResult { file_name, bytes })
}

fn ticks_to_seconds(tick: u64, ticks_per_beat: u64, tempos: &[(u64, u32)]) -> f64 {
    let mut elapsed = 0.0;
    let mut previous_tick = 0_u64;
    let mut current_tempo = 500_000_u32;
    for (tempo_tick, tempo) in tempos {
        if *tempo_tick > tick {
            break;
        }
        elapsed += (tempo_tick.saturating_sub(previous_tick) as f64 * current_tempo as f64)
            / (ticks_per_beat as f64 * 1_000_000.0);
        previous_tick = *tempo_tick;
        current_tempo = *tempo;
    }
    elapsed
        + (tick.saturating_sub(previous_tick) as f64 * current_tempo as f64)
            / (ticks_per_beat as f64 * 1_000_000.0)
}

fn safe_file_stem(title: &str) -> String {
    let cleaned = title
        .chars()
        .map(|character| {
            if matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            ) || character.is_control()
            {
                '-'
            } else {
                character
            }
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .to_string();
    if cleaned.is_empty() {
        "cadence-session".to_string()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_snapshot_reports_only_audible_notes_while_playing() {
        let mut project = ProjectState::default();
        project.is_playing = true;
        project.playhead_sec = 0.25;
        project.tracks[0].notes.push(SequencerNote {
            id: "active".to_string(),
            note: 60,
            velocity: 100,
            start_time: 0.0,
            duration: 0.5,
            channel: 0,
        });
        project.tracks[1].notes.push(SequencerNote {
            id: "muted".to_string(),
            note: 64,
            velocity: 100,
            start_time: 0.0,
            duration: 0.5,
            channel: 1,
        });
        project.tracks[1].muted = true;

        assert_eq!(project.transport_snapshot().active_notes, vec![60]);

        project.tracks[0].solo = false;
        project.tracks[1].solo = true;
        assert!(project.transport_snapshot().active_notes.is_empty());

        project.tracks[0].solo = true;
        assert_eq!(project.transport_snapshot().active_notes, vec![60]);

        project.is_playing = false;
        assert!(project.transport_snapshot().active_notes.is_empty());
    }

    #[test]
    fn transport_updates_active_notes_without_overwriting_project_tempo() {
        let mut project = ProjectState::default();
        project.bpm = 96.0;
        project.reference_bpm = 96.0;
        project.tracks[0].notes.extend([
            SequencerNote {
                id: "first".to_string(),
                note: 60,
                velocity: 100,
                start_time: 0.0,
                duration: 0.1,
                channel: 0,
            },
            SequencerNote {
                id: "second".to_string(),
                note: 64,
                velocity: 100,
                start_time: 0.1,
                duration: 0.1,
                channel: 0,
            },
        ]);
        let position_at =
            |seconds: f64, playing: bool, audio_bpm: f64| crate::audio_engine::TransportPosition {
                sample_pos: (seconds * 48_000.0) as u64,
                sample_rate: 48_000,
                bpm: audio_bpm,
                playing,
                recording: false,
                loop_enabled: true,
                metronome_enabled: false,
            };

        let first = update_transport_snapshot(&mut project, position_at(0.05, true, 120.0));
        assert_eq!(first.bpm, 96.0);
        assert!(first.loop_enabled);
        assert!(!first.metronome_enabled);
        assert_eq!(first.active_notes, vec![60]);
        assert_eq!(
            update_transport_snapshot(&mut project, position_at(0.15, true, 120.0)).active_notes,
            vec![64]
        );
        assert!(
            update_transport_snapshot(&mut project, position_at(0.15, false, 120.0))
                .active_notes
                .is_empty()
        );
    }

    #[test]
    fn midi_tempo_changes_are_applied_at_their_tick() {
        let tempos = [(0, 500_000), (480, 1_000_000)];
        assert!((ticks_to_seconds(960, 480, &tempos) - 1.5).abs() < f64::EPSILON);
    }

    #[test]
    fn midi_import_merges_repeated_drum_channel_tracks() {
        let mut used_channels = HashSet::new();
        let mut project = ProjectState::default();
        for (start_time, note) in [(1.0, 42), (0.0, 36)] {
            let channel = midi_import_destination_channel(9, &used_channels).unwrap();
            assert_eq!(channel, 9);
            used_channels.insert(channel);
            merge_imported_midi_track(
                &mut project.tracks[channel as usize],
                "Drums".to_string(),
                0,
                None,
                "standard_drum_kit".to_string(),
                vec![SequencerNote {
                    id: format!("drum-{note}"),
                    note,
                    velocity: 100,
                    start_time,
                    duration: 0.1,
                    channel,
                }],
            );
        }

        assert_eq!(used_channels.len(), 1);
        assert_eq!(
            project.tracks[9]
                .notes
                .iter()
                .map(|note| note.note)
                .collect::<Vec<_>>(),
            vec![36, 42]
        );
    }

    #[test]
    fn track_volume_round_trips_through_midi_cc7() {
        let mut project = ProjectState::default();
        assert_eq!(initial_midi_volume(1, 7, 64), None);
        assert_eq!(initial_midi_volume(0, 10, 64), None);
        for volume in [0.0, 0.37, 0.82, 1.0] {
            let controller_value = volume_to_midi_cc(volume);
            assert_eq!(
                initial_midi_volume(0, 7, controller_value),
                Some(controller_value)
            );
            let target = &mut project.tracks[0];
            target.volume = 0.82;
            merge_imported_midi_track(
                target,
                "Volume".to_string(),
                0,
                Some(volume_from_midi_cc(volume_to_midi_cc(volume))),
                "gm_program_0".to_string(),
                Vec::new(),
            );
            assert!((target.volume - volume).abs() < 1.0 / 127.0);
        }
    }

    #[test]
    fn live_recording_quantizes_authoritative_beats() {
        assert_eq!(quantize_recorded_beat(1.12, "1/16").unwrap(), 1.0);
        assert_eq!(quantize_recorded_beat(1.14, "1/16").unwrap(), 1.25);
        assert_eq!(quantize_recorded_beat(1.14, "off").unwrap(), 1.14);
        assert!(quantize_recorded_beat(f64::NAN, "1/16").is_err());
    }
}
