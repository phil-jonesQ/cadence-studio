use std::{
    fs::File,
    io::BufReader,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, Sample, SampleFormat, SizedSample, Stream, StreamConfig,
};
use rtrb::{Consumer, Producer, RingBuffer};
use rustysynth::{SoundFont, Synthesizer, SynthesizerSettings};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

const COMMAND_CAPACITY: usize = 4096;
const RETIRED_SYNTH_CAPACITY: usize = 8;
const SCOPE_CAPACITY: usize = 8;
const MAX_PENDING_COMMANDS: usize = 4096;
const MAX_RENDER_FRAMES: usize = 512;
const SCOPE_PEAK_COUNT: usize = 128;
const SCOPE_WINDOW_FRAMES: usize = 1024;
const FALLBACK_VOICE_COUNT: usize = 24;
const MAX_ACTIVE_SEQ_NOTES: usize = 4096;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub status: String,
    pub sample_rate_hz: u32,
    pub output_device_name: String,
    pub sound_font_loaded: bool,
    pub sound_font_name: String,
    pub audio_time_sec: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundFontResponse {
    pub sound_font_name: String,
}

#[derive(Clone)]
pub(crate) struct CompiledSong {
    pub notes: Vec<CompiledNote>,
    pub programs: [u8; 16],
    pub channels: [CompiledChannel; 16],
    pub length_beats: f64,
}

#[derive(Clone, Copy)]
pub(crate) struct CompiledNote {
    pub start_beat: f64,
    pub end_beat: f64,
    pub channel: u8,
    pub note: u8,
    pub velocity: u8,
}

#[derive(Clone, Copy)]
pub(crate) struct CompiledChannel {
    pub volume: f32,
    pub muted: bool,
    pub solo: bool,
}

impl CompiledChannel {
    pub const DEFAULT: Self = Self {
        volume: 0.82,
        muted: false,
        solo: false,
    };
}

#[derive(Clone, Copy)]
pub(crate) enum TransportCommand {
    Start {
        position_beats: f64,
        bpm: f64,
        recording: bool,
        loop_enabled: bool,
        metronome_enabled: bool,
    },
    Pause,
    Stop {
        position_beats: f64,
    },
    Seek {
        position_beats: f64,
    },
    SetTempo {
        bpm: f64,
        position_beats: f64,
    },
    SetRecording(bool),
    SetLoop(bool),
    SetMetronome(bool),
}

#[derive(Clone, Copy)]
pub(crate) struct TransportPosition {
    pub sample_pos: u64,
    pub sample_rate: u32,
    pub bpm: f64,
    pub playing: bool,
    pub recording: bool,
    pub loop_enabled: bool,
    pub metronome_enabled: bool,
}

struct TransportClock {
    sample_pos: AtomicU64,
    bpm_bits: AtomicU64,
    playing: AtomicBool,
    recording: AtomicBool,
    loop_enabled: AtomicBool,
    metronome_enabled: AtomicBool,
}

impl TransportClock {
    fn new() -> Self {
        Self {
            sample_pos: AtomicU64::new(0),
            bpm_bits: AtomicU64::new(120.0_f64.to_bits()),
            playing: AtomicBool::new(false),
            recording: AtomicBool::new(false),
            loop_enabled: AtomicBool::new(false),
            metronome_enabled: AtomicBool::new(true),
        }
    }

    fn snapshot(&self, sample_rate: u32) -> TransportPosition {
        TransportPosition {
            sample_pos: self.sample_pos.load(Ordering::Acquire),
            sample_rate,
            bpm: f64::from_bits(self.bpm_bits.load(Ordering::Acquire)),
            playing: self.playing.load(Ordering::Acquire),
            recording: self.recording.load(Ordering::Acquire),
            loop_enabled: self.loop_enabled.load(Ordering::Acquire),
            metronome_enabled: self.metronome_enabled.load(Ordering::Acquire),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScopeEvent {
    peaks: Vec<f32>,
    active_voice_count: usize,
}

pub struct AudioEngine {
    runtime: Mutex<Option<AudioRuntime>>,
}

impl Default for AudioEngine {
    fn default() -> Self {
        Self {
            runtime: Mutex::new(None),
        }
    }
}

impl AudioEngine {
    fn initialize(&self, app: AppHandle) -> Result<EngineStatus, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        if runtime.is_none() {
            *runtime = Some(AudioRuntime::new(app)?);
        }
        runtime
            .as_ref()
            .ok_or_else(|| "Audio engine failed to initialize".to_string())?
            .status()
    }

    fn sample_rate(&self) -> Result<u32, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        runtime
            .as_ref()
            .map(|runtime| runtime.sample_rate)
            .ok_or_else(|| "Audio engine is not initialized".to_string())
    }

    pub(crate) fn enqueue(&self, command: AudioCommand, when: Option<f64>) -> Result<(), String> {
        if when.is_some_and(|time| !time.is_finite() || time < 0.0) {
            return Err("Audio event time must be a finite non-negative value".to_string());
        }
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        let runtime = runtime
            .as_mut()
            .ok_or_else(|| "Audio engine is not initialized".to_string())?;
        runtime.enqueue(command, when)
    }

    pub(crate) fn transport_position(&self) -> Result<TransportPosition, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        let runtime = runtime
            .as_ref()
            .ok_or_else(|| "Audio engine is not initialized".to_string())?;
        Ok(runtime.transport.snapshot(runtime.sample_rate))
    }

    async fn load_sound_font(
        &self,
        app: AppHandle,
        path: String,
    ) -> Result<SoundFontResponse, String> {
        if !Path::new(&path)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("sf2"))
        {
            return Err("Please select a .sf2 SoundFont file".to_string());
        }

        let sample_rate = self.sample_rate()?;
        let path_for_worker = path.clone();
        let (synth, sound_font_name) = tauri::async_runtime::spawn_blocking(move || {
            build_synthesizer(PathBuf::from(path_for_worker), sample_rate)
        })
        .await
        .map_err(|error| format!("SoundFont loader task failed: {error}"))??;

        self.enqueue(AudioCommand::SwapSynth(synth), None)?;
        let status = self.update_sound_font_status(sound_font_name.clone(), true)?;
        app.emit("studio://engine-status", status)
            .map_err(|error| format!("Could not publish SoundFont status: {error}"))?;

        Ok(SoundFontResponse { sound_font_name })
    }

    fn update_sound_font_status(
        &self,
        sound_font_name: String,
        loaded: bool,
    ) -> Result<EngineStatus, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        let runtime = runtime
            .as_ref()
            .ok_or_else(|| "Audio engine is not initialized".to_string())?;
        let mut status = runtime
            .status
            .lock()
            .map_err(|_| "Audio engine status is unavailable".to_string())?;
        status.sound_font_loaded = loaded;
        status.sound_font_name = sound_font_name;
        status.status = "ready".to_string();
        status.message = None;
        Ok(status.clone())
    }

    fn publish_error(&self, app: &AppHandle, message: String) {
        let status = self.status_with_error(message);
        if let Ok(status) = status {
            let _ = app.emit("studio://engine-status", status);
        }
    }

    fn status_with_error(&self, message: String) -> Result<EngineStatus, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "Audio engine state is unavailable".to_string())?;
        let runtime = runtime
            .as_ref()
            .ok_or_else(|| "Audio engine is not initialized".to_string())?;
        let mut status = runtime
            .status
            .lock()
            .map_err(|_| "Audio engine status is unavailable".to_string())?;
        status.status = "error".to_string();
        status.message = Some(message);
        Ok(status.clone())
    }
}

