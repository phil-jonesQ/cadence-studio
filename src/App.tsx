import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Circle,
  Clipboard,
  Copy,
  CopyPlus,
  Download,
  FileAudio,
  FolderOpen,
  Play,
  Plus,
  Repeat,
  Square,
  Trash2,
  Undo2,
  Upload,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { isTauri } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import {
  GM_INSTRUMENTS,
  midiToNoteName,
} from './audio';
import { QWERTY_KEY_MAP } from './midi';
import {
  getInstrumentById,
} from './sequencer';
import type {
  AudioBackend,
  AudioEngineStatus,
  MidiDeviceInfo,
  MidiInputBackend,
  QuantizeGrid,
  SectionClipboard,
  SequencerBackend,
  SoundFontStatus,
  StudioBackend,
  TrackState,
  TransportSnapshot,
} from './engine/contracts';
import { installDesktopKeyboardGuards } from './engine/desktop-guards';
import { WebStudioBackend } from './engine/web-backend';
import { TauriRustBackend } from './engine/tauri-backend';
import PianoRollEditor from './PianoRollEditor';
import { version as appVersion } from '../package.json';

type WorkspaceView = 'rack' | 'split' | 'editor';
interface RackSelection {
  startBeats: number;
  endBeats: number;
  channels: number[];
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
  excludeAcceptAllOption?: boolean;
}

interface WritableFileStreamLike {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
}

interface FileSystemFileHandleLike {
  name: string;
  createWritable: () => Promise<WritableFileStreamLike>;
}

type ShowSaveFilePickerFn = (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandleLike>;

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
  refSecToBeats: (sec: number) => number;
  pxPerBeat: number;
  contentWidth: number;
  viewportWidth: number;
  scrollLeft: number;
  playheadBeats: number;
  songEndBeats: number;
  audible: boolean;
  sectionRange: { startBeats: number; endBeats: number } | null;
  highlightSection: boolean;
}

function TrackTimelineCanvas({
  notes,
  refSecToBeats,
  pxPerBeat,
  contentWidth,
  viewportWidth,
  scrollLeft,
  playheadBeats,
  songEndBeats,
  audible,
  sectionRange,
  highlightSection,
}: TrackTimelineCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewW = Math.max(40, Math.floor(viewportWidth));
  const rowH = 24;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.floor(viewW * dpr);
    const targetH = Math.floor(rowH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewW, rowH);

    // Shade empty extended bars beyond current song end
    if (songEndBeats > 0) {
      const songEndX = songEndBeats * pxPerBeat - scrollLeft;
      if (songEndX < viewW) {
        const startX = Math.max(0, songEndX);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.02)';
        ctx.fillRect(startX, 0, viewW - startX, rowH);
      }
    }

    // Selected section band
    if (sectionRange && highlightSection) {
      const sx1 = sectionRange.startBeats * pxPerBeat - scrollLeft;
      const sx2 = sectionRange.endBeats * pxPerBeat - scrollLeft;
      if (sx2 > 0 && sx1 < viewW) {
        const left = Math.max(0, sx1);
        const right = Math.min(viewW, sx2);
        ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
        ctx.fillRect(left, 0, right - left, rowH);
        ctx.fillStyle = 'rgba(251, 191, 36, 0.75)';
        if (sx1 >= 0 && sx1 <= viewW) ctx.fillRect(sx1, 0, 1, rowH);
        if (sx2 >= 0 && sx2 <= viewW) ctx.fillRect(sx2 - 1, 0, 1, rowH);
      }
    }

    // Beat & bar grid lines (thin out sub-divisions when zoomed far out for long songs)
    const firstBeat = Math.max(0, Math.floor(scrollLeft / pxPerBeat));
    const lastBeat = Math.ceil((scrollLeft + viewW) / pxPerBeat);
    const barStep = pxPerBeat < 3.2 ? 16 : pxPerBeat < 6 ? 8 : 4;
    for (let b = firstBeat; b <= lastBeat; b++) {
      const isBar = b % 4 === 0;
      if (!isBar && pxPerBeat < 24) continue;
      if (isBar && b % barStep !== 0) continue;
      const gx = b * pxPerBeat - scrollLeft;
      if (gx < 0 || gx > viewW) continue;
      ctx.fillStyle = isBar ? 'rgba(255, 255, 255, 0.09)' : 'rgba(255, 255, 255, 0.03)';
      ctx.fillRect(gx, 0, 1, rowH);
    }

    // MIDI notes within visible window
    if (notes.length > 0) {
      const visStartBeat = scrollLeft / pxPerBeat;
      const visEndBeat = (scrollLeft + viewW) / pxPerBeat;
      ctx.fillStyle = audible ? 'rgba(245, 158, 11, 0.88)' : 'rgba(148, 163, 184, 0.35)';
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        const sb = refSecToBeats(n.startTime);
        const db = refSecToBeats(n.duration);
        if (sb + db < visStartBeat || sb > visEndBeat) continue;
        const x = sb * pxPerBeat - scrollLeft;
        const w = Math.max(2, db * pxPerBeat);
        const normPitch = Math.max(0.08, Math.min(0.84, (96 - n.note) / 60));
        const y = normPitch * (rowH - 4) + 1;
        ctx.fillRect(x, y, w, 2.5);
      }
    }

    // Playhead vertical line
    const px = playheadBeats * pxPerBeat - scrollLeft;
    if (px >= -1 && px <= viewW + 1) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.84)';
      ctx.fillRect(px, 0, 1.5, rowH);
    }
  }, [
    notes,
    refSecToBeats,
    pxPerBeat,
    viewW,
    scrollLeft,
    playheadBeats,
    songEndBeats,
    audible,
    sectionRange,
    highlightSection,
  ]);

  return (
    <div
      style={{ width: contentWidth, height: rowH }}
      className="relative bg-[#0a0c0f] border-y border-white/[0.04] rounded-xs overflow-hidden"
    >
      <canvas
        ref={canvasRef}
        style={{ left: scrollLeft, width: viewW, height: rowH }}
        className="absolute top-0 pointer-events-none block"
      />
    </div>
  );
}

interface TrackNameInputProps {
  channel: number;
  value: string;
  onCommit: (nextName: string) => void;
}

