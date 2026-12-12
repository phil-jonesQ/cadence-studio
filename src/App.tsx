import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Circle,
  Download,
  FileAudio,
  FolderOpen,
  Pause,
  Play,
  Repeat,
  Square,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  GM_INSTRUMENTS,
  LowLatencyAudioEngine,
  SoundFontStatus,
  midiToNoteName,
} from './audio';
import { MidiDeviceInfo, MidiInputManager, QWERTY_KEY_MAP } from './midi';
import {
  QuantizeGrid,
  SixteenTrackSequencer,
  TrackState,
  TransportSnapshot,
  getInstrumentById,
} from './sequencer';

const WHITE_SEMITONES = new Set([0, 2, 4, 5, 7, 9, 11]);

interface PianoKey {
  midi: number;
  noteName: string;
  isBlack: boolean;
  whiteIndex: number;
}

function buildPianoKeys(startMidi: number, endMidi: number): { keys: PianoKey[]; whiteCount: number } {
  const keys: PianoKey[] = [];
  let whiteIdx = 0;
  for (let midi = startMidi; midi <= endMidi; midi++) {
    const pc = midi % 12;
    const isBlack = !WHITE_SEMITONES.has(pc);
    keys.push({
      midi,
      noteName: midiToNoteName(midi),
      isBlack,
      whiteIndex: isBlack ? whiteIdx - 1 : whiteIdx,
    });
    if (!isBlack) whiteIdx++;
  }
  return { keys, whiteCount: whiteIdx };
}

function formatTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const tenths = Math.floor((clamped % 1) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

interface TrackTimelineCanvasProps {
  notes: TrackState['notes'];
  totalRefDurationSec: number;
  playheadRatio: number;
  hasSongDuration: boolean;
  audible: boolean;
  onSeekRatio: (ratio: number) => void;
}

function TrackTimelineCanvas({
  notes,
  totalRefDurationSec,
  playheadRatio,
  hasSongDuration,
  audible,
  onSeekRatio,
}: TrackTimelineCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 240, height: 20 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(40, Math.floor(entry.contentRect.width));
        const h = Math.max(16, Math.floor(entry.contentRect.height));
        setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.floor(size.width * dpr);
    const targetH = Math.floor(size.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);

    const safeTotal = Math.max(4, totalRefDurationSec);
    if (notes.length > 0) {
      ctx.fillStyle = audible ? 'rgba(245, 158, 11, 0.85)' : 'rgba(148, 163, 184, 0.35)';
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        const x = (n.startTime / safeTotal) * size.width;
        const w = Math.max(1.5, (n.duration / safeTotal) * size.width);
        const normPitch = Math.max(0.06, Math.min(0.84, (96 - n.note) / 60));
        const y = normPitch * (size.height - 3);
        ctx.fillRect(x, y, w, 2.5);
      }
    }

    if (hasSongDuration) {
      const px = Math.max(0, Math.min(size.width - 1.5, playheadRatio * size.width));
      ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
      ctx.fillRect(px, 0, 1.5, size.height);
    }
  }, [notes, totalRefDurationSec, playheadRatio, hasSongDuration, audible, size]);

  return (
    <canvas
      ref={canvasRef}
      onClick={(e) => {
        if (!hasSongDuration) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        onSeekRatio(ratio);
      }}
      className="w-full h-5 block bg-[#0a0c0f] border border-white/[0.06] rounded-xs cursor-pointer"
    />
  );
}