struct AudioRuntime {
    commands: Producer<QueuedCommand>,
    next_sequence: AtomicU64,
    sample_rate: u32,
    transport: Arc<TransportClock>,
    audio_frames: Arc<AtomicU64>,
    status: Arc<Mutex<EngineStatus>>,
    stop: Arc<AtomicBool>,
    control_shutdown: mpsc::Sender<()>,
    control_thread: Option<JoinHandle<()>>,
}

impl AudioRuntime {
    fn new(app: AppHandle) -> Result<Self, String> {
        let (initialize_tx, initialize_rx) = mpsc::sync_channel(1);
        let (shutdown_tx, shutdown_rx) = mpsc::channel();
        let control_thread = thread::Builder::new()
            .name("cadence-audio-control".to_string())
            .stack_size(4 * 1024 * 1024)
            .spawn(move || audio_control_thread(app, initialize_tx, shutdown_rx))
            .map_err(|error| format!("Could not start audio control task: {error}"))?;
        let initialized = initialize_rx
            .recv_timeout(Duration::from_secs(20))
            .map_err(|error| format!("Audio output initialization timed out: {error}"))??;
        Ok(Self {
            commands: initialized.commands,
            next_sequence: AtomicU64::new(0),
            sample_rate: initialized.sample_rate,
            transport: initialized.transport,
            audio_frames: initialized.audio_frames,
            status: initialized.status,
            stop: initialized.stop,
            control_shutdown: shutdown_tx,
            control_thread: Some(control_thread),
        })
    }

    fn enqueue(&mut self, command: AudioCommand, when: Option<f64>) -> Result<(), String> {
        let sequence = self.next_sequence.fetch_add(1, Ordering::Relaxed);
        self.commands
            .push(QueuedCommand {
                command,
                when,
                sequence,
            })
            .map_err(|_| "Audio command queue is full".to_string())
    }

    fn status(&self) -> Result<EngineStatus, String> {
        let mut status = self
            .status
            .lock()
            .map_err(|_| "Audio engine status is unavailable".to_string())?
            .clone();
        status.audio_time_sec =
            self.audio_frames.load(Ordering::Acquire) as f64 / self.sample_rate as f64;
        Ok(status)
    }
}

impl Drop for AudioRuntime {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.control_shutdown.send(());
        if let Some(thread) = self.control_thread.take() {
            let _ = thread.join();
        }
    }
}

struct RuntimeInitialization {
    commands: Producer<QueuedCommand>,
    sample_rate: u32,
    transport: Arc<TransportClock>,
    audio_frames: Arc<AtomicU64>,
    status: Arc<Mutex<EngineStatus>>,
    stop: Arc<AtomicBool>,
}

struct RuntimeParts {
    stream: Stream,
    commands: Producer<QueuedCommand>,
    sample_rate: u32,
    transport: Arc<TransportClock>,
    audio_frames: Arc<AtomicU64>,
    status: Arc<Mutex<EngineStatus>>,
    stop: Arc<AtomicBool>,
}

fn audio_control_thread(
    app: AppHandle,
    initialize_tx: SyncSender<Result<RuntimeInitialization, String>>,
    shutdown_rx: Receiver<()>,
) {
    let parts = match create_runtime_parts(app) {
        Ok(parts) => parts,
        Err(error) => {
            let _ = initialize_tx.send(Err(error));
            return;
        }
    };
    let RuntimeParts {
        stream,
        commands,
        sample_rate,
        transport,
        audio_frames,
        status,
        stop,
    } = parts;
    let init = RuntimeInitialization {
        commands,
        sample_rate,
        transport,
        audio_frames,
        status,
        stop: Arc::clone(&stop),
    };
    if initialize_tx.send(Ok(init)).is_err() {
        stop.store(true, Ordering::Release);
        drop(stream);
        return;
    }
    let _ = shutdown_rx.recv();
    stop.store(true, Ordering::Release);
    drop(stream);
}

fn create_runtime_parts(app: AppHandle) -> Result<RuntimeParts, String> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "No default Windows audio output device is available".to_string())?;
    let output_device_name = device
        .name()
        .map_err(|error| format!("Could not read audio device name: {error}"))?;
    let supported_config = device
        .default_output_config()
        .map_err(|error| format!("Could not negotiate audio output: {error}"))?;
    let sample_rate = supported_config.sample_rate().0;
    let sample_format = supported_config.sample_format();
    let config: StreamConfig = supported_config.into();
    let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
    let (retired_synth_tx, retired_synth_rx) = RingBuffer::new(RETIRED_SYNTH_CAPACITY);
    let (scope_tx, scope_rx) = RingBuffer::new(SCOPE_CAPACITY);
    let (retired_song_tx, retired_song_rx) = RingBuffer::new(16);
    let audio_frames = Arc::new(AtomicU64::new(0));
    let transport = Arc::new(TransportClock::new());
    let active_voice_count = Arc::new(AtomicUsize::new(0));
    let callback_error = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let status = Arc::new(Mutex::new(EngineStatus {
        status: "ready".to_string(),
        sample_rate_hz: sample_rate,
        output_device_name: output_device_name.clone(),
        sound_font_loaded: false,
        sound_font_name: "Fallback Synth".to_string(),
        audio_time_sec: 0.0,
        message: None,
    }));

    let render_state = RenderState::new(
        sample_rate,
        command_rx,
        retired_synth_tx,
        retired_song_tx,
        scope_tx,
        Arc::clone(&audio_frames),
        Arc::clone(&transport),
        Arc::clone(&active_voice_count),
    );
    let stream = build_output_stream(
        &device,
        &config,
        sample_format,
        render_state,
        Arc::clone(&callback_error),
    )?;
    stream
        .play()
        .map_err(|error| format!("Could not start audio output stream: {error}"))?;

    let emitter_app = app.clone();
    let emitter_status = Arc::clone(&status);
    let emitter_frames = Arc::clone(&audio_frames);
    let emitter_active_voice_count = Arc::clone(&active_voice_count);
    let emitter_error = Arc::clone(&callback_error);
    let emitter_stop = Arc::clone(&stop);
    thread::Builder::new()
        .name("cadence-audio-telemetry".to_string())
        .spawn(move || {
            telemetry_loop(
                emitter_app,
                scope_rx,
                retired_synth_rx,
                retired_song_rx,
                emitter_status,
                emitter_frames,
                emitter_active_voice_count,
                emitter_error,
                emitter_stop,
                sample_rate,
            )
        })
        .map_err(|error| format!("Could not start audio telemetry task: {error}"))?;

    let runtime = RuntimeParts {
        stream,
        commands: command_tx,
        sample_rate,
        transport,
        audio_frames,
        status,
        stop,
    };
    let initial_status = runtime
        .status
        .lock()
        .map_err(|_| "Audio engine status is unavailable".to_string())?
        .clone();
    app.emit("studio://engine-status", initial_status)
        .map_err(|error| format!("Could not publish audio engine status: {error}"))?;
    Ok(runtime)
}