function TrackNameInput({ channel, value, onCommit }: TrackNameInputProps) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(value);
    }
  }, [value, focused]);

  return (
    <input
      type="text"
      aria-label={`Track ${channel + 1} Name`}
      title={`${value} (click to rename)`}
      maxLength={28}
      value={focused ? draft : value}
      onFocus={(e) => {
        setDraft(value);
        setFocused(true);
        e.currentTarget.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        onCommit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setDraft(value);
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
      className="min-w-0 w-full bg-transparent hover:bg-white/[0.04] focus:bg-[#0a0c0f] border border-transparent hover:border-white/10 focus:border-amber-500/70 rounded px-1.5 py-0.5 text-xs font-medium text-slate-200 focus:text-white focus:outline-none truncate select-text cursor-text transition-colors"
    />
  );
}

interface ProjectNameInputProps {
  value: string;
  onCommit: (nextName: string) => void;
}

function ProjectNameInput({ value, onCommit }: ProjectNameInputProps) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(value);
    }
  }, [value, focused]);

  return (
    <input
      type="text"
      aria-label="Project Title"
      title={`${value} (click to rename project)`}
      maxLength={64}
      value={focused ? draft : value}
      onFocus={(e) => {
        setDraft(value);
        setFocused(true);
        e.currentTarget.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        onCommit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setDraft(value);
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
      className="min-w-0 w-36 sm:w-44 bg-transparent hover:bg-white/[0.04] focus:bg-[#0a0c0f] border border-transparent hover:border-white/10 focus:border-amber-500/70 rounded px-1.5 py-0.5 text-xs font-medium text-slate-300 focus:text-white focus:outline-none truncate select-text cursor-text transition-colors"
    />
  );
}

export default function App() {
  const backendRef = useRef<StudioBackend | null>(null);
  const midiRef = useRef<MidiInputBackend | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const exportInputRef = useRef<HTMLInputElement | null>(null);
  const scopeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rackTimelineScrollRef = useRef<HTMLDivElement | null>(null);
  const rackRulerViewportRef = useRef<HTMLDivElement | null>(null);
  const prevRackPlayheadRef = useRef<number>(0);
  const pointerPressedNoteRef = useRef<number | null>(null);
  const isPointerDownRef = useRef(false);

  if (!backendRef.current) {
    backendRef.current = isTauri() ? new TauriRustBackend() : new WebStudioBackend();
  }
  const backend = backendRef.current;
  const audio: AudioBackend = backend.audio;
  const sequencer: SequencerBackend = backend.sequencer;
  const isDesktopApp = isTauri();

  const [tracks, setTracks] = useState<TrackState[]>(() => [...sequencer.getTracks()]);
  const [transport, setTransport] = useState<TransportSnapshot>(() => sequencer.getTransport());
  const [activeVisualNotes, setActiveVisualNotes] = useState<Set<number>>(() => new Set());
  const [baseOctave, setBaseOctave] = useState<number>(4);
  const [midiDevices, setMidiDevices] = useState<MidiDeviceInfo[]>([]);
  const [midiSupported, setMidiSupported] = useState<boolean>(true);
  const [selectedMidiDeviceId, setSelectedMidiDeviceId] = useState<string | 'all'>('all');
  const [masterVolume, setMasterVolume] = useState<number>(0.85);
  const [activeVoiceCount, setActiveVoiceCount] = useState<number>(0);
  const [engineStatus, setEngineStatus] = useState<AudioEngineStatus>(() => audio.getEngineStatus());
  const [sfTick, setSfTick] = useState<number>(0);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState<boolean>(false);
  const [exportNameDraft, setExportNameDraft] = useState<string>('');
  const [isSavingExport, setIsSavingExport] = useState<boolean>(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('rack');
  const [editingChannel, setEditingChannel] = useState<number>(0);

  // Rack arrangement timeline state
  const [rackViewportWidth, setRackViewportWidth] = useState<number>(460);
  const [rackScrollLeft, setRackScrollLeft] = useState<number>(0);
  const [rackZoomFit, setRackZoomFit] = useState<boolean>(true);
  const [rackCustomPxPerBeat, setRackCustomPxPerBeat] = useState<number>(28);
  const [rackSelection, setRackSelection] = useState<RackSelection | null>(null);
  const [rackMarquee, setRackMarquee] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [sectionClipboard, setSectionClipboard] = useState<SectionClipboard | null>(null);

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
      setEngineStatus(audio.getEngineStatus());
    });
    const unsubErrors = backend.subscribeErrors(showNotice);

    const manager = backend.createMidiInputBackend({
      onNoteOn: (note, velocity, source, midiChannel, nativeRouted) => {
        sequencer.handleLiveNoteOn(
          note,
          velocity,
          source === 'midi' ? midiChannel : undefined,
          nativeRouted
        );
        setActiveVoiceCount(audio.getActiveVoiceCount());
      },
      onNoteOff: (note, source, midiChannel, nativeRouted) => {
        sequencer.handleLiveNoteOff(
          note,
          source === 'midi' ? midiChannel : undefined,
          nativeRouted
        );
        setActiveVoiceCount(audio.getActiveVoiceCount());
      },
      onOctaveChange: (oct) => setBaseOctave(oct),
      onDevicesChange: (devices, supported) => {
        setMidiDevices(devices);
        setMidiSupported(supported);
      },
      onError: showNotice,
    });
    midiRef.current = manager;
    void manager.init();

    const savedSoundFontPath = isDesktopApp
      ? window.localStorage.getItem('cadence.lastSoundFontPath') ?? undefined
      : undefined;
    void backend
      .initialize(savedSoundFontPath)
      .then(() =>
        audio.preloadInstrument(getInstrumentById(sequencer.getPrimaryArmedTrack().instrumentId))
      )
      .catch((error: unknown) => {
        showNotice(
          `Could not initialize audio: ${error instanceof Error ? error.message : String(error)}`
        );
      });

    return () => {
      unsubSeq();
      unsubVis();
      unsubSf();
      unsubErrors();
      manager.destroy();
      sequencer.stop(true);
    };
  }, [audio, backend, isDesktopApp, sequencer, showNotice]);

  useEffect(() => installDesktopKeyboardGuards(), []);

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

  const showQwertyLabels = midiDevices.length === 0;

  const qwertyHintByMidi = useMemo(() => {
    const map = new Map<number, string>();
    if (!showQwertyLabels) return map;
    for (const entry of QWERTY_KEY_MAP) {
      const midi = (baseOctave + 1) * 12 + entry.offset;
      map.set(midi, entry.label);
    }
    return map;
  }, [baseOctave, showQwertyLabels]);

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
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const result = await sequencer.importMidiFile(file.name, bytes);
      showNotice(`Loaded "${result.name}" · ${result.trackCount} active tracks · ${result.noteCount} notes`);
    } catch (error) {
      showNotice(
        `Could not parse the selected MIDI file: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  const handleLoadSoundFont = async () => {
    try {
      const selectedPath = await openDialog({
        title: 'Load SoundFont 2',
        multiple: false,
        filters: [{ name: 'SoundFont 2', extensions: ['sf2'] }],
      });
      if (typeof selectedPath !== 'string') return;
      const soundFontName = await audio.loadSoundFont(selectedPath);
      window.localStorage.setItem('cadence.lastSoundFontPath', selectedPath);
      showNotice(`Loaded SoundFont "${soundFontName}".`);
    } catch (error) {
      showNotice(`Could not load .sf2: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleExportMidi = () => {
    const totalNotes = tracks.reduce((acc, t) => acc + t.notes.length, 0);
    if (totalNotes === 0) {
      showNotice('Record notes or load a MIDI sequence before exporting.');
      return;
    }
    setExportNameDraft(transport.projectName || 'Untitled Session');
    setIsExportModalOpen(true);
  };

  useEffect(() => {
    if (!isExportModalOpen) return;
    const raf = window.requestAnimationFrame(() => {
      exportInputRef.current?.focus();
      exportInputRef.current?.select();
    });
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsExportModalOpen(false);
      }
    };
    window.addEventListener('keydown', onEsc);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onEsc);
    };
  }, [isExportModalOpen]);

  const sanitizeMidiFileStem = (raw: string): string => {
    const withoutExt = raw.trim().replace(/\.(mid|midi)$/i, '').trim();
    const cleaned = withoutExt
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^\.+|\.+$/g, '')
      .trim();
    return cleaned || `cadence-session-${transport.bpm}bpm`;
  };

  const isCrossOriginFrame = (() => {
    try {
      return window.self !== window.top && !window.top?.location.origin;
    } catch {
      return true;
    }
  })();

  const supportsSavePicker =
    !isCrossOriginFrame &&
    typeof (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker ===
      'function';

  const triggerFallbackDownload = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const createMidiExportBlob = async (title: string): Promise<Blob> => {
    const bytes = await sequencer.exportMidiData(title);
    return new Blob([Uint8Array.from(bytes).buffer], { type: 'audio/midi' });
  };

  const confirmExportMidi = async (rawName: string) => {
    if (isSavingExport) return;
    const totalNotes = tracks.reduce((acc, t) => acc + t.notes.length, 0);
    if (totalNotes === 0) {
      setIsExportModalOpen(false);
      showNotice('Record notes or load a MIDI sequence before exporting.');
      return;
    }

    const cleanStem = sanitizeMidiFileStem(rawName);
    const suggestedFileName = `${cleanStem}.mid`;
    const pickerFn = (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn })
      .showSaveFilePicker;

    setIsSavingExport(true);
    try {
      if (typeof pickerFn === 'function') {
        try {
          const fileHandle = await pickerFn({
            suggestedName: suggestedFileName,
            types: [
              {
                description: 'Standard MIDI File (.mid)',
                accept: { 'audio/midi': ['.mid', '.midi'] },
              },
            ],
          });
          const chosenTitle =
            fileHandle.name.replace(/\.(mid|midi)$/i, '').trim() || cleanStem;
          sequencer.setProjectName(chosenTitle);
          const blob = await createMidiExportBlob(chosenTitle);
          const writable = await fileHandle.createWritable();
          await writable.write(blob);
          await writable.close();
          setIsExportModalOpen(false);
          showNotice(
            `Saved "${fileHandle.name}" to your chosen location (${totalNotes} notes at ${transport.bpm} BPM).`
          );
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            return;
          }
          // Fall back to standard browser download when blocked (e.g. embedded preview iframe)
          const displayTitle =
            rawName.trim().replace(/\.(mid|midi)$/i, '').trim() || cleanStem;
          sequencer.setProjectName(displayTitle);
          const blob = await createMidiExportBlob(displayTitle);
          triggerFallbackDownload(blob, suggestedFileName);
          setIsExportModalOpen(false);
          const blockedInFrame = err instanceof DOMException && err.name === 'SecurityError';
          showNotice(
            blockedInFrame
              ? `Downloaded "${suggestedFileName}" to Downloads (folder picker requires opening outside the preview frame or enabling browser "Ask where to save").`
              : `Saved "${suggestedFileName}" (${totalNotes} notes at ${transport.bpm} BPM).`
          );
          return;
        }
      }

      const displayTitle =
        rawName.trim().replace(/\.(mid|midi)$/i, '').trim() || cleanStem;
      sequencer.setProjectName(displayTitle);
      const blob = await createMidiExportBlob(displayTitle);
      triggerFallbackDownload(blob, suggestedFileName);
      setIsExportModalOpen(false);
      showNotice(`Saved "${suggestedFileName}" (${totalNotes} notes at ${transport.bpm} BPM).`);
    } finally {
      setIsSavingExport(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleImportFile(file);
  };

  // Track Rack Timeline viewport width for crisp Fit & zoom rendering
  useEffect(() => {
    const el = rackTimelineScrollRef.current;
    if (!el || workspaceView === 'editor') return;
    const measure = () => {
      const w = Math.max(180, Math.floor(el.clientWidth));
      setRackViewportWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, [workspaceView]);

  const playheadBeats = (transport.playheadSec * transport.bpm) / 60;
  const arrangementBeats = Math.max(
    16,
    transport.arrangementBars * 4,
    transport.isRecording ? Math.ceil((playheadBeats + 4) / 4) * 4 : 0
  );
  const songEndBeats = sequencer.refSecToBeats(transport.referenceDurationSec);

  const rackPxPerBeat = useMemo(() => {
    if (rackZoomFit) {
      return Math.max(1.2, rackViewportWidth / arrangementBeats);
    }
    return rackCustomPxPerBeat;
  }, [rackZoomFit, rackViewportWidth, arrangementBeats, rackCustomPxPerBeat]);

  const rackContentWidth = Math.max(
    rackViewportWidth,
    Math.round(arrangementBeats * rackPxPerBeat)
  );

  // Follow playhead horizontally in Rack Mode during playback, recording, loop, or seek/stop
  useEffect(() => {
    const prevBeats = prevRackPlayheadRef.current;
    prevRackPlayheadRef.current = playheadBeats;
    if (workspaceView === 'editor') return;

    const el = rackTimelineScrollRef.current;
    if (!el) return;

    const viewW = el.clientWidth;
    const maxScroll = Math.max(0, el.scrollWidth - viewW);
    if (maxScroll <= 0) return;

    const playheadX = playheadBeats * rackPxPerBeat;
    const curLeft = el.scrollLeft;
    const playheadMoved = Math.abs(playheadBeats - prevBeats) > 0.0001;

    let targetScroll: number | null = null;
    if (transport.isPlaying) {
      if (playheadX > curLeft + viewW - 36 || playheadX < curLeft) {
        targetScroll = Math.min(
          maxScroll,
          Math.max(0, Math.round(playheadX - Math.min(72, viewW * 0.14)))
        );
      }
    } else if (playheadBeats === 0 && prevBeats > 0 && curLeft > 0) {
      targetScroll = 0;
    } else if (playheadMoved && (playheadX > curLeft + viewW - 24 || playheadX < curLeft)) {
      targetScroll = Math.min(
        maxScroll,
        Math.max(0, Math.round(playheadX - Math.min(72, viewW * 0.14)))
      );
    }

    if (targetScroll !== null && targetScroll !== curLeft) {
      el.scrollLeft = targetScroll;
      if (rackRulerViewportRef.current) {
        rackRulerViewportRef.current.scrollLeft = targetScroll;
      }
      setRackScrollLeft(targetScroll);
    }
  }, [workspaceView, transport.isPlaying, playheadBeats, rackPxPerBeat, rackContentWidth]);

  const rackBars = useMemo(() => {
    const count = Math.ceil(arrangementBeats / 4);
    return Array.from({ length: count }, (_, i) => i);
  }, [arrangementBeats]);

  const formatSelectionLabel = useCallback((sel: RackSelection) => {
    const startBar = Math.floor(sel.startBeats / 4) + 1;
    const endBar = Math.max(startBar, Math.ceil(sel.endBeats / 4));
    const barText = startBar === endBar ? `Bar ${startBar}` : `Bars ${startBar}–${endBar}`;
    const sorted = [...sel.channels].sort((a, b) => a - b);
    let chText = 'All Tracks';
    if (sorted.length === 1) {
      chText = tracks[sorted[0]]?.name ?? `Track ${sorted[0] + 1}`;
    } else if (sorted.length < tracks.length) {
      const first = sorted[0] + 1;
      const last = sorted[sorted.length - 1] + 1;
      chText = `Ch ${first}–${last}`;
    }
    return `${barText} · ${chText}`;
  }, [tracks]);

  const handleRackCopySection = useCallback(() => {
    if (!rackSelection) {
      showNotice('Drag over tracks (or the Bar Ruler) to select a section first.');
      return;
    }
    const clip = sequencer.copySection(
      rackSelection.startBeats,
      rackSelection.endBeats,
      rackSelection.channels
    );
    if (clip.items.length === 0) {
      showNotice(`No notes found in ${formatSelectionLabel(rackSelection)}.`);
      return;
    }
    setSectionClipboard(clip);
    showNotice(
      `Copied ${formatSelectionLabel(rackSelection)} (${clip.items.length} notes). Click timeline to set position & press Paste.`
    );
  }, [rackSelection, sequencer, formatSelectionLabel, showNotice]);

  const handleRackPasteSection = useCallback(() => {
    if (!sectionClipboard || sectionClipboard.items.length === 0) {
      showNotice('Nothing copied yet. Drag to select a section and press Copy first.');
      return;
    }
    const targetBeat = Math.max(0, Math.round(playheadBeats));
    const targetCh = sectionClipboard.allTracks
      ? undefined
      : sectionClipboard.sourceChannel;
    const count = sequencer.pasteSection(sectionClipboard, targetBeat, targetCh);
    const nextBeat = targetBeat + sectionClipboard.spanBeats;
    const pastedChannels = Array.from(
      new Set(
        sectionClipboard.allTracks
          ? sectionClipboard.items.map((i) => i.channel)
          : [targetCh ?? sectionClipboard.sourceChannel]
      )
    );
    sequencer.seekBeats(nextBeat);
    setRackSelection({
      startBeats: targetBeat,
      endBeats: nextBeat,
      channels: pastedChannels,
    });
    const targetBar = Math.floor(targetBeat / 4) + 1;
    const nextBar = Math.floor(nextBeat / 4) + 1;
    showNotice(
      `Pasted ${count} notes at Bar ${targetBar}. Playhead moved to Bar ${nextBar}.`
    );
  }, [sectionClipboard, playheadBeats, sequencer, showNotice]);

  const handleRackDuplicateSection = useCallback(() => {
    if (!rackSelection) {
      showNotice('Drag over tracks (or the Bar Ruler) to select a section first.');
      return;
    }
    const res = sequencer.duplicateSection(
      rackSelection.startBeats,
      rackSelection.endBeats,
      rackSelection.channels
    );
    if (res.pasted === 0) {
      showNotice(`No notes in ${formatSelectionLabel(rackSelection)} to duplicate.`);
      return;
    }
    const nextSel: RackSelection = {
      startBeats: res.nextStartBeats,
      endBeats: res.nextEndBeats,
      channels: rackSelection.channels,
    };
    setRackSelection(nextSel);
    sequencer.seekBeats(res.nextEndBeats);
    showNotice(
      `Duplicated into ${formatSelectionLabel(nextSel)} (${res.pasted} notes).`
    );
  }, [rackSelection, sequencer, formatSelectionLabel, showNotice]);

  const handleRackClearSection = useCallback(() => {
    if (!rackSelection) {
      showNotice('Select a section first to clear.');
      return;
    }
    const removed = sequencer.clearSection(
      rackSelection.startBeats,
      rackSelection.endBeats,
      rackSelection.channels
    );
    if (removed > 0) {
      showNotice(`Cleared ${removed} notes from ${formatSelectionLabel(rackSelection)}.`);
    } else {
      showNotice(`No notes to clear in ${formatSelectionLabel(rackSelection)}.`);
    }
  }, [rackSelection, sequencer, formatSelectionLabel, showNotice]);

  const handleAddFourBars = useCallback(() => {
    const nextBars = sequencer.addArrangementBars(4);
    showNotice(`Added 4 empty bars (song length: ${nextBars} bars).`);
    window.requestAnimationFrame(() => {
      const el = rackTimelineScrollRef.current;
      if (el) {
        el.scrollLeft = el.scrollWidth;
        setRackScrollLeft(el.scrollLeft);
        if (rackRulerViewportRef.current) {
          rackRulerViewportRef.current.scrollLeft = el.scrollLeft;
        }
      }
    });
  }, [sequencer, showNotice]);

  const stepRackZoom = (current: number, factor: number) => {
    const next = current * factor;
    return Math.max(2, Math.min(112, Number(next.toFixed(2))));
  };

  const startRackTimelineInteraction = (
    e: React.PointerEvent<HTMLDivElement>,
    isBarRuler: boolean
  ) => {
    if (e.button !== 0) return;
    const contentEl = e.currentTarget;
    const startRect = contentEl.getBoundingClientRect();
    const rowH = 40;
    const maxY = tracks.length * rowH - 1;
    const startX = Math.max(0, Math.min(rackContentWidth, e.clientX - startRect.left));
    const startY = Math.max(0, Math.min(maxY, e.clientY - startRect.top));
    const maxBarIdx = Math.max(0, Math.ceil(arrangementBeats / 4) - 1);
    let dragged = false;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    let rafId = 0;

    const updateSelectionFromDrag = (clientX: number, clientY: number) => {
      const liveRect = contentEl.getBoundingClientRect();
      const curX = Math.max(0, Math.min(rackContentWidth, clientX - liveRect.left));
      const curY = Math.max(0, Math.min(maxY, clientY - liveRect.top));
      const minX = Math.min(startX, curX);
      const maxX = Math.max(startX, curX);
      const startBeat = minX / rackPxPerBeat;
      const endBeat = Math.max(startBeat + 0.01, maxX / rackPxPerBeat);
      const startBar = Math.max(0, Math.floor(startBeat / 4));
      const endBar = Math.min(maxBarIdx, Math.floor(endBeat / 4));

      let channels: number[];
      if (isBarRuler) {
        channels = tracks.map((t) => t.channel);
      } else {
        const minY = Math.min(startY, curY);
        const maxSelY = Math.max(startY, curY);
        const firstTrack = Math.max(0, Math.floor(minY / rowH));
        const lastTrack = Math.min(tracks.length - 1, Math.floor(maxSelY / rowH));
        channels = [];
        for (let ch = firstTrack; ch <= lastTrack; ch++) {
          channels.push(ch);
        }
        setRackMarquee({
          left: minX,
          top: minY,
          width: Math.max(2, maxX - minX),
          height: Math.max(2, maxSelY - minY),
        });
      }

      setRackSelection({
        startBeats: startBar * 4,
        endBeats: (endBar + 1) * 4,
        channels,
      });
    };

    const tickAutoScroll = () => {
      rafId = 0;
      if (!dragged) return;

      const hScrollEl = rackTimelineScrollRef.current;
      const hVpEl = isBarRuler ? rackRulerViewportRef.current : hScrollEl;
      const vScrollEl = hScrollEl?.parentElement ?? null;
      let scrolled = false;

      if (hScrollEl && hVpEl) {
        const hRect = hVpEl.getBoundingClientRect();
        let dx = 0;
        if (lastClientX > hRect.right - 26) {
          dx = Math.min(30, 5 + (lastClientX - (hRect.right - 26)) * 0.45);
        } else if (lastClientX < hRect.left + 26) {
          dx = -Math.min(30, 5 + (hRect.left + 26 - lastClientX) * 0.45);
        }
        if (dx !== 0) {
          const prev = hScrollEl.scrollLeft;
          const next = Math.max(0, Math.min(hScrollEl.scrollWidth - hScrollEl.clientWidth, prev + dx));
          if (next !== prev) {
            hScrollEl.scrollLeft = next;
            if (rackRulerViewportRef.current) {
              rackRulerViewportRef.current.scrollLeft = next;
            }
            setRackScrollLeft(next);
            scrolled = true;
          }
        }
      }

      if (!isBarRuler && vScrollEl) {
        const vRect = vScrollEl.getBoundingClientRect();
        let dy = 0;
        if (lastClientY > vRect.bottom - 20) {
          dy = Math.min(18, 4 + (lastClientY - (vRect.bottom - 20)) * 0.35);
        } else if (lastClientY < vRect.top + 20) {
          dy = -Math.min(18, 4 + (vRect.top + 20 - lastClientY) * 0.35);
        }
        if (dy !== 0) {
          const prevY = vScrollEl.scrollTop;
          const nextY = Math.max(0, Math.min(vScrollEl.scrollHeight - vScrollEl.clientHeight, prevY + dy));
          if (nextY !== prevY) {
            vScrollEl.scrollTop = nextY;
            scrolled = true;
          }
        }
      }

      if (scrolled) {
        updateSelectionFromDrag(lastClientX, lastClientY);
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const onMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const liveRect = contentEl.getBoundingClientRect();
      const curX = Math.max(0, Math.min(rackContentWidth, ev.clientX - liveRect.left));
      const curY = Math.max(0, Math.min(maxY, ev.clientY - liveRect.top));
      if (!dragged && Math.hypot(curX - startX, isBarRuler ? 0 : curY - startY) > 4) {
        dragged = true;
      }
      if (!dragged) return;
      updateSelectionFromDrag(ev.clientX, ev.clientY);
      if (!rafId) {
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setRackMarquee(null);

      if (!dragged) {
        // Plain click: clear selection and move playhead there
        setRackSelection(null);
        const liveRect = contentEl.getBoundingClientRect();
        const clickX = Math.max(0, Math.min(rackContentWidth, ev.clientX - liveRect.left));
        const clickBeat = clickX / rackPxPerBeat;
        const snapped = isBarRuler
          ? Math.floor(clickBeat / 4) * 4
          : Math.max(0, Math.round(clickBeat));
        sequencer.seekBeats(snapped);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Rack mode keyboard shortcuts (Escape, Delete/Backspace, Ctrl/Cmd+C, V, D, Z)
  useEffect(() => {
    if (workspaceView === 'editor') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
          return;
        }
      }

      if (e.key === 'Escape' && rackSelection) {
        e.preventDefault();
        setRackSelection(null);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && rackSelection) {
        e.preventDefault();
        handleRackClearSection();
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'c') {
        e.preventDefault();
        handleRackCopySection();
      } else if (key === 'v') {
        e.preventDefault();
        handleRackPasteSection();
      } else if (key === 'd') {
        e.preventDefault();
        handleRackDuplicateSection();
      } else if (e.shiftKey && key === 'z') {
        e.preventDefault();
        sequencer.redo();
      } else if (key === 'z') {
        e.preventDefault();
        sequencer.undo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    workspaceView,
    rackSelection,
    handleRackClearSection,
    handleRackCopySection,
    handleRackPasteSection,
    handleRackDuplicateSection,
    sequencer,
  ]);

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
        {/* Zone 1: Wordmark, Version & Editable Project Title */}
        <div className="flex items-center gap-2 whitespace-nowrap min-w-0 shrink-0">
          <div className="flex items-baseline gap-2">
            <span className="font-display text-base font-bold tracking-tight text-white">
              Cadence Studio
            </span>
            <span className="font-mono-tabular text-[11px] font-medium text-slate-400">
              v{appVersion}
            </span>
          </div>
          <span className="text-white/15 hidden md:inline" aria-hidden="true">/</span>
          <div className="hidden md:flex items-center">
            <ProjectNameInput
              value={transport.projectName}
              onCommit={(name) => sequencer.setProjectName(name)}
            />
          </div>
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
            {isDesktopApp && (
              <span
                className="max-w-40 truncate text-[10px] text-slate-500"
                title={`${engineStatus.outputDeviceName} · ${engineStatus.soundFontName}`}
              >
                {engineStatus.sampleRateHz
                  ? `${(engineStatus.sampleRateHz / 1000).toFixed(1)} kHz WASAPI`
                  : 'Starting audio'}
                {' · '}
                {engineStatus.soundFontLoaded ? engineStatus.soundFontName : 'Fallback Synth'}
              </span>
            )}
          </div>
        </div>

        {/* Zone 3: File & Session Actions */}
        <div className="flex items-center gap-2 shrink-0">
          {isDesktopApp && (
            <button
              type="button"
              onClick={() => void handleLoadSoundFont()}
              className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-[#181c23] hover:bg-[#20252e] border border-white/10 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              title="Choose a local SoundFont 2 file"
            >
              <FileAudio className="w-3.5 h-3.5" />
              Load .sf2
            </button>
          )}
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
            onClick={() => sequencer.stop()}
            aria-label="Stop"
            title="Stop at cursor (press again while stopped to return to start)"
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
              {(['off', '1/4', '1/8', '1/16', '1/32'] as QuantizeGrid[]).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => sequencer.setQuantize(q)}
                  title={
                    q === 'off'
                      ? 'Disable live recording quantize and snap'
                      : `Set recording quantize & snap grid to ${q}`
                  }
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
            <button
              type="button"
              disabled={
                transport.quantize === 'off' ||
                (tracks[workspaceView === 'rack' ? primaryArmedTrack.channel : editingChannel]?.notes.length ?? 0) === 0
              }
              onClick={() => {
                if (transport.quantize === 'off') return;
                const targetCh =
                  workspaceView === 'rack' ? primaryArmedTrack.channel : editingChannel;
                const targetTrack = tracks[targetCh];
                if (!targetTrack) return;
                const moved = sequencer.quantizeNotes(targetCh, null, transport.quantize);
                if (moved > 0) {
                  showNotice(
                    `Quantized ${moved} note${moved === 1 ? '' : 's'} on ${targetTrack.name} to ${transport.quantize} grid.`
                  );
                } else {
                  showNotice(
                    `${targetTrack.name} notes are already aligned to ${transport.quantize} grid.`
                  );
                }
              }}
              title="Apply selected quantize grid to active track notes"
              className="px-2 py-1 text-xs font-medium bg-[#181c23] hover:bg-[#222833] border border-white/10 rounded text-slate-200 disabled:opacity-35 disabled:pointer-events-none transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Apply
            </button>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <label htmlFor="active-inst-select" className="text-xs text-slate-400 whitespace-nowrap max-w-[140px] truncate">
              {primaryArmedTrack.name} Voice
            </label>
            <select
              id="active-inst-select"
              value={primaryArmedTrack.instrumentId}
              onChange={(e) => sequencer.setTrackInstrument(primaryArmedTrack.channel, e.target.value)}
              className="bg-[#181c23] border border-white/10 rounded px-2 py-1.5 text-xs text-white focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 cursor-pointer max-w-[180px] truncate"
            >
              {!GM_INSTRUMENTS.some((inst) => inst.id === primaryArmedTrack.instrumentId) && (
                <option value={primaryArmedTrack.instrumentId}>
                  {getInstrumentById(primaryArmedTrack.instrumentId).name}
                </option>
              )}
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

          <div className="flex items-center bg-[#0a0c0f] border border-white/10 rounded p-0.5">
            {(['rack', 'split', 'editor'] as WorkspaceView[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  if (mode !== 'rack' && workspaceView === 'rack') {
                    setEditingChannel(primaryArmedTrack.channel);
                  }
                  setWorkspaceView(mode);
                }}
                className={`px-2 py-1 text-xs rounded-xs capitalize transition-colors cursor-pointer ${
                  workspaceView === mode
                    ? 'bg-[#232934] text-amber-300 font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode === 'editor' ? 'Piano Roll' : mode}
              </button>
            ))}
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

      {/* Main Workspace: 16-Track Rack + Piano Roll Editor */}
      <main className="flex-1 min-h-0 flex flex-col gap-2.5 px-4 py-3 overflow-hidden">
        {workspaceView !== 'editor' && (
          <div
            className={`flex flex-col border border-white/[0.08] rounded-md bg-[#111419] overflow-hidden ${
              workspaceView === 'split' ? 'h-[40%] min-h-[172px] shrink-0' : 'flex-1 min-h-0'
            }`}
          >
            {/* Rack Arrangement & Section Toolbar */}
            <div className="shrink-0 bg-[#141820] border-b border-white/[0.08] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 flex-wrap">
                {/* Copy / Paste / Dup / Clear / Undo */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleRackCopySection}
                    disabled={!rackSelection}
                    title="Copy selected section (Ctrl/Cmd+C)"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    Copy
                  </button>
                  <button
                    type="button"
                    onClick={handleRackPasteSection}
                    disabled={!sectionClipboard || sectionClipboard.items.length === 0}
                    title="Paste copied section at current playhead bar (Ctrl/Cmd+V)"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
                  >
                    <Clipboard className="w-3 h-3" />
                    Paste
                  </button>
                  <button
                    type="button"
                    onClick={handleRackDuplicateSection}
                    disabled={!rackSelection}
                    title="Duplicate selected section immediately after itself (Ctrl/Cmd+D)"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
                  >
                    <CopyPlus className="w-3 h-3" />
                    Dup
                  </button>
                  <button
                    type="button"
                    onClick={handleRackClearSection}
                    disabled={!rackSelection}
                    title="Clear notes in selected section (Delete)"
                    className="p-1.5 rounded bg-[#1b2029] hover:bg-red-500/20 border border-white/10 text-slate-300 hover:text-red-300 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => sequencer.undo()}
                    disabled={!sequencer.canUndo()}
                    title="Undo last arrangement edit (Ctrl/Cmd+Z)"
                    className="p-1.5 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-300 disabled:opacity-30 disabled:pointer-events-none cursor-pointer"
                  >
                    <Undo2 className="w-3 h-3" />
                  </button>
                </div>

                {/* Section Readout & Explicit Deselect */}
                {rackSelection ? (
                  <div className="inline-flex items-center gap-1.5 pl-1">
                    <span className="font-mono-tabular text-[11px] text-amber-300">
                      {formatSelectionLabel(rackSelection)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRackSelection(null)}
                      title="Clear selection (Esc or click timeline)"
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-[11px] text-slate-300 hover:text-white cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                      Deselect
                    </button>
                  </div>
                ) : (
                  <span className="text-[11px] text-slate-500 hidden xl:inline truncate">
                    Click to seek · Drag tracks or Bar Ruler to select
                  </span>
                )}
              </div>

              {/* Right Group: Add Empty Bars + Rack Timeline Zoom */}
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleAddFourBars}
                  title="Append 4 empty bars to add new sections"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-amber-300 font-medium cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3 h-3" />
                  4 Bars
                </button>

                <div className="flex items-center gap-1 bg-[#0a0c0f] border border-white/10 rounded px-1 py-0.5">
                  <button
                    type="button"
                    aria-label="Rack Zoom Out"
                    onClick={() => {
                      const base = rackZoomFit ? rackPxPerBeat : rackCustomPxPerBeat;
                      setRackZoomFit(false);
                      setRackCustomPxPerBeat(stepRackZoom(base, 1 / 1.3));
                    }}
                    className="p-1 text-slate-300 hover:text-white cursor-pointer"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRackZoomFit(true);
                      setRackScrollLeft(0);
                      if (rackTimelineScrollRef.current) rackTimelineScrollRef.current.scrollLeft = 0;
                      if (rackRulerViewportRef.current) rackRulerViewportRef.current.scrollLeft = 0;
                    }}
                    title="Fit entire song in Rack timeline"
                    className={`px-1.5 py-0.5 text-[11px] font-mono-tabular rounded-xs cursor-pointer ${
                      rackZoomFit ? 'text-amber-300 font-medium' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {rackZoomFit ? 'Fit' : `${Math.round((rackPxPerBeat / 28) * 100)}%`}
                  </button>
                  <button
                    type="button"
                    aria-label="Rack Zoom In"
                    onClick={() => {
                      const base = rackZoomFit ? rackPxPerBeat : rackCustomPxPerBeat;
                      setRackZoomFit(false);
                      setRackCustomPxPerBeat(stepRackZoom(base, 1.3));
                    }}
                    className="p-1 text-slate-300 hover:text-white cursor-pointer"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Rack Synchronized Header Row: Left Channel Columns + Right Bar Ruler */}
            <div className="shrink-0 flex items-stretch bg-[#161a21] border-b border-white/[0.08]">
              <div className="w-[528px] xl:w-[584px] shrink-0 grid grid-cols-[22px_minmax(96px,1fr)_124px_56px_58px_36px_68px] items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-400 border-r border-white/[0.08]">
                <span>Ch</span>
                <span>Track &amp; Input</span>
                <span>Instrument</span>
                <span>Mix</span>
                <span>Level</span>
                <span className="text-right">Notes</span>
                <span className="text-right">
                  <button
                    type="button"
                    onClick={() => {
                      sequencer.clearAllTracks();
                      setRackSelection(null);
                    }}
                    className="text-slate-400 hover:text-red-400 transition-colors cursor-pointer"
                    title="Clear all 16 tracks"
                  >
                    Reset
                  </button>
                </span>
              </div>

              {/* Scroll-synced Arrangement Bar Ruler */}
              <div
                ref={rackRulerViewportRef}
                className="flex-1 min-w-[200px] overflow-hidden relative select-none"
              >
                <div
                  onPointerDown={(e) => startRackTimelineInteraction(e, true)}
                  style={{ width: rackContentWidth }}
                  className="h-7 relative cursor-crosshair bg-[#13171e]"
                >
                  {rackBars.map((barIdx) => {
                    const barLeft = barIdx * 4 * rackPxPerBeat;
                    const barWidth = 4 * rackPxPerBeat;
                    const labelStep =
                      rackPxPerBeat >= 14 ? 1 : rackPxPerBeat >= 6 ? 4 : rackPxPerBeat >= 3 ? 8 : 16;
                    const showLabel = barIdx % labelStep === 0;
                    const isExtendedEmpty = barIdx * 4 >= songEndBeats && songEndBeats > 0;
                    return (
                      <div
                        key={barIdx}
                        style={{ left: barLeft, width: barWidth }}
                        className={`absolute top-0 bottom-0 border-l border-white/15 pl-1 flex items-center text-[10px] font-mono-tabular ${
                          isExtendedEmpty ? 'bg-white/[0.02] text-slate-500' : 'text-slate-300'
                        }`}
                      >
                        {showLabel ? barIdx + 1 : ''}
                      </div>
                    );
                  })}

                  {/* Selected Section Highlight on Ruler */}
                  {rackSelection && (
                    <div
                      style={{
                        left: rackSelection.startBeats * rackPxPerBeat,
                        width: Math.max(
                          6,
                          (rackSelection.endBeats - rackSelection.startBeats) * rackPxPerBeat
                        ),
                      }}
                      className="absolute top-0 bottom-0 bg-amber-500/25 border-x border-amber-400 pointer-events-none"
                    />
                  )}

                  {/* Playhead Triangle */}
                  <div
                    style={{ left: playheadBeats * rackPxPerBeat - 4 }}
                    className="absolute bottom-0 w-0 h-0 border-l-4 border-r-4 border-t-6 border-l-transparent border-r-transparent border-t-amber-400 pointer-events-none"
                  />
                </div>
              </div>
            </div>

            {/* Vertically Scrollable 16-Track Split Body */}
            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll flex items-start">
              {/* Left Fixed Track Controls */}
              <div className="w-[528px] xl:w-[584px] shrink-0 divide-y divide-white/[0.05] border-r border-white/[0.08]">
                {tracks.map((track) => {
                  const isEditing = workspaceView !== 'rack' && editingChannel === track.channel;

                  return (
                    <div
                      key={track.channel}
                      className={`grid grid-cols-[22px_minmax(96px,1fr)_124px_56px_58px_36px_68px] items-center gap-1.5 px-2.5 h-10 transition-colors ${
                        isEditing
                          ? 'bg-amber-500/[0.11]'
                          : track.armed
                          ? 'bg-amber-500/[0.06]'
                          : 'hover:bg-white/[0.025]'
                      }`}
                    >
                      {/* Channel Number */}
                      <span className="font-mono-tabular text-xs text-slate-400">
                        {String(track.channel + 1).padStart(2, '0')}
                      </span>

                      {/* Arm + Inline Track Name */}
                      <div className="flex items-center gap-1 min-w-0">
                        <button
                          type="button"
                          onClick={(e) => sequencer.setTrackArmed(track.channel, !e.shiftKey)}
                          title="Arm track for MIDI/QWERTY input (Shift+Click for multi-arm)"
                          className={`px-1.5 py-0.5 rounded text-[11px] font-semibold border transition-colors shrink-0 cursor-pointer ${
                            track.armed
                              ? 'bg-amber-500 text-zinc-950 border-amber-400'
                              : 'bg-[#191d25] text-slate-400 border-white/10 hover:text-white'
                          }`}
                        >
                          Arm
                        </button>
                        <TrackNameInput
                          channel={track.channel}
                          value={track.name}
                          onCommit={(nextName) => sequencer.setTrackName(track.channel, nextName)}
                        />
                      </div>

                      {/* SoundFont Instrument Dropdown */}
                      <select
                        aria-label={`Track ${track.channel + 1} Instrument`}
                        value={track.instrumentId}
                        onChange={(e) => sequencer.setTrackInstrument(track.channel, e.target.value)}
                        className="bg-[#181c23] border border-white/10 rounded px-1.5 py-1 text-xs text-slate-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 truncate cursor-pointer w-full min-w-0"
                      >
                        {!GM_INSTRUMENTS.some((inst) => inst.id === track.instrumentId) && (
                          <option value={track.instrumentId}>
                            {getInstrumentById(track.instrumentId).name}
                          </option>
                        )}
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
                          className={`w-6 py-1 rounded text-[11px] font-semibold border transition-colors cursor-pointer ${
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
                          className={`w-6 py-1 rounded text-[11px] font-semibold border transition-colors cursor-pointer ${
                            track.solo
                              ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                              : 'bg-[#191d25] border-white/10 text-slate-400 hover:text-white'
                          }`}
                        >
                          S
                        </button>
                      </div>

                      {/* Volume Slider */}
                      <div className="flex items-center gap-1 min-w-0">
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

                      {/* Note Count */}
                      <span className="font-mono-tabular text-xs text-slate-400 text-right">
                        {track.notes.length}
                      </span>

                      {/* Edit & Clear Track */}
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingChannel(track.channel);
                            if (workspaceView === 'rack') setWorkspaceView('split');
                          }}
                          className={`px-1.5 py-0.5 rounded text-[11px] font-medium border transition-colors cursor-pointer ${
                            isEditing
                              ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                              : 'bg-[#191d25] border-white/10 text-slate-300 hover:text-white hover:border-white/25'
                          }`}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => sequencer.clearTrack(track.channel)}
                          disabled={track.notes.length === 0}
                          aria-label={`Clear Track ${track.channel + 1}`}
                          title="Clear track notes"
                          className="p-1 text-slate-500 hover:text-red-400 disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Right Horizontally Scrollable & Zoomable Arrangement Timeline */}
              <div
                ref={rackTimelineScrollRef}
                onScroll={(e) => {
                  const sl = e.currentTarget.scrollLeft;
                  setRackScrollLeft(sl);
                  if (rackRulerViewportRef.current) {
                    rackRulerViewportRef.current.scrollLeft = sl;
                  }
                }}
                onWheel={(e) => {
                  if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    const base = rackZoomFit ? rackPxPerBeat : rackCustomPxPerBeat;
                    setRackZoomFit(false);
                    setRackCustomPxPerBeat(stepRackZoom(base, e.deltaY < 0 ? 1.15 : 0.87));
                  }
                }}
                className="flex-1 min-w-[200px] overflow-x-auto overflow-y-hidden studio-scroll"
              >
                <div
                  onPointerDown={(e) => startRackTimelineInteraction(e, false)}
                  style={{ width: rackContentWidth }}
                  className="relative divide-y divide-white/[0.05] cursor-crosshair"
                >
                  {tracks.map((track) => {
                    const anySolo = tracks.some((t) => t.solo);
                    const isAudible = !track.muted && (!anySolo || track.solo);
                    const isEditing = workspaceView !== 'rack' && editingChannel === track.channel;
                    const highlightSection = Boolean(
                      rackSelection && rackSelection.channels.includes(track.channel)
                    );

                    return (
                      <div
                        key={track.channel}
                        className={`h-10 flex items-center ${
                          isEditing
                            ? 'bg-amber-500/[0.11]'
                            : track.armed
                            ? 'bg-amber-500/[0.06]'
                            : ''
                        }`}
                      >
                        <TrackTimelineCanvas
                          notes={track.notes}
                          refSecToBeats={(s) => sequencer.refSecToBeats(s)}
                          pxPerBeat={rackPxPerBeat}
                          contentWidth={rackContentWidth}
                          viewportWidth={rackViewportWidth}
                          scrollLeft={rackScrollLeft}
                          playheadBeats={playheadBeats}
                          songEndBeats={songEndBeats}
                          audible={isAudible}
                          sectionRange={
                            rackSelection
                              ? {
                                  startBeats: rackSelection.startBeats,
                                  endBeats: rackSelection.endBeats,
                                }
                              : null
                          }
                          highlightSection={highlightSection}
                        />
                      </div>
                    );
                  })}

                  {/* Live 2D drag selection marquee */}
                  {rackMarquee && (
                    <div
                      style={{
                        left: rackMarquee.left,
                        top: rackMarquee.top,
                        width: rackMarquee.width,
                        height: rackMarquee.height,
                      }}
                      className="absolute z-20 bg-amber-400/15 border border-amber-400/80 pointer-events-none"
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {workspaceView !== 'rack' && (
          <div className="flex-1 min-h-0">
            <PianoRollEditor
              sequencer={sequencer}
              tracks={tracks}
              editingChannel={editingChannel}
              onChangeChannel={setEditingChannel}
              playheadBeats={sequencer.getPlayheadBeats()}
              isPlaying={transport.isPlaying}
              bpm={transport.bpm}
              arrangementBars={transport.arrangementBars}
              onAddBars={handleAddFourBars}
              quantizeGrid={transport.quantize}
              onChangeQuantize={(grid) => sequencer.setQuantize(grid)}
              onClose={() => setWorkspaceView('rack')}
              onNotice={showNotice}
            />
          </div>
        )}
      </main>

      {/* Bottom Interactive 3-Octave Piano Dock */}
      <footer className="shrink-0 border-t border-white/[0.08] bg-[#111419] px-4 pt-2.5 pb-3">
        {/* Keyboard Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2.5 text-xs">
          <div className="flex items-center gap-3 text-slate-300">
            <span className="font-medium text-white">
              {primaryArmedTrack.name} · {activeInstrument.name}
            </span>
            <span className="text-slate-500" aria-hidden="true">·</span>
            <span className="font-mono-tabular text-slate-400">
              {activeVoiceCount} / 24 voices
            </span>
            <span className="text-slate-500 hidden md:inline" aria-hidden="true">·</span>
            <span className="text-slate-400 hidden md:inline">
              {showQwertyLabels
                ? "QWERTY: \\ – R⇧ white, A–# black, [ / ] octave"
                : `MIDI Active: ${midiDevices[0].name}`}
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
          className={`relative w-full bg-[#090b0e] border border-white/10 rounded overflow-hidden touch-none ${
            workspaceView === 'rack' ? 'h-40' : 'h-28'
          }`}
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
                    aria-label={qwertyHint ? `${key.noteName} (${qwertyHint})` : key.noteName}
                    onPointerDown={(e) => handlePianoPointerDown(key.midi, e)}
                    onPointerEnter={() => handlePianoPointerEnter(key.midi)}
                    className={`relative flex-1 h-full border-r border-zinc-400/40 last:border-r-0 flex flex-col justify-end items-center pb-1.5 transition-colors duration-75 cursor-pointer ${
                      isActive
                        ? 'bg-amber-300 text-zinc-950 shadow-inner'
                        : 'bg-zinc-100 hover:bg-white text-zinc-800'
                    }`}
                  >
                    <span
                      className={`font-mono-tabular text-xs leading-none ${
                        isC ? 'font-bold text-zinc-950' : 'font-semibold text-zinc-800'
                      }`}
                    >
                      {key.noteName}
                    </span>
                    <span
                      className={`font-mono-tabular text-[9px] leading-none mt-1 h-3 flex items-center ${
                        qwertyHint
                          ? isActive
                            ? 'text-zinc-900 font-semibold'
                            : 'text-zinc-500 font-medium'
                          : 'opacity-0'
                      }`}
                      aria-hidden={!qwertyHint}
                    >
                      {qwertyHint ?? ''}
                    </span>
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
                  aria-label={qwertyHint ? `${key.noteName} (${qwertyHint})` : key.noteName}
                  onPointerDown={(e) => handlePianoPointerDown(key.midi, e)}
                  onPointerEnter={() => handlePianoPointerEnter(key.midi)}
                  style={{ left: `${leftPct}%`, width: `${blackWidthPct}%` }}
                  className={`absolute top-0 h-[60%] z-10 rounded-b-sm border border-black/80 flex flex-col justify-end items-center pb-1.5 transition-colors duration-75 cursor-pointer ${
                    isActive
                      ? 'bg-amber-500 text-zinc-950'
                      : 'bg-[#1b1f27] hover:bg-[#262b36] text-white'
                  }`}
                >
                  <span
                    className={`font-mono-tabular text-[10.5px] font-semibold leading-none tracking-tight ${
                      isActive ? 'text-zinc-950 font-bold' : 'text-slate-100'
                    }`}
                  >
                    {key.noteName}
                  </span>
                  <span
                    className={`font-mono-tabular text-[9px] leading-none mt-1 h-2.5 flex items-center ${
                      qwertyHint
                        ? isActive
                          ? 'text-zinc-900 font-medium'
                          : 'text-slate-400/80'
                        : 'opacity-0'
                    }`}
                    aria-hidden={!qwertyHint}
                  >
                    {qwertyHint ?? ''}
                  </span>
                </button>
              );
            })}
        </div>
      </footer>

      {/* Export MIDI Naming Dialog */}
      {isExportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
          onClick={() => setIsExportModalOpen(false)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-midi-title"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void confirmExportMidi(exportNameDraft);
            }}
            className="w-full max-w-md bg-[#13161b] border border-white/15 rounded-lg shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
              <h2 id="export-midi-title" className="font-display text-sm font-semibold text-white">
                Export MIDI File
              </h2>
              <button
                type="button"
                aria-label="Close export dialog"
                onClick={() => setIsExportModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-5 py-4 space-y-3">
              <div>
                <label
                  htmlFor="export-filename-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  File Name
                </label>
                <div className="flex items-center bg-[#0a0c0f] border border-white/15 focus-within:border-amber-500 rounded overflow-hidden">
                  <input
                    ref={exportInputRef}
                    id="export-filename-input"
                    type="text"
                    maxLength={64}
                    placeholder="My Song Title"
                    value={exportNameDraft}
                    onChange={(e) => setExportNameDraft(e.target.value)}
                    className="flex-1 min-w-0 bg-transparent px-3 py-2 text-sm text-white placeholder:text-slate-600 focus:outline-none select-text"
                  />
                  <span className="px-2.5 py-2 text-xs font-mono-tabular text-slate-400 bg-white/[0.03] border-l border-white/10 select-none">
                    .mid
                  </span>
                </div>
                <p className="mt-1.5 text-[11px] text-slate-400">
                  {supportsSavePicker
                    ? 'Clicking Save opens your system Save As dialog so you can choose the folder on disk.'
                    : isCrossOriginFrame
                    ? 'Browser security disables folder picking inside an embedded preview frame, so files save to your Downloads folder. Open the app in its own tab (or enable "Ask where to save" in browser settings) to pick a folder.'
                    : 'Your browser will save this file using its configured download location.'}
                </p>
              </div>

              <div className="flex items-center justify-between text-xs text-slate-400 font-mono-tabular pt-0.5">
                <span>
                  {tracks.filter((t) => t.notes.length > 0).length} active tracks ·{' '}
                  {tracks.reduce((acc, t) => acc + t.notes.length, 0)} notes
                </span>
                <span>{transport.bpm} BPM</span>
              </div>
            </div>

            <div className="px-5 py-3 bg-[#101318] border-t border-white/[0.08] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsExportModalOpen(false)}
                className="px-3 py-1.5 rounded text-xs font-medium text-slate-300 hover:text-white bg-[#1a1f27] hover:bg-[#232934] border border-white/10 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingExport}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded text-xs font-semibold text-zinc-950 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                {isSavingExport
                  ? 'Saving…'
                  : supportsSavePicker
                  ? 'Choose Location & Save…'
                  : 'Save .MID'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
