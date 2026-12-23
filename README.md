# Cadence Studio

Cadence Studio is a Windows desktop MIDI workstation with a native Rust audio,
sequencer, and MIDI engine. Its React interface provides a 16-track mixer rack,
transport, piano roll, velocity editor, QWERTY keyboard, and three-octave piano
dock.

The desktop app is built with Tauri 2. CPAL selects the active Windows audio
device and negotiated sample rate; rustysynth plays SoundFont 2 instruments, with
a built-in fallback synth when no SoundFont is loaded. Rust owns sample-accurate
sequencing, live recording, MIDI device input/output, and Standard MIDI File
import/export. The browser build remains available as a compatibility preview
using the Web Audio, Web MIDI, and JavaScript backends.

## Features

- **16-track workstation:** channel programs, volume, mute, solo, track arming,
  transport, looping, metronome, and tempo from 40 to 240 BPM.
- **Piano roll:** draw and edit notes, trim/crop, velocity editing, quantization,
  section copy/paste/duplicate, and undo/redo.
- **Live performance:** QWERTY input, hardware MIDI input/output, and an
  interactive three-octave piano dock.
- **Native audio:** CPAL output at the device's negotiated sample rate,
  FluidR3_GM SoundFont 2 playback through rustysynth by default, and a fallback
  synth.
- **MIDI files:** drag-and-drop or select `.mid`/`.midi` files to import, and
  export the session as a Standard MIDI File with track levels preserved through
  MIDI channel-volume (CC7) events.
- **Demo session:** use **Load Demo** to load the built-in four-bar arrangement.
- **SoundFonts:** the native app loads FluidR3_GM by default. Select another
  local `.sf2` with **Load .sf2**; the app remembers the last selected path.
  SoundFont loading is performed off the audio callback.

## Build and test the Windows app

### Requirements

- Windows 10 or 11 with the WebView2 Runtime.
- Node.js 20.19+ (or 22.12+) and npm 10+.
- Rust stable using the `x86_64-pc-windows-msvc` toolchain.
- Microsoft C++ Build Tools with the MSVC toolset and Windows SDK.

### Install dependencies

From the repository root:

```powershell
npm install
```

### Run the desktop app in development

```powershell
npm run tauri:dev
```

For a repeatable PowerShell workflow that runs lint first, use:

```powershell
.\scripts\dev-build.ps1
```

Each Tauri dev run and production build automatically increments the patch
version and keeps the UI, Tauri app, and Rust package versions in sync. Existing
local MSI/NSIS installer versions are used as a floor, so a reset or branch
switch cannot generate a lower version than an installer already built here.
The top-left version label updates from that same version.

The first Tauri dev run downloads and verifies the FluidR3 source archive,
extracts `FluidR3_GM.sf2` to `src-tauri/resources/`, and loads it automatically.
The same preparation runs before packaging; the SoundFont and its license are
included in the native app bundle. The archive is about 135 MB, so the first
run/build requires an internet connection. Its checksum and license notice are
in the repository; the large binary is intentionally not stored in Git.

This starts Vite on port 3000 and opens the native Tauri window. The header
shows the negotiated audio sample rate and active SoundFont (or **Fallback
Synth**). Use **Load Demo**, then **Play**, to try the sequencer.

### Build a production installer

```powershell
npm run tauri:build
```

Or run lint and the production build together:

```powershell
.\scripts\prod-build.ps1
```

Close the running release app before using this script; it checks for the
release executable and reports a clear message if it is still open.

This runs the production Vite build and compiles the Rust application in
release mode, then creates Windows bundle artifacts under:

```text
src-tauri/target/release/bundle/
```

Look in `msi/` for the MSI installer and `nsis/` for the NSIS setup executable.
The PowerShell build script prints the exact versioned installers created by
that run. Older installers remain in these folders, so use the paths it prints
rather than choosing the highest version number present.
Install one of those packages to test the packaged app, or run
`src-tauri/target/release/cadence-studio.exe` to smoke-test the compiled
application directly. Windows may show a SmartScreen warning for locally built,
unsigned installers.

> `npm run build` alone only creates the frontend files in `dist/`; it does not
> package the Windows desktop application. Use `npm run tauri:build` for an
> installer.

### Verify changes

```powershell
npm run lint
npm run build
cargo check --manifest-path src-tauri\Cargo.toml
cargo test --manifest-path src-tauri\Cargo.toml
```

### Browser preview

```powershell
npm run dev
```

Open `http://localhost:3000`. This is the browser compatibility build; native
Windows audio and MIDI behavior is tested in the Tauri desktop app.

## Keyboard shortcuts

### Performance keyboard

- With the default octave, `\ A Z S X C F V G B H N M K , L . / ' Right Shift #`
  play from C4 through G#5.
- `[` / `]` shift the base octave down/up.

### Piano roll

| Shortcut | Action |
| --- | --- |
| Double-click grid | Insert a note in Select mode |
| Ctrl/Cmd + Scroll | Zoom the timeline |
| Ctrl/Cmd + A | Select all notes in the active track |
| Ctrl/Cmd + C / X / V | Copy / cut / paste at the playhead |
| Ctrl/Cmd + D | Duplicate the selected phrase |
| Ctrl/Cmd + Z / Ctrl/Cmd + Shift + Z | Undo / redo |
| Delete / Backspace | Delete selected notes |

## Project layout

```text
|-- src/
|   |-- engine/                 # Browser and Tauri backend adapters/contracts
|   |-- App.tsx                 # Workstation, mixer, transport, piano dock
|   |-- PianoRollEditor.tsx     # Piano roll and velocity editor
|   |-- audio.ts                # Browser audio fallback
|   |-- midi.ts                 # Browser MIDI/QWERTY fallback
|   `-- sequencer.ts            # Browser sequencer/cache and MIDI helpers
`-- src-tauri/
    |-- capabilities/           # Tauri permissions
    |-- src/audio_engine.rs     # CPAL output and Rust synthesizer
    |-- src/midi_engine.rs      # Native MIDI device manager
    |-- src/sequencer.rs        # Native project, transport, sequencer, MIDI files
    |-- Cargo.toml              # Rust dependencies and audio dev optimizations
    `-- tauri.conf.json         # Desktop window and build configuration
```

See the [Tauri IPC architecture contract](./ARCHITECTURE_MIGRATION.md) for
command/event definitions and real-time engine ownership details.