fn build_output_stream(
    device: &cpal::Device,
    config: &StreamConfig,
    format: SampleFormat,
    render_state: RenderState,
    callback_error: Arc<AtomicBool>,
) -> Result<Stream, String> {
    match format {
        SampleFormat::F32 => {
            build_typed_stream::<f32>(device, config, render_state, callback_error)
        }
        SampleFormat::F64 => {
            build_typed_stream::<f64>(device, config, render_state, callback_error)
        }
        SampleFormat::I16 => {
            build_typed_stream::<i16>(device, config, render_state, callback_error)
        }
        SampleFormat::I32 => {
            build_typed_stream::<i32>(device, config, render_state, callback_error)
        }
        SampleFormat::I64 => {
            build_typed_stream::<i64>(device, config, render_state, callback_error)
        }
        SampleFormat::I8 => build_typed_stream::<i8>(device, config, render_state, callback_error),
        SampleFormat::U16 => {
            build_typed_stream::<u16>(device, config, render_state, callback_error)
        }
        SampleFormat::U32 => {
            build_typed_stream::<u32>(device, config, render_state, callback_error)
        }
        SampleFormat::U64 => {
            build_typed_stream::<u64>(device, config, render_state, callback_error)
        }
        SampleFormat::U8 => build_typed_stream::<u8>(device, config, render_state, callback_error),
        _ => Err(format!("Unsupported audio sample format: {format:?}")),
    }
}

fn build_typed_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut render_state: RenderState,
    callback_error: Arc<AtomicBool>,
) -> Result<Stream, String>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let channels = config.channels as usize;
    device
        .build_output_stream(
            config,
            move |output: &mut [T], _| render_state.render(output, channels),
            move |_| callback_error.store(true, Ordering::Release),
            None,
        )
        .map_err(|error| format!("Could not create audio output stream: {error}"))
}

fn build_synthesizer(
    path: PathBuf,
    sample_rate: u32,
) -> Result<(Box<Synthesizer>, String), String> {
    let file = File::open(&path).map_err(|error| format!("Could not open SoundFont: {error}"))?;
    let mut reader = BufReader::new(file);
    let sound_font = Arc::new(
        SoundFont::new(&mut reader).map_err(|error| format!("Invalid SoundFont: {error}"))?,
    );
    let mut settings = SynthesizerSettings::new(sample_rate as i32);
    settings.block_size = 256;
    settings.maximum_polyphony = 128;
    settings.enable_reverb_and_chorus = true;
    let synthesizer = Synthesizer::new(&sound_font, &settings)
        .map_err(|error| format!("Could not initialize SoundFont synthesizer: {error}"))?;
    let sound_font_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("SoundFont")
        .to_string();
    Ok((Box::new(synthesizer), sound_font_name))
}

fn telemetry_loop(
    app: AppHandle,
    mut scope_rx: Consumer<ScopeFrame>,
    mut retired_synth_rx: Consumer<Box<Synthesizer>>,
    mut retired_song_rx: Consumer<Arc<CompiledSong>>,
    status: Arc<Mutex<EngineStatus>>,
    audio_frames: Arc<AtomicU64>,
    active_voice_count: Arc<AtomicUsize>,
    callback_error: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    sample_rate: u32,
) {
    let mut latest_peaks = [0.0; SCOPE_PEAK_COUNT];
    while !stop.load(Ordering::Acquire) {
        let mut latest_frame = None;
        while let Ok(frame) = scope_rx.pop() {
            latest_frame = Some(frame);
        }
        if let Some(frame) = latest_frame {
            latest_peaks = frame.peaks;
        }

        while let Ok(retired_synth) = retired_synth_rx.pop() {
            drop(retired_synth);
        }
        while let Ok(retired_song) = retired_song_rx.pop() {
            drop(retired_song);
        }

        let _ = app.emit(
            "studio://scope",
            ScopeEvent {
                peaks: latest_peaks.to_vec(),
                active_voice_count: active_voice_count.load(Ordering::Relaxed),
            },
        );

        if callback_error.swap(false, Ordering::AcqRel) {
            if let Ok(mut status) = status.lock() {
                status.status = "error".to_string();
                status.message = Some("The audio output stream reported an error".to_string());
                status.audio_time_sec =
                    audio_frames.load(Ordering::Acquire) as f64 / sample_rate as f64;
                let _ = app.emit("studio://engine-status", status.clone());
            }
        }

        thread::sleep(Duration::from_millis(33));
    }
}

pub(crate) enum AudioCommand {
    NoteOn {
        channel: u8,
        note: u8,
        velocity: u8,
    },
    NoteOff {
        channel: u8,
        note: u8,
    },
    ProgramChange {
        channel: u8,
        program: u8,
    },
    ChannelMix {
        channel: u8,
        volume: f32,
        muted: bool,
        solo: bool,
    },
    MasterVolume(f32),
    Panic(Option<u8>),
    SwapSynth(Box<Synthesizer>),
    InstallSong(Arc<CompiledSong>),
    Transport(TransportCommand),
}

struct QueuedCommand {
    command: AudioCommand,
    when: Option<f64>,
    sequence: u64,
}

struct ScheduledCommand {
    command: AudioCommand,
    frame: u64,
    sequence: u64,
}

impl ScheduledCommand {
    fn precedes(&self, other: &Self) -> bool {
        self.frame < other.frame || (self.frame == other.frame && self.sequence < other.sequence)
    }
}

#[derive(Clone, Copy)]
struct ChannelState {
    volume: f32,
    muted: bool,
    solo: bool,
}

impl ChannelState {
    const DEFAULT: Self = Self {
        volume: 0.82,
        muted: false,
        solo: false,
    };
}

#[derive(Clone, Copy)]
struct ScopeFrame {
    peaks: [f32; SCOPE_PEAK_COUNT],
}