export default function App() {
  const audioRef = useRef<LowLatencyAudioEngine | null>(null);
  const sequencerRef = useRef<SixteenTrackSequencer | null>(null);
  const midiRef = useRef<MidiInputManager | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scopeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointerPressedNoteRef = useRef<number | null>(null);
  const isPointerDownRef = useRef(false);

  if (!audioRef.current) {
    audioRef.current = new LowLatencyAudioEngine();
  }
  if (!sequencerRef.current) {
    sequencerRef.current = new SixteenTrackSequencer(audioRef.current);
  }

  const audio = audioRef.current;
  const sequencer = sequencerRef.current;

  const [tracks, setTracks] = useState<TrackState[]>(() => [...sequencer.getTracks()]);
  const [transport, setTransport] = useState<TransportSnapshot>(() => sequencer.getTransport());
  const [activeVisualNotes, setActiveVisualNotes] = useState<Set<number>>(() => new Set());
  const [baseOctave, setBaseOctave] = useState<number>(4);
  const [midiDevices, setMidiDevices] = useState<MidiDeviceInfo[]>([]);
  const [midiSupported, setMidiSupported] = useState<boolean>(true);
  const [selectedMidiDeviceId, setSelectedMidiDeviceId] = useState<string | 'all'>('all');
  const [masterVolume, setMasterVolume] = useState<number>(0.85);
  const [activeVoiceCount, setActiveVoiceCount] = useState<number>(0);
  const [sfTick, setSfTick] = useState<number>(0);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNoticeText(msg);
  }, []);

  useEffect(() => {
    if (!noticeText) return;
    const t = window.setTimeout(() => setNoticeText(null), 4200);
    return () => window.clearTimeout(t);
  }, [noticeText]);

  // Subscribe to sequencer, soundfont loader, and Web MIDI + QWERTY
  useEffect(() => {
    const unsubSeq = sequencer.subscribe(() => {
      setTracks([...sequencer.getTracks()]);
      setTransport(sequencer.getTransport());
    });
    const unsubVis = sequencer.subscribeVisuals(() => {
      setActiveVisualNotes(sequencer.getActiveVisualNotes());
      setActiveVoiceCount(audio.getActiveVoiceCount());
    });
    const unsubSf = audio.subscribeStatus(() => {
      setSfTick((v) => v + 1);
    });

    const manager = new MidiInputManager({
      onNoteOn: (note, velocity, source, midiChannel) => {
        sequencer.handleLiveNoteOn(note, velocity, source === 'midi' ? midiChannel : undefined);
        setActiveVoiceCount(audio.getActiveVoiceCount());
      },
      onNoteOff: (note) => {
        sequencer.handleLiveNoteOff(note);
        setActiveVoiceCount(audio.getActiveVoiceCount());
      },
      onOctaveChange: (oct) => setBaseOctave(oct),
      onDevicesChange: (devices, supported) => {
        setMidiDevices(devices);
        setMidiSupported(supported);
      },
    });
    midiRef.current = manager;
    void manager.init();

    // Preload default Track 1 instrument quietly
    void audio.preloadInstrument(getInstrumentById(sequencer.getPrimaryArmedTrack().instrumentId));

    return () => {
      unsubSeq();
      unsubVis();
      unsubSf();
      manager.destroy();
      sequencer.stop();
    };
  }, [audio, sequencer]);

  // Real-time master waveform oscilloscope in header
  useEffect(() => {
    let rafId = 0;
    const buf = new Uint8Array(128);

    const draw = () => {
      const canvas = scopeCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const w = canvas.width;
          const h = canvas.height;
          ctx.clearRect(0, 0, w, h);

          const hasData = audio.getWaveformData(buf);
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, h / 2);
          ctx.lineTo(w, h / 2);
          ctx.stroke();

          if (hasData) {
            ctx.strokeStyle = '#f59e0b';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            const step = w / buf.length;
            for (let i = 0; i < buf.length; i++) {
              const v = (buf[i] - 128) / 128;
              const y = h / 2 + v * (h * 0.44);
              if (i === 0) ctx.moveTo(0, y);
              else ctx.lineTo(i * step, y);
            }
            ctx.stroke();
          }
        }
      }
      setActiveVoiceCount(audio.getActiveVoiceCount());
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [audio]);

  // Global pointer release for piano glissando
  useEffect(() => {
    const handleGlobalUp = () => {
      isPointerDownRef.current = false;
      if (pointerPressedNoteRef.current !== null) {
        sequencer.handleLiveNoteOff(pointerPressedNoteRef.current);
        pointerPressedNoteRef.current = null;
      }
    };
    window.addEventListener('pointerup', handleGlobalUp);
    window.addEventListener('pointercancel', handleGlobalUp);
    return () => {
      window.removeEventListener('pointerup', handleGlobalUp);
      window.removeEventListener('pointercancel', handleGlobalUp);
    };
  }, [sequencer]);

  const primaryArmedTrack = useMemo(
    () => tracks.find((t) => t.armed) ?? tracks[0],
    [tracks]
  );

  const activeInstrument = useMemo(
    () => getInstrumentById(primaryArmedTrack.instrumentId),
    [primaryArmedTrack.instrumentId]
  );

  const activeSfStatus: SoundFontStatus = useMemo(() => {
    void sfTick;
    return audio.getInstrumentStatus(activeInstrument.id);
  }, [audio, activeInstrument.id, sfTick]);

  // Center the 3-octave keyboard around the active QWERTY base octave (default C3..C6 when baseOctave = 4)
  const pianoRange = useMemo(() => {
    const startOctave = Math.max(1, Math.min(5, baseOctave - 1));
    const startMidi = (startOctave + 1) * 12; // e.g. Oct 3 -> MIDI 48 (C3)
    const endMidi = startMidi + 36; // 3 full octaves + top C (37 keys)
    return buildPianoKeys(startMidi, endMidi);
  }, [baseOctave]);

  const qwertyHintByMidi = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of Object.values(QWERTY_KEY_MAP)) {
      const midi = (baseOctave + 1) * 12 + entry.offset;
      map.set(midi, entry.label);
    }
    return map;
  }, [baseOctave]);

  const handlePianoPointerDown = (midi: number, e: React.PointerEvent) => {
    e.preventDefault();
    isPointerDownRef.current = true;
    if (pointerPressedNoteRef.current !== null && pointerPressedNoteRef.current !== midi) {
      sequencer.handleLiveNoteOff(pointerPressedNoteRef.current);
    }
    pointerPressedNoteRef.current = midi;
    sequencer.handleLiveNoteOn(midi, 108);
  };

  const handlePianoPointerEnter = (midi: number) => {
    if (!isPointerDownRef.current) return;
    if (pointerPressedNoteRef.current === midi) return;
    if (pointerPressedNoteRef.current !== null) {
      sequencer.handleLiveNoteOff(pointerPressedNoteRef.current);
    }
    pointerPressedNoteRef.current = midi;
    sequencer.handleLiveNoteOn(midi, 104);
  };

  const handleImportFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.mid') && !file.name.toLowerCase().endsWith('.midi')) {
      showNotice('Please select a standard .mid or .midi file.');
      return;
    }
    try {
      const result = await sequencer.importMidiFile(file);
      showNotice(`Loaded "${result.name}" · ${result.trackCount} active tracks · ${result.noteCount} notes`);
    } catch {
      showNotice('Could not parse the selected MIDI file.');
    }
  };

  const handleExportMidi = () => {
    const totalNotes = tracks.reduce((acc, t) => acc + t.notes.length, 0);
    if (totalNotes === 0) {
      showNotice('Record notes or load a MIDI sequence before exporting.');
      return;
    }
    const blob = sequencer.exportMidiBlob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cadence-session-${transport.bpm}bpm.mid`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showNotice(`Exported ${totalNotes} notes at ${transport.bpm} BPM.`);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleImportFile(file);
  };

  const progressRatio =
    transport.totalDurationSec > 0
      ? Math.min(1, transport.playheadSec / transport.totalDurationSec)
      : 0;

  const sfStatusText =
    activeSfStatus === 'ready'
      ? 'SoundFont Ready'
      : activeSfStatus === 'loading'
      ? 'Loading SoundFont'
      : activeSfStatus === 'fallback'
      ? 'Synth Engine'
      : 'Standby';

  return (
    <div
      className="min-h-screen h-screen flex flex-col bg-[#0d0f12] text-[#e6e8ec] select-none overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={handleDrop}
    >
      {/* Hidden MIDI file picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mid,.midi,audio/midi,audio/x-midi"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportFile(f);
          e.target.value = '';
        }}
      />

      {/* Drag & drop overlay */}
      {isDraggingFile && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs border-2 border-dashed border-amber-500/70 m-3 rounded-lg"
          onDragLeave={() => setIsDraggingFile(false)}
          onDrop={handleDrop}
        >
          <div className="text-center px-6 py-5 bg-[#13161b] border border-white/10 rounded-lg">
            <FileAudio className="w-8 h-8 text-amber-400 mx-auto mb-2" />
            <p className="font-display text-lg font-semibold text-white">Drop Standard MIDI File</p>
            <p className="text-xs text-slate-400 mt-1">Channels 1–16 will map automatically to the track rack</p>
          </div>
        </div>
      )}

      {/* Top Studio Bar (3-zone contract) */}
      <header className="h-14 shrink-0 border-b border-white/[0.08] bg-[#111419] px-4 flex items-center justify-between gap-4">
        {/* Zone 1: Wordmark */}
        <div className="font-display text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0">
          Cadence Studio
        </div>

        {/* Zone 2: Hardware MIDI + Master Output */}
        <div className="flex items-center gap-4 min-w-0">
          <div className="flex items-center gap-2 text-xs text-slate-300 whitespace-nowrap min-w-0">
            <span className="text-slate-400 hidden sm:inline">MIDI Input</span>
            {midiDevices.length > 0 ? (
              <select
                aria-label="MIDI Input Device"
                value={selectedMidiDeviceId}
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedMidiDeviceId(val);
                  midiRef.current?.setSelectedDeviceId(val);
                }}
                className="bg-[#181c23] border border-white/10 rounded px-2 py-1.5 text-xs text-amber-300 focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 max-w-[200px] truncate"
              >
                <option value="all">
                  All Connected ({midiDevices.length}) · {midiDevices[0].name}
                </option>
                {midiDevices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-slate-400 truncate max-w-[210px]">
                {midiSupported ? 'No USB device · QWERTY active' : 'Web MIDI unavailable · QWERTY active'}
              </span>
            )}
          </div>

          <span className="text-white/15 hidden xl:inline" aria-hidden="true">/</span>

          <div className="hidden lg:flex items-center gap-2.5 shrink-0">
            <canvas
              ref={scopeCanvasRef}
              width={72}
              height={22}
              aria-label="Master audio waveform"
              className="rounded bg-[#0a0c0f] border border-white/[0.06] hidden xl:block"
            />
            <div className="flex items-center gap-1.5">
              <Volume2 className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="range"
                aria-label="Master Volume"
                min={0}
                max={1}
                step={0.01}
                value={masterVolume}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setMasterVolume(v);
                  audio.setMasterVolume(v);
                }}
                className="studio-slider w-16"
              />
              <span className="font-mono-tabular text-xs text-slate-400 w-8 text-right">
                {Math.round(masterVolume * 100)}%
              </span>
            </div>
          </div>
        </div>

        {/* Zone 3: File & Session Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => sequencer.loadDemoArrangement()}
            className="px-2.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-[#181c23] hover:bg-[#20252e] border border-white/10 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Load Demo
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-200 hover:text-white bg-[#181c23] hover:bg-[#20252e] border border-white/10 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            Import .MID
          </button>
          <button
            type="button"
            onClick={handleExportMidi}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-zinc-950 bg-amber-500 hover:bg-amber-400 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Export .MID
          </button>
        </div>
      </header>

      {/* Transport & Active Synth Strip */}
      <section className="shrink-0 border-b border-white/[0.08] bg-[#14171d] px-4 py-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {/* Transport buttons */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => sequencer.play()}
            aria-label="Play"
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              transport.isPlaying && !transport.isRecording
                ? 'bg-emerald-500 text-zinc-950'
                : 'bg-[#1d222b] text-slate-200 hover:bg-[#262c37] border border-white/10'
            }`}
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            Play
          </button>

          <button
            type="button"
            onClick={() => sequencer.pause()}
            aria-label="Pause"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium bg-[#1d222b] text-slate-200 hover:bg-[#262c37] border border-white/10 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Pause className="w-3.5 h-3.5" />
            Pause
          </button>

          <button
            type="button"
            onClick={() => sequencer.stop()}
            aria-label="Stop"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium bg-[#1d222b] text-slate-200 hover:bg-[#262c37] border border-white/10 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            Stop
          </button>

          <button
            type="button"
            onClick={() => sequencer.toggleRecord()}
            aria-label="Record"
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              transport.isRecording
                ? 'bg-red-500 text-white'
                : 'bg-[#1d222b] text-red-400 hover:bg-red-500/15 border border-white/10'
            }`}
          >
            <Circle className="w-3 h-3 fill-current" />
            {transport.isRecording ? 'Recording' : 'Record'}
          </button>

          <button
            type="button"
            onClick={() => sequencer.setLoopEnabled(!transport.loopEnabled)}
            aria-label="Toggle Loop"
            aria-pressed={transport.loopEnabled}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              transport.loopEnabled
                ? 'bg-amber-500/15 border-amber-500/50 text-amber-300'
                : 'bg-[#1d222b] border-white/10 text-slate-400 hover:text-slate-200'
            }`}
          >
            <Repeat className="w-3.5 h-3.5" />
            Loop
          </button>

          <button
            type="button"
            onClick={() => sequencer.setMetronomeEnabled(!transport.metronomeEnabled)}
            aria-pressed={transport.metronomeEnabled}
            className={`px-2.5 py-1.5 rounded text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              transport.metronomeEnabled
                ? 'bg-amber-500/15 border-amber-500/50 text-amber-300'
                : 'bg-[#1d222b] border-white/10 text-slate-400 hover:text-slate-200'
            }`}
          >
            Click {transport.metronomeEnabled ? 'On' : 'Off'}
          </button>
        </div>

        {/* Digital Clock + Progress Scrubber + BPM */}
        <div className="flex items-center gap-3 flex-1 min-w-[260px] max-w-[520px]">
          <div className="bg-[#0a0c0f] border border-white/[0.08] rounded px-2.5 py-1 flex items-center gap-2.5 shrink-0">
            <span className="font-mono-tabular text-sm font-semibold text-amber-400">
              {String(transport.currentBar).padStart(2, '0')}:{transport.currentBeat}
            </span>
            <span className="text-white/15" aria-hidden="true">|</span>
            <span className="font-mono-tabular text-xs text-slate-300">
              {formatTime(transport.playheadSec)}
              <span className="text-slate-500"> / {formatTime(transport.totalDurationSec)}</span>
            </span>
          </div>

          {/* Seek / Progress bar */}
          <div className="flex-1 min-w-[80px]">
            <div
              role="slider"
              tabIndex={0}
              aria-label="Playback Progress"
              aria-valuemin={0}
              aria-valuemax={Math.round(transport.totalDurationSec * 10) / 10}
              aria-valuenow={Math.round(transport.playheadSec * 10) / 10}
              onClick={(e) => {
                if (transport.totalDurationSec <= 0) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                sequencer.seek(ratio * transport.totalDurationSec);
              }}
              className="h-2.5 bg-[#0a0c0f] border border-white/10 rounded-sm overflow-hidden cursor-pointer relative"
            >
              <div
                className="h-full bg-amber-500 transition-[width] duration-75"
                style={{ width: `${progressRatio * 100}%` }}
              />
            </div>
          </div>

          {/* BPM Control */}
          <div className="flex items-center gap-1.5 shrink-0">
            <label htmlFor="bpm-input" className="text-xs text-slate-400">
              BPM
            </label>
            <input
              id="bpm-input"
              type="number"
              min={40}
              max={240}
              value={transport.bpm}
              onChange={(e) => sequencer.setBpm(Number(e.target.value) || 120)}
              className="w-14 bg-[#0a0c0f] border border-white/10 rounded px-1.5 py-1 text-xs font-mono-tabular text-white text-center focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500"
            />
          </div>
        </div>

        {/* Quantize + Active Instrument Selector */}
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-slate-400">Quantize</span>
            <div className="flex items-center bg-[#0a0c0f] border border-white/10 rounded p-0.5">
              {(['off', '1/4', '1/8', '1/16'] as QuantizeGrid[]).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => sequencer.setQuantize(q)}
                  className={`px-2 py-1 text-xs font-mono-tabular rounded-xs transition-colors cursor-pointer ${
                    transport.quantize === q
                      ? 'bg-[#232934] text-amber-300 font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {q === 'off' ? 'Off' : q}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <label htmlFor="active-inst-select" className="text-xs text-slate-400 whitespace-nowrap">
              Track {primaryArmedTrack.channel + 1} Voice
            </label>
            <select
              id="active-inst-select"
              value={primaryArmedTrack.instrumentId}
              onChange={(e) => sequencer.setTrackInstrument(primaryArmedTrack.channel, e.target.value)}
              className="bg-[#181c23] border border-white/10 rounded px-2 py-1.5 text-xs text-white focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 cursor-pointer max-w-[190px] truncate"
            >
              {GM_INSTRUMENTS.map((inst) => (
                <option key={inst.id} value={inst.id}>
                  {inst.name} ({inst.category})
                </option>
              ))}
            </select>
            <span className="text-xs text-slate-400 whitespace-nowrap hidden xl:inline">
              {sfStatusText}
            </span>
          </div>
        </div>
      </section>

      {/* Subtle transient feedback bar */}
      {noticeText && (
        <div className="shrink-0 bg-[#181c24] border-b border-amber-500/30 px-5 py-1.5 text-xs text-amber-200 flex items-center justify-between">
          <span>{noticeText}</span>
          <button
            type="button"
            onClick={() => setNoticeText(null)}
            className="text-slate-400 hover:text-white text-xs cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 16-Track Sequencer Channel Rack */}
      <main className="flex-1 min-h-0 overflow-y-auto studio-scroll px-4 py-3">
        <div className="border border-white/[0.08] rounded-md bg-[#111419] overflow-hidden">
          {/* Rack Column Header */}
          <div className="grid grid-cols-[34px_minmax(112px,144px)_minmax(145px,188px)_76px_minmax(72px,96px)_minmax(120px,1fr)_52px_48px] items-center gap-2.5 px-3 py-2 bg-[#161a21] border-b border-white/[0.08] text-xs font-medium text-slate-400">
            <span>Ch</span>
            <span>Track &amp; Input</span>
            <span>SoundFont Instrument</span>
            <span>Mix</span>
            <span>Level</span>
            <span>Timeline Events</span>
            <span className="text-right">Notes</span>
            <span className="text-right">
              <button
                type="button"
                onClick={() => sequencer.clearAllTracks()}
                className="text-slate-400 hover:text-red-400 transition-colors cursor-pointer"
                title="Clear all 16 tracks"
              >
                Reset
              </button>
            </span>
          </div>

          {/* 16 Channel Rows */}
          <div className="divide-y divide-white/[0.05]">
            {tracks.map((track) => {
              const anySolo = tracks.some((t) => t.solo);
              const isAudible = !track.muted && (!anySolo || track.solo);

              return (
                <div
                  key={track.channel}
                  className={`grid grid-cols-[34px_minmax(112px,144px)_minmax(145px,188px)_76px_minmax(72px,96px)_minmax(120px,1fr)_52px_48px] items-center gap-2.5 px-3 h-10 transition-colors ${
                    track.armed
                      ? 'bg-amber-500/[0.07]'
                      : 'hover:bg-white/[0.025]'
                  }`}
                >
                  {/* Channel Number */}
                  <span className="font-mono-tabular text-xs text-slate-400">
                    {String(track.channel + 1).padStart(2, '0')}
                  </span>

                  {/* Track Name + Arm Toggle */}
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={(e) => sequencer.setTrackArmed(track.channel, !e.shiftKey)}
                      title="Arm track for MIDI/QWERTY input (Shift+Click for multi-arm)"
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold border transition-colors shrink-0 cursor-pointer ${
                        track.armed
                          ? 'bg-amber-500 text-zinc-950 border-amber-400'
                          : 'bg-[#191d25] text-slate-400 border-white/10 hover:text-white'
                      }`}
                    >
                      Arm
                    </button>
                    <span className="text-xs font-medium text-slate-200 truncate" title={track.name}>
                      {track.name}
                    </span>
                  </div>

                  {/* SoundFont Instrument Dropdown */}
                  <select
                    aria-label={`Track ${track.channel + 1} Instrument`}
                    value={track.instrumentId}
                    onChange={(e) => sequencer.setTrackInstrument(track.channel, e.target.value)}
                    className="bg-[#181c23] border border-white/10 rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 truncate cursor-pointer min-w-0"
                  >
                    {GM_INSTRUMENTS.map((inst) => (
                      <option key={inst.id} value={inst.id}>
                        {inst.name}
                      </option>
                    ))}
                  </select>

                  {/* Mute / Solo */}
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => sequencer.toggleTrackMute(track.channel)}
                      aria-pressed={track.muted}
                      title="Mute track"
                      className={`w-8 py-1 rounded text-[11px] font-semibold border transition-colors cursor-pointer ${
                        track.muted
                          ? 'bg-red-500/20 border-red-500/50 text-red-300'
                          : 'bg-[#191d25] border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      M
                    </button>
                    <button
                      type="button"
                      onClick={() => sequencer.toggleTrackSolo(track.channel)}
                      aria-pressed={track.solo}
                      title="Solo track"
                      className={`w-8 py-1 rounded text-[11px] font-semibold border transition-colors cursor-pointer ${
                        track.solo
                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                          : 'bg-[#191d25] border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      S
                    </button>
                  </div>

                  {/* Volume Slider */}
                  <div className="flex items-center gap-1.5 min-w-0">
                    {track.muted ? (
                      <VolumeX className="w-3.5 h-3.5 text-red-400 shrink-0" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    )}
                    <input
                      type="range"
                      aria-label={`Track ${track.channel + 1} Volume`}
                      min={0}
                      max={1}
                      step={0.01}
                      value={track.volume}
                      onChange={(e) => sequencer.setTrackVolume(track.channel, parseFloat(e.target.value))}
                      className="studio-slider w-full min-w-0"
                    />
                  </div>

                  {/* Full-fidelity Canvas Note Timeline Strip */}
                  <div className="min-w-0">
                    <TrackTimelineCanvas
                      notes={track.notes}
                      totalRefDurationSec={transport.referenceDurationSec}
                      playheadRatio={progressRatio}
                      hasSongDuration={transport.totalDurationSec > 0}
                      audible={isAudible}
                      onSeekRatio={(ratio) => sequencer.seek(ratio * transport.totalDurationSec)}
                    />
                  </div>

                  {/* Note Count */}
                  <span className="font-mono-tabular text-xs text-slate-400 text-right">
                    {track.notes.length}
                  </span>

                  {/* Clear Track */}
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => sequencer.clearTrack(track.channel)}
                      disabled={track.notes.length === 0}
                      aria-label={`Clear Track ${track.channel + 1}`}
                      className="p-1 text-slate-500 hover:text-red-400 disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </main>

      {/* Bottom Interactive 3-Octave Piano Dock */}
      <footer className="shrink-0 border-t border-white/[0.08] bg-[#111419] px-4 pt-2.5 pb-3">
        {/* Keyboard Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2.5 text-xs">
          <div className="flex items-center gap-3 text-slate-300">
            <span className="font-medium text-white">
              Track {primaryArmedTrack.channel + 1} · {activeInstrument.name}
            </span>
            <span className="text-slate-500" aria-hidden="true">·</span>
            <span className="font-mono-tabular text-slate-400">
              {activeVoiceCount} / 24 voices
            </span>
            <span className="text-slate-500 hidden md:inline" aria-hidden="true">·</span>
            <span className="text-slate-400 hidden md:inline">
              QWERTY: Z–M white, S D G H J black, [ / ] octave
            </span>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1 bg-[#181c23] border border-white/10 rounded px-1.5 py-0.5">
              <button
                type="button"
                aria-label="Octave Down"
                onClick={() => {
                  const next = midiRef.current?.setBaseOctave(baseOctave - 1) ?? Math.max(1, baseOctave - 1);
                  setBaseOctave(next);
                }}
                className="p-1 text-slate-300 hover:text-white cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="font-mono-tabular text-xs text-amber-300 px-1.5">
                Octave C{baseOctave}
              </span>
              <button
                type="button"
                aria-label="Octave Up"
                onClick={() => {
                  const next = midiRef.current?.setBaseOctave(baseOctave + 1) ?? Math.min(7, baseOctave + 1);
                  setBaseOctave(next);
                }}
                className="p-1 text-slate-300 hover:text-white cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                midiRef.current?.releaseAllQwerty();
                audio.panic();
              }}
              className="px-2.5 py-1 text-xs text-slate-300 hover:text-white bg-[#181c23] hover:bg-[#20252e] border border-white/10 rounded transition-colors cursor-pointer"
            >
              All Notes Off
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200 cursor-pointer md:hidden"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              Open .MID
            </button>
          </div>
        </div>

        {/* 3-Octave Interactive Piano Keyboard */}
        <div
          className="relative h-36 w-full bg-[#090b0e] border border-white/10 rounded overflow-hidden touch-none"
          role="group"
          aria-label="Interactive 3-Octave Piano Keyboard"
        >
          {/* White keys layer */}
          <div className="flex h-full w-full">
            {pianoRange.keys
              .filter((k) => !k.isBlack)
              .map((key) => {
                const isActive = activeVisualNotes.has(key.midi);
                const qwertyHint = qwertyHintByMidi.get(key.midi);
                const isC = key.midi % 12 === 0;
                return (
                  <button
                    key={key.midi}
                    type="button"
                    aria-label={key.noteName}
                    onPointerDown={(e) => handlePianoPointerDown(key.midi, e)}
                    onPointerEnter={() => handlePianoPointerEnter(key.midi)}
                    className={`relative flex-1 h-full border-r border-zinc-400/40 last:border-r-0 flex flex-col justify-end items-center pb-2 transition-colors duration-75 cursor-pointer ${
                      isActive
                        ? 'bg-amber-300 text-zinc-950 shadow-inner'
                        : 'bg-zinc-100 hover:bg-white text-zinc-600'
                    }`}
                  >
                    {qwertyHint && (
                      <span
                        className={`font-mono-tabular text-[11px] font-semibold mb-1 ${
                          isActive ? 'text-zinc-950' : 'text-amber-700'
                        }`}
                      >
                        {qwertyHint}
                      </span>
                    )}
                    {isC && (
                      <span className="font-mono-tabular text-[10px] font-medium opacity-75">
                        {key.noteName}
                      </span>
                    )}
                  </button>
                );
              })}
          </div>

          {/* Black keys layer */}
          {pianoRange.keys
            .filter((k) => k.isBlack)
            .map((key) => {
              const isActive = activeVisualNotes.has(key.midi);
              const qwertyHint = qwertyHintByMidi.get(key.midi);
              const whiteWidthPct = 100 / pianoRange.whiteCount;
              const blackWidthPct = whiteWidthPct * 0.62;
              const leftPct = (key.whiteIndex + 0.69) * whiteWidthPct;

              return (
                <button
                  key={key.midi}
                  type="button"
                  aria-label={key.noteName}
                  onPointerDown={(e) => handlePianoPointerDown(key.midi, e)}
                  onPointerEnter={() => handlePianoPointerEnter(key.midi)}
                  style={{ left: `${leftPct}%`, width: `${blackWidthPct}%` }}
                  className={`absolute top-0 h-[62%] z-10 rounded-b-sm border border-black/80 flex flex-col justify-end items-center pb-2 transition-colors duration-75 cursor-pointer ${
                    isActive
                      ? 'bg-amber-500 text-zinc-950'
                      : 'bg-[#1b1f27] hover:bg-[#262b36] text-slate-300'
                  }`}
                >
                  {qwertyHint && (
                    <span
                      className={`font-mono-tabular text-[10px] font-semibold ${
                        isActive ? 'text-zinc-950' : 'text-amber-400'
                      }`}
                    >
                      {qwertyHint}
                    </span>
                  )}
                </button>
              );
            })}
        </div>
      </footer>
    </div>
  );
}
