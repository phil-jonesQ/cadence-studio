# Cadence Studio `v1.0.0`

A low-latency browser-based **16-track MIDI workstation, SoundFont synthesizer, and Piano Roll editor** built with TypeScript, React, Vite, Tailwind CSS, the Web Audio API, and the Web MIDI API.

---

## Features

### Low-Latency Audio & SoundFont Engine (`src/audio.ts`)
- **Interactive Web Audio Pipeline**: Initializes `AudioContext` with `{ latencyHint: 'interactive' }`, per-channel gain staging, a master dynamics compressor, and a real-time header waveform oscilloscope (`AnalyserNode`).
- **16 General MIDI Instruments**: Streams SoundFont sample banks (`MusyngKite` / `FluidR3_GM`) with parallel buffer pre-decoding before playback, per-sample RMS/peak makeup-gain leveling, and an instant zero-latency Web Audio ADSR synthesizer fallback plus synthesized GM drums on Channel 10.
- **24-Voice Polyphony**: Smooth ADSR envelopes and automatic oldest-voice stealing prevent clicks or clipping during dense passages.

### Hardware MIDI, Extended QWERTY & 3-Octave Piano (`src/midi.ts`, `src/App.tsx`)
- **Web MIDI API**: Auto-detects connected USB MIDI controllers with hot-plugging (`onstatechange`), device filtering (`All Connected` or individual port), Note On/Off, and velocity sensitivity.
- **Extended QWERTY Input (21 Notes)**: Play directly from a standard keyboard spanning `C` through `G#` one and a half octaves up (`\` to `Right Shift` white keys; `A` to `#` black keys), with `[` and `]` to shift octaves (`C1`–`C7`).
- **Interactive 3-Octave Piano Dock**: Mouse/touch glissando support with real-time key illumination for live MIDI, QWERTY, and sequencer playback, prioritizing musical note names with subtle QWERTY key hints when no USB MIDI device is active.

### 16-Track Sequencer & Standard MIDI I/O (`src/sequencer.ts`)
- **16-Channel Mixer Rack**: Arm single or multiple tracks (`Shift+Click`), rename tracks inline, assign SoundFont voices, adjust channel volume, toggle Mute/Solo, and monitor full-song event timelines via canvas strips.
- **Transport & Quantization**: Play, Pause, Stop, Record, Loop, Metronome Click, Tempo (`40–240 BPM`), and unified grid quantization (`Off`, `1/4`, `1/8`, `1/16`, `1/32`) for both live recording and instant post-hoc track quantization (`Apply`).
- **`.MID` Import & Export**: Drag-and-drop or upload `.mid`/`.midi` files (auto-mapped onto channels 1–16 via `@tonejs/midi`), load a built-in 4-bar multi-track demo arrangement, or export all 16 tracks as a standard `.mid` file.

### Piano Roll & Velocity Editor (`src/PianoRollEditor.tsx`)
- **Rack / Split / Piano Roll Views**: Zoomable `C1`–`C7` grid (`40%`–`295%` or `Ctrl/Cmd + Scroll`), `Select` and `Draw` tools, marquee box selection, drag-to-move pitch/time, and left/right edge trimming.
- **Phrase Editing & Amplitude Lane**: Copy (`Ctrl/Cmd+C`), Cut (`Ctrl/Cmd+X`), Paste at playhead (`Ctrl/Cmd+V`), Duplicate (`Ctrl/Cmd+D`), Quantize, Trim Start / Crop to Selection, Undo/Redo (`Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z`), and a synchronized `0–127` velocity stem & brush lane.

---

## Project Structure

```text
├── index.html                  # HTML entry & typography setup
├── package.json                # Dependencies, scripts & release version
├── tsconfig.json               # TypeScript configuration
├── vite.config.ts              # Vite + React + Tailwind v4 build config
└── src/
    ├── main.tsx                # Application bootstrap
    ├── index.css               # Tailwind CSS & custom studio styling
    ├── audio.ts                # Low-latency Web Audio SoundFont & synth engine
    ├── midi.ts                 # Web MIDI API & QWERTY input manager
    ├── sequencer.ts            # 16-track lookahead scheduler, quantizer & MIDI I/O
    ├── PianoRollEditor.tsx     # Interactive Piano Roll & velocity editor
    └── App.tsx                 # Studio workspace, transport, rack & piano dock
```

---

## Getting Started

### Prerequisites
- **Node.js** `20+`
- **npm** `10+`

### Install & Run Locally

```bash
npm install
npm run dev
```

The development server runs at `http://localhost:3000`.

### Build & Type-Check

```bash
npm run lint      # Runs tsc --noEmit
npm run build     # Builds production bundle into dist/
npm run preview   # Previews the production build locally
```

---

## Keyboard Shortcuts

### Piano Keyboard Performance
| Key | Action |
| --- | --- |
| `\` `Z` `X` `C` `V` `B` `N` `M` `,` `.` `/` `Right Shift` | White keys (`C` up to `G5`) |
| `A` `S` `F` `G` `H` `K` `L` `'` `#` | Black keys (`C#` up to `G#5`) |
| `[` / `]` | Shift base octave down / up |

### Piano Roll Editor
| Shortcut | Action |
| --- | --- |
| `Double-click grid` | Insert note (in Select mode) |
| `Ctrl/Cmd + Scroll` | Zoom timeline horizontally |
| `Ctrl/Cmd + A` | Select all notes in active track |
| `Ctrl/Cmd + C` / `X` / `V` | Copy / Cut / Paste at playhead |
| `Ctrl/Cmd + D` | Duplicate selected phrase |
| `Ctrl/Cmd + Z` / `Ctrl/Cmd + Shift + Z` | Undo / Redo |
| `Delete` / `Backspace` | Delete selected notes |