struct RenderState {
    sample_rate: u32,
    frame_clock: u64,
    command_rx: Consumer<QueuedCommand>,
    retired_synth_tx: Producer<Box<Synthesizer>>,
    retired_song_tx: Producer<Arc<CompiledSong>>,
    scope_tx: Producer<ScopeFrame>,
    audio_frames: Arc<AtomicU64>,
    transport: Arc<TransportClock>,
    active_voice_count: Arc<AtomicUsize>,
    synth: Option<Box<Synthesizer>>,
    pending_retired_synth: Option<Box<Synthesizer>>,
    pending_retired_song: Option<Arc<CompiledSong>>,
    compiled_song: Option<Arc<CompiledSong>>,
    note_event_cursor: usize,
    song_sample_pos: u64,
    bpm: f64,
    is_playing: bool,
    is_recording: bool,
    loop_enabled: bool,
    metronome_enabled: bool,
    active_seq_notes: [Option<ActiveSequencerNote>; MAX_ACTIVE_SEQ_NOTES],
    next_metronome_beat: u64,
    metronome_phase: f32,
    metronome_level: f32,
    metronome_amplitude: f32,
    metronome_frequency: f32,
    pending_commands: Vec<Option<ScheduledCommand>>,
    pending_len: usize,
    programs: [u8; 16],
    channel_states: [ChannelState; 16],
    any_solo: bool,
    master_volume: f32,
    note_counts: [[u8; 128]; 16],
    fallback_voices: [FallbackVoice; FALLBACK_VOICE_COUNT],
    fallback_age: u64,
    left: [f32; MAX_RENDER_FRAMES],
    right: [f32; MAX_RENDER_FRAMES],
    scope_peaks: [f32; SCOPE_PEAK_COUNT],
    scope_window_frames: usize,
}

#[derive(Clone, Copy)]
struct ActiveSequencerNote {
    channel: u8,
    note: u8,
    end_beat: f64,
    end_sample: u64,
}

fn beat_to_sample(beat: f64, bpm: f64, sample_rate: u32) -> u64 {
    if sample_rate == 0 || !bpm.is_finite() || bpm <= 0.0 {
        return 0;
    }
    (beat.max(0.0) * sample_rate as f64 * 60.0 / bpm).round() as u64
}

impl RenderState {
    fn new(
        sample_rate: u32,
        command_rx: Consumer<QueuedCommand>,
        retired_synth_tx: Producer<Box<Synthesizer>>,
        retired_song_tx: Producer<Arc<CompiledSong>>,
        scope_tx: Producer<ScopeFrame>,
        audio_frames: Arc<AtomicU64>,
        transport: Arc<TransportClock>,
        active_voice_count: Arc<AtomicUsize>,
    ) -> Self {
        Self {
            sample_rate,
            frame_clock: 0,
            command_rx,
            retired_synth_tx,
            retired_song_tx,
            scope_tx,
            audio_frames,
            transport,
            active_voice_count,
            synth: None,
            pending_retired_synth: None,
            pending_retired_song: None,
            compiled_song: None,
            note_event_cursor: 0,
            song_sample_pos: 0,
            bpm: 120.0,
            is_playing: false,
            is_recording: false,
            loop_enabled: false,
            metronome_enabled: true,
            active_seq_notes: [None; MAX_ACTIVE_SEQ_NOTES],
            next_metronome_beat: 0,
            metronome_phase: 0.0,
            metronome_level: 0.0,
            metronome_amplitude: 0.0,
            metronome_frequency: 1500.0,
            pending_commands: std::iter::repeat_with(|| None)
                .take(MAX_PENDING_COMMANDS)
                .collect(),
            pending_len: 0,
            programs: [0; 16],
            channel_states: [ChannelState::DEFAULT; 16],
            any_solo: false,
            master_volume: 0.85,
            note_counts: [[0; 128]; 16],
            fallback_voices: [FallbackVoice::EMPTY; FALLBACK_VOICE_COUNT],
            fallback_age: 0,
            left: [0.0; MAX_RENDER_FRAMES],
            right: [0.0; MAX_RENDER_FRAMES],
            scope_peaks: [0.0; SCOPE_PEAK_COUNT],
            scope_window_frames: 0,
        }
    }

    fn render<T>(&mut self, output: &mut [T], channels: usize)
    where
        T: Sample + FromSample<f32> + Copy,
    {
        output.fill(T::from_sample(0.0));
        if channels == 0 {
            return;
        }
        let frame_count = output.len() / channels;
        let mut rendered = 0;
        while rendered < frame_count {
            self.drain_commands();
            self.flush_retired_synth();
            self.flush_retired_song();
            let commands_available = self.apply_due_commands();
            self.process_song_events();
            let chunk_limit = (frame_count - rendered).min(MAX_RENDER_FRAMES);
            let command_delta = self.next_command_frame().saturating_sub(self.frame_clock);
            let song_delta = self.frames_until_song_event();
            let mut chunk_frames = chunk_limit;
            if commands_available {
                chunk_frames = chunk_frames.min(command_delta.max(1) as usize);
            }
            if let Some(song_delta) = song_delta {
                chunk_frames = chunk_frames.min(song_delta.max(1) as usize);
            }
            if chunk_frames == 0 {
                continue;
            }

            self.render_segment(chunk_frames);
            for frame in 0..chunk_frames {
                let left = self.left[frame].clamp(-1.0, 1.0);
                let right = self.right[frame].clamp(-1.0, 1.0);
                let output_index = (rendered + frame) * channels;
                if channels == 1 {
                    output[output_index] = T::from_sample((left + right) * 0.5);
                } else {
                    output[output_index] = T::from_sample(left);
                    output[output_index + 1] = T::from_sample(right);
                    for channel in 2..channels {
                        output[output_index + channel] = T::from_sample(0.0);
                    }
                }
                self.update_scope_peaks((left + right) * 0.5);
            }
            self.frame_clock += chunk_frames as u64;
            if self.is_playing {
                self.song_sample_pos = self.song_sample_pos.saturating_add(chunk_frames as u64);
            }
            rendered += chunk_frames;
            self.publish_transport_clock();
        }

        self.audio_frames.store(self.frame_clock, Ordering::Release);
    }

    fn drain_commands(&mut self) {
        while self.pending_len < MAX_PENDING_COMMANDS {
            let queued = match self.command_rx.pop() {
                Ok(command) => command,
                Err(_) => break,
            };
            let frame = queued
                .when
                .map(|time| (time * self.sample_rate as f64).round() as u64)
                .unwrap_or(self.frame_clock)
                .max(self.frame_clock);
            let scheduled = ScheduledCommand {
                command: queued.command,
                frame,
                sequence: queued.sequence,
            };
            self.push_pending(scheduled);
        }
    }

    fn push_pending(&mut self, command: ScheduledCommand) {
        let mut index = self.pending_len;
        self.pending_commands[index] = Some(command);
        self.pending_len += 1;
        while index > 0 {
            let parent = (index - 1) / 2;
            let precedes = match (
                self.pending_commands[index].as_ref(),
                self.pending_commands[parent].as_ref(),
            ) {
                (Some(child), Some(parent)) => child.precedes(parent),
                _ => false,
            };
            if !precedes {
                break;
            }
            self.pending_commands.swap(index, parent);
            index = parent;
        }
    }

