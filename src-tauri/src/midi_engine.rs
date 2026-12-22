use std::{
    mem,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use midir::{
    Ignore, MidiInput, MidiInputConnection, MidiOutput, MidiOutputConnection, MidiOutputPort,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{audio_engine::AudioEngine, sequencer::SequencerEngine};

const PORT_POLL_INTERVAL: Duration = Duration::from_millis(1500);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiPort {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub state: String,
    pub direction: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiPorts {
    pub inputs: Vec<MidiPort>,
    pub outputs: Vec<MidiPort>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MidiPortsChanged {
    inputs: Vec<MidiPort>,
    outputs: Vec<MidiPort>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MidiInputEvent {
    kind: String,
    channel: u8,
    note: u8,
    velocity: u8,
}

pub struct MidiEngine {
    input_connections: Mutex<Vec<MidiInputConnection<()>>>,
    output_connection: Mutex<Option<MidiOutputConnection>>,
    selected_input: Mutex<Option<String>>,
    selected_output: Mutex<Option<String>>,
    input_enabled: AtomicBool,
    watcher_stop: AtomicBool,
    watcher: Mutex<Option<JoinHandle<()>>>,
}

impl Default for MidiEngine {
    fn default() -> Self {
        Self {
            input_connections: Mutex::new(Vec::new()),
            output_connection: Mutex::new(None),
            selected_input: Mutex::new(None),
            selected_output: Mutex::new(None),
            input_enabled: AtomicBool::new(false),
            watcher_stop: AtomicBool::new(false),
            watcher: Mutex::new(None),
        }
    }
}

impl Drop for MidiEngine {
    fn drop(&mut self) {
        self.watcher_stop.store(true, Ordering::Release);
        if let Ok(watcher) = self.watcher.get_mut() {
            if let Some(watcher) = watcher.take() {
                let _ = watcher.join();
            }
        }
    }
}

impl MidiEngine {
    fn start_watcher(&self, app: AppHandle) -> Result<(), String> {
        let mut watcher = self
            .watcher
            .lock()
            .map_err(|_| "MIDI watcher state is unavailable".to_string())?;
        if watcher.is_some() {
            return Ok(());
        }
        self.watcher_stop.store(false, Ordering::Release);
        *watcher = Some(
            thread::Builder::new()
                .name("cadence-midi-ports".to_string())
                .spawn(move || {
                    let mut previous_signature = String::new();
                    let mut previous_error = None;
                    while !app
                        .state::<MidiEngine>()
                        .watcher_stop
                        .load(Ordering::Acquire)
                    {
                        let engine = app.state::<MidiEngine>();
                        match enumerate_ports() {
                            Ok(ports) => {
                                previous_error = None;
                                let signature = ports_signature(&ports);
                                if signature != previous_signature {
                                    previous_signature = signature;
                                    if let Err(error) = engine.reconnect_selected_input(&app) {
                                        let _ = app.emit("studio://midi-error", error);
                                    }
                                    let _ = app.emit(
                                        "midi://ports-changed",
                                        MidiPortsChanged {
                                            inputs: ports.inputs,
                                            outputs: ports.outputs,
                                        },
                                    );
                                }
                            }
                            Err(error) => {
                                if previous_error.as_deref() != Some(error.as_str()) {
                                    previous_error = Some(error.clone());
                                    let _ = app.emit("studio://midi-error", error);
                                }
                            }
                        }
                        thread::sleep(PORT_POLL_INTERVAL);
                    }
                })
                .map_err(|error| format!("Could not start MIDI port watcher: {error}"))?,
        );
        Ok(())
    }

    fn select_input(&self, app: &AppHandle, selected_id: Option<String>) -> Result<(), String> {
        let ports = enumerate_ports()?;
        if let Some(id) = selected_id.as_deref() {
            if !ports.inputs.iter().any(|port| port.id == id) {
                return Err(format!("MIDI input port {id:?} is not available"));
            }
        }
        let connections = connect_inputs(app, selected_id.as_deref())?;
        let old_connections = {
            let mut active = self
                .input_connections
                .lock()
                .map_err(|_| "MIDI input state is unavailable".to_string())?;
            mem::replace(&mut *active, connections)
        };
        drop(old_connections);
        *self
            .selected_input
            .lock()
            .map_err(|_| "MIDI input selection is unavailable".to_string())? = selected_id;
        self.input_enabled.store(true, Ordering::Release);
        Ok(())
    }

    fn reconnect_selected_input(&self, app: &AppHandle) -> Result<(), String> {
        if !self.input_enabled.load(Ordering::Acquire) {
            return Ok(());
        }
        let selected = self
            .selected_input
            .lock()
            .map_err(|_| "MIDI input selection is unavailable".to_string())?
            .clone();
        let ports = enumerate_ports()?;
        let connections = match selected.as_deref() {
            Some(id) if ports.inputs.iter().any(|port| port.id == id) => {
                connect_inputs(app, Some(id))?
            }
            Some(_) => Vec::new(),
            None => connect_inputs(app, None)?,
        };
        let old_connections = {
            let mut active = self
                .input_connections
                .lock()
                .map_err(|_| "MIDI input state is unavailable".to_string())?;
            mem::replace(&mut *active, connections)
        };
        drop(old_connections);
        Ok(())
    }

    fn disconnect_inputs(&self) -> Result<(), String> {
        self.input_enabled.store(false, Ordering::Release);
        *self
            .selected_input
            .lock()
            .map_err(|_| "MIDI input selection is unavailable".to_string())? = None;
        let old_connections = {
            let mut active = self
                .input_connections
                .lock()
                .map_err(|_| "MIDI input state is unavailable".to_string())?;
            mem::take(&mut *active)
        };
        drop(old_connections);
        Ok(())
    }

    fn select_output(&self, selected_id: Option<String>) -> Result<(), String> {
        let output_connection = if let Some(id) = selected_id.as_deref() {
            let (output, port) = find_output_port(id)?;
            Some(
                output
                    .connect(&port, "cadence-studio-output")
                    .map_err(|error| format!("Could not connect MIDI output: {error}"))?,
            )
        } else {
            None
        };
        *self
            .output_connection
            .lock()
            .map_err(|_| "MIDI output state is unavailable".to_string())? = output_connection;
        *self
            .selected_output
            .lock()
            .map_err(|_| "MIDI output selection is unavailable".to_string())? = selected_id;
        Ok(())
    }

    fn send(&self, message: &[u8]) -> Result<(), String> {
        self.output_connection
            .lock()
            .map_err(|_| "MIDI output state is unavailable".to_string())?
            .as_mut()
            .ok_or_else(|| "No MIDI output is selected".to_string())?
            .send(message)
            .map_err(|error| format!("Could not send MIDI message: {error}"))
    }
}

fn enumerate_ports() -> Result<MidiPorts, String> {
    let input = MidiInput::new("Cadence Studio input")
        .map_err(|error| format!("Could not enumerate MIDI inputs: {error}"))?;
    let inputs = input
        .ports()
        .into_iter()
        .map(|port| {
            let id = port.id();
            let name = input
                .port_name(&port)
                .map_err(|error| format!("Could not read MIDI input port name: {error}"))?;
            Ok(MidiPort {
                id,
                name,
                manufacturer: "Windows MIDI".to_string(),
                state: "connected".to_string(),
                direction: "input".to_string(),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    let output = MidiOutput::new("Cadence Studio output")
        .map_err(|error| format!("Could not enumerate MIDI outputs: {error}"))?;
    let outputs = output
        .ports()
        .into_iter()
        .map(|port| {
            let id = port.id();
            let name = output
                .port_name(&port)
                .map_err(|error| format!("Could not read MIDI output port name: {error}"))?;
            Ok(MidiPort {
                id,
                name,
                manufacturer: "Windows MIDI".to_string(),
                state: "connected".to_string(),
                direction: "output".to_string(),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(MidiPorts { inputs, outputs })
}

fn ports_signature(ports: &MidiPorts) -> String {
    ports
        .inputs
        .iter()
        .chain(ports.outputs.iter())
        .map(|port| {
            format!(
                "{}={}={}={}",
                port.direction, port.id, port.name, port.manufacturer
            )
        })
        .collect::<Vec<_>>()
        .join("|")
}

fn connect_inputs(
    app: &AppHandle,
    selected_id: Option<&str>,
) -> Result<Vec<MidiInputConnection<()>>, String> {
    let input = MidiInput::new("Cadence Studio input")
        .map_err(|error| format!("Could not initialize MIDI input: {error}"))?;
    let selected_ports: Vec<String> = input
        .ports()
        .into_iter()
        .filter(|port| selected_id.is_none_or(|selected| port.id() == selected))
        .map(|port| port.id())
        .collect();
    drop(input);

    let mut connections = Vec::with_capacity(selected_ports.len());
    for selected_id in selected_ports {
        let mut input = MidiInput::new("Cadence Studio input")
            .map_err(|error| format!("Could not initialize MIDI input: {error}"))?;
        input.ignore(Ignore::None);
        let port = input
            .ports()
            .into_iter()
            .find(|port| port.id() == selected_id)
            .ok_or_else(|| format!("MIDI input port {selected_id:?} was disconnected"))?;
        let event_app = app.clone();
        let connection = input
            .connect(
                &port,
                "cadence-studio-input",
                move |_timestamp, message, _| {
                    if message.len() < 2 {
                        return;
                    }
                    let status = message[0];
                    let command = status & 0xf0;
                    let channel = status & 0x0f;
                    let note = message[1] & 0x7f;
                    let velocity = message.get(2).copied().unwrap_or(0) & 0x7f;
                    let kind = match command {
                        0x90 if velocity > 0 => "noteOn",
                        0x80 | 0x90 => "noteOff",
                        _ => return,
                    };
                    let audio = event_app.state::<AudioEngine>();
                    let sequencer = event_app.state::<SequencerEngine>();
                    let routed = if kind == "noteOn" {
                        sequencer.handle_live_note_on(&audio, note, velocity, Some(channel))
                    } else {
                        sequencer.handle_live_note_off(&event_app, &audio, note, Some(channel))
                    };
                    if let Err(error) = routed {
                        let _ = event_app.emit("studio://midi-error", error);
                    }
                    let _ = event_app.emit(
                        "midi://input-event",
                        MidiInputEvent {
                            kind: kind.to_string(),
                            channel,
                            note,
                            velocity,
                        },
                    );
                },
                (),
            )
            .map_err(|error| format!("Could not connect MIDI input: {error}"))?;
        connections.push(connection);
    }
    Ok(connections)
}

fn find_output_port(id: &str) -> Result<(MidiOutput, MidiOutputPort), String> {
    let output = MidiOutput::new("Cadence Studio output")
        .map_err(|error| format!("Could not initialize MIDI output: {error}"))?;
    let port = output
        .ports()
        .into_iter()
        .find(|port| port.id() == id)
        .ok_or_else(|| format!("MIDI output port {id:?} is not available"))?;
    Ok((output, port))
}

#[tauri::command]
pub fn midi_list_ports(app: AppHandle, state: State<'_, MidiEngine>) -> Result<MidiPorts, String> {
    state.start_watcher(app.clone())?;
    let ports = enumerate_ports()?;
    let _ = app.emit(
        "midi://ports-changed",
        MidiPortsChanged {
            inputs: ports.inputs.clone(),
            outputs: ports.outputs.clone(),
        },
    );
    Ok(ports)
}

#[tauri::command]
pub fn midi_select_input(
    app: AppHandle,
    state: State<'_, MidiEngine>,
    id: Option<String>,
) -> Result<Option<String>, String> {
    state.select_input(&app, id.clone())?;
    Ok(id)
}

#[tauri::command]
pub fn midi_disconnect_inputs(state: State<'_, MidiEngine>) -> Result<(), String> {
    state.disconnect_inputs()
}

#[tauri::command]
pub fn midi_select_output(
    state: State<'_, MidiEngine>,
    id: Option<String>,
) -> Result<Option<String>, String> {
    state.select_output(id.clone())?;
    Ok(id)
}

#[tauri::command]
pub fn midi_output_note_on(
    state: State<'_, MidiEngine>,
    channel: u8,
    note: u8,
    velocity: u8,
) -> Result<(), String> {
    validate_message(channel, note, velocity)?;
    state.send(&[0x90 | channel, note, velocity])
}

#[tauri::command]
pub fn midi_output_note_off(
    state: State<'_, MidiEngine>,
    channel: u8,
    note: u8,
) -> Result<(), String> {
    validate_message(channel, note, 0)?;
    state.send(&[0x80 | channel, note, 0])
}

fn validate_message(channel: u8, note: u8, velocity: u8) -> Result<(), String> {
    if channel > 15 || note > 127 || velocity > 127 {
        Err("MIDI channel, note, and velocity are out of range".to_string())
    } else {
        Ok(())
    }
}
