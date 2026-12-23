mod audio_engine;
mod midi_engine;
mod sequencer;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(audio_engine::AudioEngine::default())
        .manage(sequencer::SequencerEngine::default())
        .manage(midi_engine::MidiEngine::default())
        .invoke_handler(tauri::generate_handler![
            audio_engine::engine_initialize,
            audio_engine::engine_load_soundfont,
            audio_engine::engine_note_on,
            audio_engine::engine_note_off,
            audio_engine::engine_panic,
            audio_engine::engine_set_master_volume,
            audio_engine::engine_set_channel_mix,
            audio_engine::engine_set_program,
            sequencer::project_get_snapshot,
            sequencer::project_replace,
            sequencer::project_load_demo,
            sequencer::project_push_undo,
            sequencer::project_set_name,
            sequencer::project_set_track,
            sequencer::project_set_track_mix,
            sequencer::project_set_arrangement_bars,
            sequencer::project_undo,
            sequencer::project_redo,
            sequencer::notes_add,
            sequencer::notes_insert,
            sequencer::notes_update,
            sequencer::notes_delete,
            sequencer::notes_quantize,
            sequencer::notes_trim,
            sequencer::notes_section_copy,
            sequencer::notes_section_paste,
            sequencer::notes_section_duplicate,
            sequencer::notes_section_clear,
            sequencer::transport_play,
            sequencer::transport_get_snapshot,
            sequencer::transport_pause,
            sequencer::transport_stop,
            sequencer::transport_seek,
            sequencer::transport_set_tempo,
            sequencer::transport_set_recording,
            sequencer::transport_set_loop,
            sequencer::transport_set_metronome,
            sequencer::transport_set_quantize,
            sequencer::sequencer_live_note_on,
            sequencer::sequencer_live_note_off,
            sequencer::midi_import,
            sequencer::midi_export,
            midi_engine::midi_list_ports,
            midi_engine::midi_select_input,
            midi_engine::midi_disconnect_inputs,
            midi_engine::midi_select_output,
            midi_engine::midi_output_note_on,
            midi_engine::midi_output_note_off
        ])
        .run(tauri::generate_context!())
        .expect("error while running Cadence Studio");
}