    fn pop_pending(&mut self) -> Option<ScheduledCommand> {
        let first = self.pending_commands[0].take()?;
        self.pending_len -= 1;
        if self.pending_len == 0 {
            return Some(first);
        }
        self.pending_commands[0] = self.pending_commands[self.pending_len].take();
        let mut index = 0;
        loop {
            let left = index * 2 + 1;
            if left >= self.pending_len {
                break;
            }
            let right = left + 1;
            let mut first_child = left;
            if right < self.pending_len {
                let right_precedes = match (
                    self.pending_commands[right].as_ref(),
                    self.pending_commands[left].as_ref(),
                ) {
                    (Some(right), Some(left)) => right.precedes(left),
                    _ => false,
                };
                if right_precedes {
                    first_child = right;
                }
            }
            let child_precedes = match (
                self.pending_commands[first_child].as_ref(),
                self.pending_commands[index].as_ref(),
            ) {
                (Some(child), Some(parent)) => child.precedes(parent),
                _ => false,
            };
            if !child_precedes {
                break;
            }
            self.pending_commands.swap(first_child, index);
            index = first_child;
        }
        Some(first)
    }

    fn next_command_frame(&self) -> u64 {
        self.pending_commands[0]
            .as_ref()
            .map(|command| command.frame)
            .unwrap_or(u64::MAX)
    }

    fn apply_due_commands(&mut self) -> bool {
        while self.next_command_frame() <= self.frame_clock {
            let swap_is_blocked = self.pending_retired_synth.is_some()
                && matches!(
                    self.pending_commands[0]
                        .as_ref()
                        .map(|command| &command.command),
                    Some(AudioCommand::SwapSynth(_))
                );
            if swap_is_blocked {
                return false;
            }

            let install_is_blocked = self.pending_retired_song.is_some()
                && matches!(
                    self.pending_commands[0]
                        .as_ref()
                        .map(|command| &command.command),
                    Some(AudioCommand::InstallSong(_))
                );
            if install_is_blocked {
                return false;
            }

            let return_is_full = self.retired_synth_tx.is_full();
            let replacing_existing = self.synth.is_some()
                && matches!(
                    self.pending_commands[0]
                        .as_ref()
                        .map(|command| &command.command),
                    Some(AudioCommand::SwapSynth(_))
                );
            if return_is_full && replacing_existing {
                return false;
            }

            let song_return_is_full = self.retired_song_tx.is_full();
            let replacing_song = self.compiled_song.is_some()
                && matches!(
                    self.pending_commands[0]
                        .as_ref()
                        .map(|command| &command.command),
                    Some(AudioCommand::InstallSong(_))
                );
            if song_return_is_full && replacing_song {
                return false;
            }

            if let Some(command) = self.pop_pending() {
                self.apply_command(command.command);
            }
        }
        true
    }

    fn apply_command(&mut self, command: AudioCommand) {
        match command {
            AudioCommand::NoteOn {
                channel,
                note,
                velocity,
            } => {
                if velocity == 0 {
                    self.note_off(channel, note);
                } else {
                    self.note_on(channel, note, velocity);
                }
            }
            AudioCommand::NoteOff { channel, note } => self.note_off(channel, note),
            AudioCommand::ProgramChange { channel, program } => {
                self.programs[channel as usize] = program;
                self.apply_program(channel, program);
            }
            AudioCommand::ChannelMix {
                channel,
                volume,
                muted,
                solo,
            } => {
                self.channel_states[channel as usize] = ChannelState {
                    volume,
                    muted,
                    solo,
                };
                self.any_solo = self.channel_states.iter().any(|state| state.solo);
                self.sync_channel_mix();
            }
            AudioCommand::MasterVolume(volume) => {
                self.master_volume = volume.clamp(0.0, 1.0);
                if let Some(synth) = self.synth.as_mut() {
                    synth.set_master_volume(self.master_volume);
                }
            }
            AudioCommand::Panic(channel) => self.panic(channel),
            AudioCommand::SwapSynth(synth) => self.swap_synth(synth),
            AudioCommand::InstallSong(song) => self.install_song(song),
            AudioCommand::Transport(command) => self.apply_transport(command),
        }
    }

    fn note_on(&mut self, channel: u8, note: u8, velocity: u8) {
        let count = &mut self.note_counts[channel as usize][note as usize];
        if *count == 0 {
            self.active_voice_count.fetch_add(1, Ordering::Relaxed);
        }
        *count = count.saturating_add(1);
        if let Some(synth) = self.synth.as_mut() {
            synth.note_on(channel as i32, note as i32, velocity as i32);
        } else {
            self.fallback_age = self.fallback_age.wrapping_add(1);
            fallback_note_on(
                &mut self.fallback_voices,
                channel,
                note,
                velocity,
                self.fallback_age,
            );
        }
    }

    fn note_off(&mut self, channel: u8, note: u8) {
        let count = &mut self.note_counts[channel as usize][note as usize];
        if *count > 0 {
            *count -= 1;
            if *count == 0 {
                self.active_voice_count.fetch_sub(1, Ordering::Relaxed);
                if let Some(synth) = self.synth.as_mut() {
                    synth.note_off(channel as i32, note as i32);
                } else {
                    fallback_note_off(&mut self.fallback_voices, channel, note);
                }
            }
        }
    }

    fn apply_program(&mut self, channel: u8, program: u8) {
        if let Some(synth) = self.synth.as_mut() {
            if channel != 9 {
                synth.process_midi_message(channel as i32, 0xB0, 0, 0);
            }
            synth.process_midi_message(channel as i32, 0xC0, program as i32, 0);
        }
    }

    fn sync_channel_mix(&mut self) {
        if let Some(synth) = self.synth.as_mut() {
            for channel in 0..16 {
                let state = self.channel_states[channel];
                let audible = !state.muted && (!self.any_solo || state.solo);
                let volume = if audible {
                    (state.volume.clamp(0.0, 1.0) * 127.0).round() as i32
                } else {
                    0
                };
                synth.process_midi_message(channel as i32, 0xB0, 7, volume);
            }
        }
    }

    fn panic(&mut self, channel: Option<u8>) {
        match channel {
            Some(channel) => {
                if let Some(synth) = self.synth.as_mut() {
                    synth.note_off_all_channel(channel as i32, true);
                }
                self.note_counts[channel as usize].fill(0);
                for voice in &mut self.fallback_voices {
                    if voice.active && voice.channel == channel {
                        voice.active = false;
                    }
                }
                for active in &mut self.active_seq_notes {
                    if active.is_some_and(|note| note.channel == channel) {
                        *active = None;
                    }
                }
            }
            None => {
                if let Some(synth) = self.synth.as_mut() {
                    synth.note_off_all(true);
                }
                self.note_counts = [[0; 128]; 16];
                for voice in &mut self.fallback_voices {
                    voice.active = false;
                }
                self.active_seq_notes.fill(None);
            }
        }
        self.active_voice_count.store(
            self.note_counts
                .iter()
                .flat_map(|channel| channel.iter())
                .filter(|&&count| count > 0)
                .count(),
            Ordering::Relaxed,
        );
    }

    fn swap_synth(&mut self, synth: Box<Synthesizer>) {
        let previous = self.synth.replace(synth);
        self.note_counts = [[0; 128]; 16];
        self.active_seq_notes.fill(None);
        self.active_voice_count.store(0, Ordering::Relaxed);
        for voice in &mut self.fallback_voices {
            voice.active = false;
        }
        if let Some(synth) = self.synth.as_mut() {
            synth.set_master_volume(self.master_volume);
            for channel in 0..16 {
                if channel != 9 {
                    synth.process_midi_message(channel as i32, 0xB0, 0, 0);
                }
                synth.process_midi_message(channel as i32, 0xC0, self.programs[channel] as i32, 0);
            }
        }
        self.sync_channel_mix();
        if let Some(previous) = previous {
            match self.retired_synth_tx.push(previous) {
                Ok(()) => {}
                Err(rtrb::PushError::Full(previous)) => {
                    self.pending_retired_synth = Some(previous);
                }
            }
        }
    }

    fn flush_retired_synth(&mut self) {
        if let Some(previous) = self.pending_retired_synth.take() {
            match self.retired_synth_tx.push(previous) {
                Ok(()) => {}
                Err(rtrb::PushError::Full(previous)) => {
                    self.pending_retired_synth = Some(previous);
                }
            }
        }
    }

    fn flush_retired_song(&mut self) {
        if let Some(previous) = self.pending_retired_song.take() {
            match self.retired_song_tx.push(previous) {
                Ok(()) => {}
                Err(rtrb::PushError::Full(previous)) => {
                    self.pending_retired_song = Some(previous);
                }
            }
        }
    }

    fn install_song(&mut self, song: Arc<CompiledSong>) {
        self.release_sequencer_notes();
        let previous = self.compiled_song.replace(song);
        if let Some(previous) = previous {
            match self.retired_song_tx.push(previous) {
                Ok(()) => {}
                Err(rtrb::PushError::Full(previous)) => {
                    self.pending_retired_song = Some(previous);
                }
            }
        }
        self.note_event_cursor = self
            .compiled_song
            .as_ref()
            .map(|song| {
                song.notes
                    .partition_point(|event| event.start_beat < self.song_beat() - 1e-9)
            })
            .unwrap_or(0);
        if let Some((programs, channels)) = self
            .compiled_song
            .as_ref()
            .map(|song| (song.programs, song.channels))
        {
            self.programs = programs;
            for channel in 0..16 {
                let mix = channels[channel];
                self.channel_states[channel] = ChannelState {
                    volume: mix.volume,
                    muted: mix.muted,
                    solo: mix.solo,
                };
                self.apply_program(channel as u8, programs[channel]);
            }
            self.any_solo = self.channel_states.iter().any(|state| state.solo);
            self.sync_channel_mix();
        }
    }

    fn apply_transport(&mut self, command: TransportCommand) {
        match command {
            TransportCommand::Start {
                position_beats,
                bpm,
                recording,
                loop_enabled,
                metronome_enabled,
            } => {
                self.release_sequencer_notes();
                self.bpm = bpm.clamp(40.0, 240.0);
                self.song_sample_pos = self.beat_to_sample(position_beats.max(0.0));
                self.is_playing = true;
                self.is_recording = recording;
                self.loop_enabled = loop_enabled;
                self.metronome_enabled = metronome_enabled;
                self.reset_event_cursor(position_beats.max(0.0));
                self.next_metronome_beat = position_beats.max(0.0).ceil() as u64;
            }
            TransportCommand::Pause => {
                self.release_sequencer_notes();
                self.is_playing = false;
                self.is_recording = false;
            }
            TransportCommand::Stop { position_beats } => {
                self.release_sequencer_notes();
                self.is_playing = false;
                self.is_recording = false;
                self.song_sample_pos = self.beat_to_sample(position_beats.max(0.0));
                self.reset_event_cursor(position_beats.max(0.0));
            }
            TransportCommand::Seek { position_beats } => {
                self.release_sequencer_notes();
                self.song_sample_pos = self.beat_to_sample(position_beats.max(0.0));
                self.reset_event_cursor(position_beats.max(0.0));
                self.next_metronome_beat = position_beats.max(0.0).ceil() as u64;
            }
            TransportCommand::SetTempo {
                bpm,
                position_beats,
            } => {
                self.bpm = bpm.clamp(40.0, 240.0);
                self.song_sample_pos = self.beat_to_sample(position_beats.max(0.0));
                let sample_rate = self.sample_rate as f64;
                let bpm = self.bpm;
                for active in self.active_seq_notes.iter_mut().flatten() {
                    active.end_sample = (active.end_beat * sample_rate * 60.0 / bpm).round() as u64;
                }
                self.next_metronome_beat = position_beats.max(0.0).ceil() as u64;
            }
            TransportCommand::SetRecording(enabled) => self.is_recording = enabled,
            TransportCommand::SetLoop(enabled) => self.loop_enabled = enabled,
            TransportCommand::SetMetronome(enabled) => self.metronome_enabled = enabled,
        }
        self.publish_transport_clock();
    }

    fn song_beat(&self) -> f64 {
        self.song_sample_pos as f64 * self.bpm / (self.sample_rate as f64 * 60.0)
    }

    fn beat_to_sample(&self, beat: f64) -> u64 {
        beat_to_sample(beat, self.bpm, self.sample_rate)
    }

    fn reset_event_cursor(&mut self, position_beats: f64) {
        self.note_event_cursor = self
            .compiled_song
            .as_ref()
            .map(|song| {
                song.notes
                    .partition_point(|event| event.start_beat < position_beats - 1e-9)
            })
            .unwrap_or(0);
    }

    fn frames_until_song_event(&self) -> Option<u64> {
        if !self.is_playing {
            return None;
        }
        let mut next = u64::MAX;
        if let Some(event) = self
            .compiled_song
            .as_ref()
            .and_then(|song| song.notes.get(self.note_event_cursor))
        {
            next = next.min(self.beat_to_sample(event.start_beat));
        }
        for active in self.active_seq_notes.iter().flatten() {
            next = next.min(active.end_sample);
        }
        if self.metronome_enabled {
            next = next.min(self.beat_to_sample(self.next_metronome_beat as f64));
        }
        if let Some(song) = self.compiled_song.as_ref() {
            next = next.min(self.beat_to_sample(song.length_beats));
        }
        (next != u64::MAX).then_some(next.saturating_sub(self.song_sample_pos))
    }

    fn process_song_events(&mut self) {
        if !self.is_playing {
            return;
        }
        for index in 0..self.active_seq_notes.len() {
            if self.active_seq_notes[index]
                .is_some_and(|note| note.end_sample <= self.song_sample_pos)
            {
                if let Some(note) = self.active_seq_notes[index].take() {
                    self.note_off(note.channel, note.note);
                }
            }
        }

        loop {
            let Some(event) = self
                .compiled_song
                .as_ref()
                .and_then(|song| song.notes.get(self.note_event_cursor))
                .copied()
            else {
                break;
            };
            if self.beat_to_sample(event.start_beat) > self.song_sample_pos {
                break;
            }
            self.note_event_cursor += 1;
            if !self.channel_is_audible(event.channel) {
                continue;
            }
            let Some(slot) = self.active_seq_notes.iter().position(Option::is_none) else {
                continue;
            };
            let end_sample = self.beat_to_sample(event.end_beat);
            self.note_on(event.channel, event.note, event.velocity);
            self.active_seq_notes[slot] = Some(ActiveSequencerNote {
                channel: event.channel,
                note: event.note,
                end_beat: event.end_beat,
                end_sample,
            });
        }

        if self.metronome_enabled
            && self.beat_to_sample(self.next_metronome_beat as f64) <= self.song_sample_pos
        {
            self.trigger_metronome(self.next_metronome_beat % 4 == 0);
            self.next_metronome_beat = self.next_metronome_beat.saturating_add(1);
        }

        let song_end = self
            .compiled_song
            .as_ref()
            .map(|song| self.beat_to_sample(song.length_beats))
            .unwrap_or(0);
        if song_end > 0 && self.song_sample_pos >= song_end {
            self.release_sequencer_notes();
            if self.loop_enabled {
                self.song_sample_pos = 0;
                self.reset_event_cursor(0.0);
                self.next_metronome_beat = 0;
            } else {
                self.song_sample_pos = 0;
                self.is_playing = false;
                self.is_recording = false;
            }
        }
    }

    fn channel_is_audible(&self, channel: u8) -> bool {
        let mix = self.channel_states[channel as usize];
        !mix.muted && (!self.any_solo || mix.solo)
    }

    fn trigger_metronome(&mut self, downbeat: bool) {
        self.metronome_phase = 0.0;
        self.metronome_level = if downbeat { 1.0 } else { 0.62 };
        self.metronome_amplitude = if downbeat { 0.3 } else { 0.16 };
        self.metronome_frequency = if downbeat { 1800.0 } else { 1250.0 };
    }

    fn release_sequencer_notes(&mut self) {
        for index in 0..self.active_seq_notes.len() {
            if let Some(note) = self.active_seq_notes[index].take() {
                self.note_off(note.channel, note.note);
            }
        }
    }

    fn publish_transport_clock(&self) {
        self.transport
            .sample_pos
            .store(self.song_sample_pos, Ordering::Release);
        self.transport
            .bpm_bits
            .store(self.bpm.to_bits(), Ordering::Release);
        self.transport
            .playing
            .store(self.is_playing, Ordering::Release);
        self.transport
            .recording
            .store(self.is_recording, Ordering::Release);
        self.transport
            .loop_enabled
            .store(self.loop_enabled, Ordering::Release);
        self.transport
            .metronome_enabled
            .store(self.metronome_enabled, Ordering::Release);
    }

    fn render_segment(&mut self, frames: usize) {
        let left = &mut self.left[..frames];
        let right = &mut self.right[..frames];
        if let Some(synth) = self.synth.as_mut() {
            synth.render(left, right);
        } else {
            render_fallback(
                &mut self.fallback_voices,
                &self.channel_states,
                self.any_solo,
                self.master_volume,
                self.sample_rate,
                left,
                right,
            );
        }
        let decay_per_sample = 1.0 / (self.sample_rate as f32 * 0.045);
        for frame in 0..frames {
            if self.metronome_level <= 0.0 {
                break;
            }
            let click =
                self.metronome_phase.sin() * self.metronome_level * self.metronome_amplitude;
            self.left[frame] += click;
            self.right[frame] += click;
            self.metronome_phase +=
                std::f32::consts::TAU * self.metronome_frequency / self.sample_rate as f32;
            if self.metronome_phase >= std::f32::consts::TAU {
                self.metronome_phase -= std::f32::consts::TAU;
            }
            self.metronome_level -= decay_per_sample;
        }
    }

    fn update_scope_peaks(&mut self, sample: f32) {
        let index = self.scope_window_frames * SCOPE_PEAK_COUNT / SCOPE_WINDOW_FRAMES;
        if sample.abs() > self.scope_peaks[index].abs() {
            self.scope_peaks[index] = sample;
        }
        self.scope_window_frames += 1;
        if self.scope_window_frames == SCOPE_WINDOW_FRAMES {
            let frame = ScopeFrame {
                peaks: self.scope_peaks,
            };
            if let Err(rtrb::PushError::Full(_)) = self.scope_tx.push(frame) {}
            self.scope_peaks.fill(0.0);
            self.scope_window_frames = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::beat_to_sample;

    #[test]
    fn song_beats_use_the_negotiated_sample_rate() {
        assert_eq!(beat_to_sample(4.0, 120.0, 48_000), 96_000);
        assert_eq!(beat_to_sample(4.0, 120.0, 96_000), 192_000);
        assert_eq!(beat_to_sample(-1.0, 120.0, 48_000), 0);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EnvelopeStage {
    Attack,
    Decay,
    Sustain,
    Release,
}

#[derive(Clone, Copy)]
struct FallbackVoice {
    active: bool,
    channel: u8,
    note: u8,
    velocity: f32,
    phase: f32,
    frequency: f32,
    envelope: f32,
    stage: EnvelopeStage,
    noise_state: u32,
    age: u64,
}

impl FallbackVoice {
    const EMPTY: Self = Self {
        active: false,
        channel: 0,
        note: 0,
        velocity: 0.0,
        phase: 0.0,
        frequency: 0.0,
        envelope: 0.0,
        stage: EnvelopeStage::Sustain,
        noise_state: 1,
        age: 0,
    };
}

fn fallback_note_on(
    voices: &mut [FallbackVoice; FALLBACK_VOICE_COUNT],
    channel: u8,
    note: u8,
    velocity: u8,
    age: u64,
) {
    let index = voices
        .iter()
        .position(|voice| !voice.active)
        .unwrap_or_else(|| {
            voices
                .iter()
                .enumerate()
                .min_by_key(|(_, voice)| voice.age)
                .map(|(index, _)| index)
                .unwrap_or(0)
        });
    let frequency = 440.0 * 2.0_f32.powf((note as f32 - 69.0) / 12.0);
    voices[index] = FallbackVoice {
        active: true,
        channel,
        note,
        velocity: velocity as f32 / 127.0,
        phase: 0.0,
        frequency,
        envelope: if channel == 9 { 1.0 } else { 0.0 },
        stage: if channel == 9 {
            EnvelopeStage::Decay
        } else {
            EnvelopeStage::Attack
        },
        noise_state: (age as u32)
            .wrapping_mul(747_796_405)
            .wrapping_add(2_891_336_453),
        age,
    };
}

fn fallback_note_off(voices: &mut [FallbackVoice; FALLBACK_VOICE_COUNT], channel: u8, note: u8) {
    for voice in voices {
        if voice.active && voice.channel == channel && voice.note == note {
            voice.stage = EnvelopeStage::Release;
        }
    }
}

fn render_fallback(
    voices: &mut [FallbackVoice; FALLBACK_VOICE_COUNT],
    channel_states: &[ChannelState; 16],
    any_solo: bool,
    master_volume: f32,
    sample_rate: u32,
    left: &mut [f32],
    right: &mut [f32],
) {
    let sample_rate = sample_rate as f32;
    for frame in 0..left.len() {
        let mut sample = 0.0;
        for voice in voices.iter_mut() {
            if !voice.active {
                continue;
            }
            let channel = voice.channel as usize;
            let mix = channel_states[channel];
            if mix.muted || (any_solo && !mix.solo) {
                continue;
            }
            let gain = voice.velocity * mix.volume.clamp(0.0, 1.0) * voice.envelope;
            let oscillator = voice.phase.sin();
            let voice_sample = if voice.channel == 9 {
                voice.noise_state ^= voice.noise_state << 13;
                voice.noise_state ^= voice.noise_state >> 17;
                voice.noise_state ^= voice.noise_state << 5;
                let noise = (voice.noise_state as i32 as f32) / i32::MAX as f32;
                noise * 0.78 + oscillator * 0.22
            } else {
                oscillator
            };
            sample += voice_sample * gain * 0.28;
            voice.phase += std::f32::consts::TAU * voice.frequency / sample_rate;
            if voice.phase >= std::f32::consts::TAU {
                voice.phase -= std::f32::consts::TAU;
            }

            match voice.stage {
                EnvelopeStage::Attack => {
                    voice.envelope += 1.0 / (sample_rate * 0.012);
                    if voice.envelope >= 1.0 {
                        voice.envelope = 1.0;
                        voice.stage = EnvelopeStage::Decay;
                    }
                }
                EnvelopeStage::Decay => {
                    let decay_rate = if voice.channel == 9 { 3.5 } else { 5.5 };
                    voice.envelope -= decay_rate / sample_rate;
                    let sustain = if voice.channel == 9 { 0.0 } else { 0.62 };
                    if voice.envelope <= sustain {
                        voice.envelope = sustain;
                        voice.stage = if voice.channel == 9 {
                            EnvelopeStage::Release
                        } else {
                            EnvelopeStage::Sustain
                        };
                    }
                }
                EnvelopeStage::Sustain => {}
                EnvelopeStage::Release => {
                    voice.envelope -= 1.0 / (sample_rate * 0.12);
                    if voice.envelope <= 0.0 {
                        voice.envelope = 0.0;
                        voice.active = false;
                    }
                }
            }
        }
        let output = sample * master_volume;
        left[frame] = output;
        right[frame] = output;
    }
}

fn validate_midi(channel: u8, note: u8, velocity: Option<u8>) -> Result<(), String> {
    if channel > 15 {
        return Err("MIDI channel must be between 0 and 15".to_string());
    }
    if note > 127 {
        return Err("MIDI note must be between 0 and 127".to_string());
    }
    if velocity.is_some_and(|velocity| velocity > 127) {
        return Err("MIDI velocity must be between 0 and 127".to_string());
    }
    Ok(())
}

fn validate_channel(channel: u8) -> Result<(), String> {
    if channel > 15 {
        Err("MIDI channel must be between 0 and 15".to_string())
    } else {
        Ok(())
    }
}

fn default_sound_font_path(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("resources").join("FluidR3_GM.sf2"));
        candidates.push(resource_dir.join("FluidR3_GM.sf2"));
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("FluidR3_GM.sf2"),
    );
    candidates.into_iter().find(|path| path.is_file())
}

#[tauri::command]
pub async fn engine_initialize(
    state: State<'_, AudioEngine>,
    app: AppHandle,
    sound_font_path: Option<String>,
) -> Result<EngineStatus, String> {
    state.initialize(app.clone())?;
    let saved_path = sound_font_path.map(PathBuf::from);
    let saved_path_missing = saved_path.as_ref().is_some_and(|path| !path.is_file());
    let path = saved_path
        .filter(|path| path.is_file())
        .or_else(|| default_sound_font_path(&app));
    if saved_path_missing {
        let message = if path.is_some() {
            "The saved SoundFont file could not be found; loaded the bundled FluidR3_GM.sf2 instead"
        } else {
            "The saved SoundFont file could not be found and the bundled FluidR3_GM.sf2 is unavailable; using the fallback synth"
        };
        state.publish_error(&app, message.to_string());
    }
    if let Some(path) = path {
        if let Err(error) = state
            .load_sound_font(app.clone(), path.to_string_lossy().to_string())
            .await
        {
            state.publish_error(&app, error);
        }
    }
    state.initialize(app)
}

#[tauri::command]
pub async fn engine_load_soundfont(
    state: State<'_, AudioEngine>,
    app: AppHandle,
    path: String,
) -> Result<SoundFontResponse, String> {
    match state.load_sound_font(app.clone(), path).await {
        Ok(response) => Ok(response),
        Err(error) => {
            state.publish_error(&app, error.clone());
            Err(error)
        }
    }
}

#[tauri::command]
pub fn engine_note_on(
    state: State<'_, AudioEngine>,
    channel: u8,
    note: u8,
    velocity: u8,
    when: Option<f64>,
) -> Result<(), String> {
    validate_midi(channel, note, Some(velocity))?;
    state.enqueue(
        AudioCommand::NoteOn {
            channel,
            note,
            velocity,
        },
        when,
    )
}

#[tauri::command]
pub fn engine_note_off(
    state: State<'_, AudioEngine>,
    channel: u8,
    note: u8,
    when: Option<f64>,
) -> Result<(), String> {
    validate_midi(channel, note, None)?;
    state.enqueue(AudioCommand::NoteOff { channel, note }, when)
}

#[tauri::command]
pub fn engine_panic(state: State<'_, AudioEngine>, channel: Option<u8>) -> Result<(), String> {
    if let Some(channel) = channel {
        validate_channel(channel)?;
    }
    state.enqueue(AudioCommand::Panic(channel), None)
}

#[tauri::command]
pub fn engine_set_master_volume(state: State<'_, AudioEngine>, volume: f32) -> Result<(), String> {
    if !volume.is_finite() {
        return Err("Master volume must be a finite number".to_string());
    }
    state.enqueue(AudioCommand::MasterVolume(volume.clamp(0.0, 1.0)), None)
}

#[tauri::command]
pub fn engine_set_channel_mix(
    state: State<'_, AudioEngine>,
    channel: u8,
    volume: f32,
    muted: bool,
    solo: bool,
) -> Result<(), String> {
    validate_channel(channel)?;
    if !volume.is_finite() {
        return Err("Channel volume must be a finite number".to_string());
    }
    state.enqueue(
        AudioCommand::ChannelMix {
            channel,
            volume: volume.clamp(0.0, 1.0),
            muted,
            solo,
        },
        None,
    )
}

#[tauri::command]
pub fn engine_set_program(
    state: State<'_, AudioEngine>,
    channel: u8,
    program: u8,
) -> Result<(), String> {
    validate_channel(channel)?;
    if program > 127 {
        return Err("MIDI program must be between 0 and 127".to_string());
    }
    state.enqueue(AudioCommand::ProgramChange { channel, program }, None)
}
