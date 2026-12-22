import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clipboard,
  Copy,
  CopyPlus,
  Grid3X3,
  MousePointer,
  Pencil,
  Plus,
  Redo2,
  Scissors,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { midiToNoteName } from './audio';
import type { QuantizeGrid, SequencerBackend, SequencerNote, TrackState } from './engine/contracts';

type EditorTool = 'select' | 'draw';

interface ClipboardNote {
  note: number;
  velocity: number;
  offsetTime: number; // refSec relative to earliest copied note
  duration: number;
}

interface PianoRollEditorProps {
  sequencer: SequencerBackend;
  tracks: TrackState[];
  editingChannel: number;
  onChangeChannel: (channel: number) => void;
  playheadBeats: number;
  isPlaying: boolean;
  bpm: number;
  arrangementBars: number;
  onAddBars: () => void;
  quantizeGrid: QuantizeGrid;
  onChangeQuantize: (grid: QuantizeGrid) => void;
  onClose: () => void;
  onNotice: (msg: string) => void;
}

const MIN_MIDI = 24; // C1
const MAX_MIDI = 96; // C7
const ROW_HEIGHT = 16;
const PITCH_COUNT = MAX_MIDI - MIN_MIDI + 1;
const GRID_HEIGHT = PITCH_COUNT * ROW_HEIGHT;
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

function snapBeatsValue(beats: number, snap: QuantizeGrid): number {
  if (snap === 'off') return Math.max(0, beats);
  const denom = snap === '1/4' ? 1 : snap === '1/8' ? 2 : snap === '1/16' ? 4 : 8;
  const step = 1 / denom;
  return Math.max(0, Math.round(beats / step) * step);
}

function getSnapStepBeats(snap: QuantizeGrid): number {
  if (snap === 'off') return 0.25;
  return snap === '1/4' ? 1 : snap === '1/8' ? 0.5 : snap === '1/16' ? 0.25 : 0.125;
}

export default function PianoRollEditor({
  sequencer,
  tracks,
  editingChannel,
  onChangeChannel,
  playheadBeats,
  isPlaying,
  arrangementBars,
  onAddBars,
  quantizeGrid,
  onChangeQuantize,
  onClose,
  onNotice,
}: PianoRollEditorProps) {
  const track = tracks[editingChannel] ?? tracks[0];
  const snap = quantizeGrid;
  const [tool, setTool] = useState<EditorTool>('select');
  const [pxPerBeat, setPxPerBeat] = useState<number>(88);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [clipboard, setClipboard] = useState<ClipboardNote[]>([]);
  const [marquee, setMarquee] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const [hoveredVelNote, setHoveredVelNote] = useState<{ id: string; velocity: number } | null>(null);

  const pitchRulerRef = useRef<HTMLDivElement | null>(null);
  const vScrollRef = useRef<HTMLDivElement | null>(null);
  const hScrollRef = useRef<HTMLDivElement | null>(null);
  const gridSurfaceRef = useRef<HTMLDivElement | null>(null);
  const velSurfaceRef = useRef<HTMLDivElement | null>(null);
  const prevPlayheadBeatsRef = useRef<number>(playheadBeats);

  // Follow playhead horizontally when reaching the right edge, looping, or stopping
  useEffect(() => {
    const el = hScrollRef.current;
    const prevBeats = prevPlayheadBeatsRef.current;
    prevPlayheadBeatsRef.current = playheadBeats;
    if (!el) return;

    const viewW = el.clientWidth;
    const maxScroll = Math.max(0, el.scrollWidth - viewW);
    if (maxScroll <= 0) return;

    const playheadX = playheadBeats * pxPerBeat;
    const curLeft = el.scrollLeft;

    if (isPlaying) {
      if (playheadX > curLeft + viewW - 44 || playheadX < curLeft) {
        el.scrollLeft = Math.min(
          maxScroll,
          Math.max(0, Math.round(playheadX - Math.min(80, viewW * 0.14)))
        );
      }
    } else if (playheadBeats === 0 && prevBeats > 0 && curLeft > 0) {
      el.scrollLeft = 0;
    }
  }, [isPlaying, playheadBeats, pxPerBeat]);

  // Clear selection when switching tracks
  useEffect(() => {
    setSelectedIds(new Set());
  }, [editingChannel]);

  // Prune stale selected IDs if notes are deleted/undone
  useEffect(() => {
    const existing = new Set(track.notes.map((n) => n.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (existing.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [track.notes]);

  // Center vertical scroll on track's average pitch (or C4) when opening/switching tracks
  useEffect(() => {
    const vEl = vScrollRef.current;
    if (!vEl) return;
    let targetMidi = 60; // C4
    if (track.notes.length > 0) {
      const avg =
        track.notes.reduce((sum, n) => sum + n.note, 0) / track.notes.length;
      targetMidi = Math.round(avg);
    }
    const rowIdx = MAX_MIDI - Math.max(MIN_MIDI, Math.min(MAX_MIDI, targetMidi));
    const targetTop = Math.max(0, rowIdx * ROW_HEIGHT - vEl.clientHeight * 0.45);
    vEl.scrollTop = targetTop;
    if (pitchRulerRef.current) {
      pitchRulerRef.current.scrollTop = targetTop;
    }
  }, [editingChannel, track.channel]);

  const totalBeats = useMemo(() => {
    let maxBeat = Math.max(16, arrangementBars * 4);
    for (const n of track.notes) {
      const endBeat = sequencer.refSecToBeats(n.startTime + n.duration);
      if (endBeat + 4 > maxBeat) maxBeat = Math.ceil((endBeat + 4) / 4) * 4;
    }
    if (playheadBeats + 4 > maxBeat) {
      maxBeat = Math.ceil((playheadBeats + 4) / 4) * 4;
    }
    return Math.min(1024, maxBeat);
  }, [track.notes, playheadBeats, arrangementBars, sequencer]);

  const contentWidth = Math.max(640, Math.round(totalBeats * pxPerBeat));

  const selectedNotes = useMemo(
    () => track.notes.filter((n) => selectedIds.has(n.id)),
    [track.notes, selectedIds]
  );

  const avgSelectedVelocity = useMemo(() => {
    if (selectedNotes.length === 0) return null;
    const sum = selectedNotes.reduce((acc, n) => acc + n.velocity, 0);
    return Math.round(sum / selectedNotes.length);
  }, [selectedNotes]);

  const copySelected = useCallback(() => {
    if (selectedNotes.length === 0) {
      onNotice('Select notes first to copy.');
      return;
    }
    const minStart = selectedNotes.reduce((m, n) => Math.min(m, n.startTime), Infinity);
    const items: ClipboardNote[] = selectedNotes.map((n) => ({
      note: n.note,
      velocity: n.velocity,
      offsetTime: n.startTime - minStart,
      duration: n.duration,
    }));
    setClipboard(items);
    onNotice(`Copied ${items.length} note${items.length === 1 ? '' : 's'}.`);
  }, [selectedNotes, onNotice]);

  const cutSelected = useCallback(() => {
    if (selectedNotes.length === 0) return;
    const minStart = selectedNotes.reduce((m, n) => Math.min(m, n.startTime), Infinity);
    const items: ClipboardNote[] = selectedNotes.map((n) => ({
      note: n.note,
      velocity: n.velocity,
      offsetTime: n.startTime - minStart,
      duration: n.duration,
    }));
    setClipboard(items);
    sequencer.deleteNotes(track.channel, selectedIds);
    setSelectedIds(new Set());
    onNotice(`Cut ${items.length} note${items.length === 1 ? '' : 's'}.`);
  }, [selectedNotes, selectedIds, sequencer, track.channel, onNotice]);

  const pasteAtPlayhead = useCallback(() => {
    if (clipboard.length === 0) {
      onNotice('Clipboard is empty. Copy notes first.');
      return;
    }
    const pasteStartBeats = snap === 'off' ? playheadBeats : snapBeatsValue(playheadBeats, snap);
    const baseRefSec = sequencer.beatsToRefSec(pasteStartBeats);
    const createdIds = sequencer.insertNotes(
      track.channel,
      clipboard.map((c) => ({
        note: c.note,
        velocity: c.velocity,
        startTime: baseRefSec + c.offsetTime,
        duration: c.duration,
      }))
    );
    setSelectedIds(new Set(createdIds));
    onNotice(`Pasted ${createdIds.length} note${createdIds.length === 1 ? '' : 's'} at beat ${(pasteStartBeats + 1).toFixed(2)}.`);
  }, [clipboard, playheadBeats, snap, sequencer, track.channel, onNotice]);

  const duplicateSelected = useCallback(() => {
    if (selectedNotes.length === 0) {
      onNotice('Select notes to duplicate.');
      return;
    }
    const minStart = selectedNotes.reduce((m, n) => Math.min(m, n.startTime), Infinity);
    const maxEnd = selectedNotes.reduce((m, n) => Math.max(m, n.startTime + n.duration), 0);
    const rawSpanBeats = sequencer.refSecToBeats(maxEnd - minStart);
    const step = getSnapStepBeats(snap);
    const spanBeats = Math.max(step, Math.ceil(rawSpanBeats / step) * step);
    const offsetSec = sequencer.beatsToRefSec(spanBeats);

    const createdIds = sequencer.insertNotes(
      track.channel,
      selectedNotes.map((n) => ({
        note: n.note,
        velocity: n.velocity,
        startTime: n.startTime + offsetSec,
        duration: n.duration,
      }))
    );
    setSelectedIds(new Set(createdIds));
  }, [selectedNotes, sequencer, snap, track.channel, onNotice]);

  const cropToSelection = useCallback(() => {
    if (selectedNotes.length === 0) {
      onNotice('Select the section of notes you want to trim/crop to.');
      return;
    }
    const minSec = selectedNotes.reduce((m, n) => Math.min(m, n.startTime), Infinity);
    const maxSec = selectedNotes.reduce((m, n) => Math.max(m, n.startTime + n.duration), 0);
    const startBeats = sequencer.refSecToBeats(minSec);
    const endBeats = sequencer.refSecToBeats(maxSec);
    sequencer.trimTrackToRange(track.channel, startBeats, endBeats, true);
    sequencer.seekBeats(0);
    onNotice('Trimmed track to selected section and aligned to 01:1.');
  }, [selectedNotes, sequencer, track.channel, onNotice]);

  // Keyboard shortcuts scoped to Piano Roll editing
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
          return;
        }
      }

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        copySelected();
      } else if (mod && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        cutSelected();
      } else if (mod && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        pasteAtPlayhead();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicateSelected();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(track.notes.map((n) => n.id)));
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        sequencer.redo();
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        sequencer.undo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0) {
        e.preventDefault();
        sequencer.deleteNotes(track.channel, selectedIds);
        setSelectedIds(new Set());
      } else if (e.key === 'Escape') {
        setSelectedIds(new Set());
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    copySelected,
    cutSelected,
    pasteAtPlayhead,
    duplicateSelected,
    sequencer,
    track.channel,
    track.notes,
    selectedIds,
  ]);

  // Note dragging (move / resize left / resize right)
  const startNoteDrag = (
    e: React.PointerEvent,
    clickedNote: SequencerNote,
    mode: 'move' | 'resize-right' | 'resize-left'
  ) => {
    e.stopPropagation();
    e.preventDefault();

    let activeSelection = new Set(selectedIds);
    if (!activeSelection.has(clickedNote.id)) {
      if (e.shiftKey) {
        activeSelection.add(clickedNote.id);
      } else {
        activeSelection = new Set([clickedNote.id]);
      }
      setSelectedIds(activeSelection);
    }

    if (mode === 'move') {
      sequencer.auditionNote(track.channel, clickedNote.note, clickedNote.velocity, 130);
    }

    const initialNotes = track.notes
      .filter((n) => activeSelection.has(n.id))
      .map((n) => ({
        id: n.id,
        note: n.note,
        startBeats: sequencer.refSecToBeats(n.startTime),
        durBeats: sequencer.refSecToBeats(n.duration),
        velocity: n.velocity,
      }));

    const startX = e.clientX;
    const startY = e.clientY;
    let pushedUndo = false;
    let lastAuditionedPitch = clickedNote.note;
    const minStep = snap === 'off' ? 0.05 : getSnapStepBeats(snap);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!pushedUndo && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) {
        sequencer.pushUndoSnapshot();
        pushedUndo = true;
      }
      if (!pushedUndo) return;

      const rawDeltaBeats = dx / pxPerBeat;
      const deltaSemis = mode === 'move' ? Math.round(-dy / ROW_HEIGHT) : 0;

      const updates = initialNotes.map((orig) => {
        if (mode === 'move') {
          const targetStart = orig.startBeats + rawDeltaBeats;
          const snappedStart =
            snap === 'off' ? Math.max(0, targetStart) : snapBeatsValue(targetStart, snap);
          const nextPitch = Math.max(MIN_MIDI, Math.min(MAX_MIDI, orig.note + deltaSemis));
          if (orig.id === clickedNote.id && nextPitch !== lastAuditionedPitch) {
            lastAuditionedPitch = nextPitch;
            sequencer.auditionNote(track.channel, nextPitch, orig.velocity, 110);
          }
          return {
            id: orig.id,
            note: nextPitch,
            startTime: sequencer.beatsToRefSec(snappedStart),
          };
        }

        if (mode === 'resize-right') {
          const targetEnd = orig.startBeats + orig.durBeats + rawDeltaBeats;
          const snappedEnd =
            snap === 'off'
              ? Math.max(orig.startBeats + 0.05, targetEnd)
              : Math.max(orig.startBeats + minStep, snapBeatsValue(targetEnd, snap));
          return {
            id: orig.id,
            duration: sequencer.beatsToRefSec(snappedEnd - orig.startBeats),
          };
        }

        // resize-left
        const origEnd = orig.startBeats + orig.durBeats;
        const targetStart = orig.startBeats + rawDeltaBeats;
        const clampedStart =
          snap === 'off'
            ? Math.max(0, Math.min(origEnd - 0.05, targetStart))
            : Math.max(0, Math.min(origEnd - minStep, snapBeatsValue(targetStart, snap)));
        return {
          id: orig.id,
          startTime: sequencer.beatsToRefSec(clampedStart),
          duration: sequencer.beatsToRefSec(origEnd - clampedStart),
        };
      });

      sequencer.updateNotes(track.channel, updates, false);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Grid interaction: Marquee select or Draw new note
  const handleGridPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    const y = Math.max(0, Math.min(GRID_HEIGHT - 1, e.clientY - rect.top));

    if (tool === 'draw') {
      const pitch = MAX_MIDI - Math.floor(y / ROW_HEIGHT);
      const rawBeat = x / pxPerBeat;
      const startBeat = snap === 'off' ? rawBeat : snapBeatsValue(rawBeat, snap);
      const defaultDur = getSnapStepBeats(snap);
      const createdId = sequencer.addNote(track.channel, pitch, 100, startBeat, defaultDur);
      if (!createdId) return;

      sequencer.auditionNote(track.channel, pitch, 100, 140);
      setSelectedIds(new Set([createdId]));

      // Allow drag-to-lengthen right after placing
      const onMove = (ev: PointerEvent) => {
        const curX = Math.max(0, ev.clientX - rect.left);
        const curBeat = curX / pxPerBeat;
        const snappedEnd = snap === 'off' ? curBeat : snapBeatsValue(curBeat, snap);
        const nextDur = Math.max(defaultDur, snappedEnd - startBeat);
        sequencer.updateNotes(
          track.channel,
          [{ id: createdId, duration: sequencer.beatsToRefSec(nextDur) }],
          false
        );
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      return;
    }

    // Select mode: Marquee box with smooth edge auto-scroll past visible window
    const additive = e.shiftKey;
    const baseSelection = additive ? new Set(selectedIds) : new Set<string>();
    if (!additive) setSelectedIds(new Set());

    setMarquee({ x1: x, y1: y, x2: x, y2: y });

    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    let rafId = 0;

    const updateMarqueeAtPointer = (clientX: number, clientY: number) => {
      const surface = gridSurfaceRef.current;
      if (!surface) return;
      const liveRect = surface.getBoundingClientRect();
      const curX = Math.max(0, Math.min(contentWidth, clientX - liveRect.left));
      const curY = Math.max(0, Math.min(GRID_HEIGHT, clientY - liveRect.top));
      setMarquee({ x1: x, y1: y, x2: curX, y2: curY });

      const minX = Math.min(x, curX);
      const maxX = Math.max(x, curX);
      const minY = Math.min(y, curY);
      const maxY = Math.max(y, curY);

      const next = new Set(baseSelection);
      for (const n of track.notes) {
        if (n.note < MIN_MIDI || n.note > MAX_MIDI) continue;
        const nx1 = sequencer.refSecToBeats(n.startTime) * pxPerBeat;
        const nx2 = nx1 + Math.max(6, sequencer.refSecToBeats(n.duration) * pxPerBeat);
        const ny1 = (MAX_MIDI - n.note) * ROW_HEIGHT;
        const ny2 = ny1 + ROW_HEIGHT;
        if (nx2 >= minX && nx1 <= maxX && ny2 >= minY && ny1 <= maxY) {
          next.add(n.id);
        }
      }
      setSelectedIds(next);
    };

    const tickAutoScroll = () => {
      rafId = 0;
      const hEl = hScrollRef.current;
      const vEl = vScrollRef.current;
      let scrolled = false;

      if (hEl) {
        const hRect = hEl.getBoundingClientRect();
        let dx = 0;
        if (lastClientX > hRect.right - 24) {
          dx = Math.min(28, 5 + (lastClientX - (hRect.right - 24)) * 0.4);
        } else if (lastClientX < hRect.left + 24) {
          dx = -Math.min(28, 5 + (hRect.left + 24 - lastClientX) * 0.4);
        }
        if (dx !== 0) {
          const prev = hEl.scrollLeft;
          hEl.scrollLeft = Math.max(0, Math.min(hEl.scrollWidth - hEl.clientWidth, prev + dx));
          if (hEl.scrollLeft !== prev) scrolled = true;
        }
      }

      if (vEl) {
        const vRect = vEl.getBoundingClientRect();
        let dy = 0;
        if (lastClientY > vRect.bottom - 20) {
          dy = Math.min(20, 4 + (lastClientY - (vRect.bottom - 20)) * 0.35);
        } else if (lastClientY < vRect.top + 20) {
          dy = -Math.min(20, 4 + (vRect.top + 20 - lastClientY) * 0.35);
        }
        if (dy !== 0) {
          const prev = vEl.scrollTop;
          vEl.scrollTop = Math.max(0, Math.min(vEl.scrollHeight - vEl.clientHeight, prev + dy));
          if (vEl.scrollTop !== prev) {
            if (pitchRulerRef.current) pitchRulerRef.current.scrollTop = vEl.scrollTop;
            scrolled = true;
          }
        }
      }

      if (scrolled) {
        updateMarqueeAtPointer(lastClientX, lastClientY);
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const onMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      updateMarqueeAtPointer(ev.clientX, ev.clientY);
      if (!rafId) {
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const onUp = () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      setMarquee(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Double-click empty grid in Select mode to insert a note quickly
  const handleGridDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool !== 'select') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    const y = Math.max(0, Math.min(GRID_HEIGHT - 1, e.clientY - rect.top));
    const pitch = MAX_MIDI - Math.floor(y / ROW_HEIGHT);
    const rawBeat = x / pxPerBeat;
    const startBeat = snap === 'off' ? rawBeat : snapBeatsValue(rawBeat, snap);
    const dur = getSnapStepBeats(snap);
    const createdId = sequencer.addNote(track.channel, pitch, 100, startBeat, dur);
    if (createdId) {
      sequencer.auditionNote(track.channel, pitch, 100, 140);
      setSelectedIds(new Set([createdId]));
    }
  };

  // Amplitude / Velocity stem drag
  const startVelocityDrag = (e: React.PointerEvent, targetNote: SequencerNote) => {
    e.stopPropagation();
    e.preventDefault();
    const surface = velSurfaceRef.current;
    if (!surface) return;

    const activeSelection = selectedIds.has(targetNote.id)
      ? selectedIds
      : new Set([targetNote.id]);
    if (!selectedIds.has(targetNote.id)) {
      setSelectedIds(activeSelection);
    }

    const rect = surface.getBoundingClientRect();
    let pushedUndo = false;

    const updateFromClientY = (clientY: number) => {
      if (!pushedUndo) {
        sequencer.pushUndoSnapshot();
        pushedUndo = true;
      }
      const relY = Math.max(0, Math.min(rect.height, clientY - rect.top));
      const ratio = 1 - relY / rect.height;
      const nextVel = Math.max(1, Math.min(127, Math.round(ratio * 126 + 1)));

      setHoveredVelNote({ id: targetNote.id, velocity: nextVel });
      const updates = Array.from(activeSelection).map((id) => ({ id, velocity: nextVel }));
      sequencer.updateNotes(track.channel, updates, false);
    };

    updateFromClientY(e.clientY);

    const onMove = (ev: PointerEvent) => updateFromClientY(ev.clientY);
    const onUp = () => {
      setHoveredVelNote(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Velocity brush across lane
  const handleVelocityLanePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const surface = velSurfaceRef.current;
    if (!surface || track.notes.length === 0) return;
    const rect = surface.getBoundingClientRect();
    let pushedUndo = false;

    const paintAt = (clientX: number, clientY: number) => {
      const x = clientX - rect.left;
      const beat = x / pxPerBeat;
      const toleranceBeats = Math.max(0.15, 10 / pxPerBeat);
      const relY = Math.max(0, Math.min(rect.height, clientY - rect.top));
      const nextVel = Math.max(1, Math.min(127, Math.round((1 - relY / rect.height) * 126 + 1)));

      const matches = track.notes.filter((n) => {
        if (selectedIds.size > 0 && !selectedIds.has(n.id)) return false;
        const nb = sequencer.refSecToBeats(n.startTime);
        return Math.abs(nb - beat) <= toleranceBeats;
      });
      if (matches.length === 0) return;
      if (!pushedUndo) {
        sequencer.pushUndoSnapshot();
        pushedUndo = true;
      }
      setHoveredVelNote({ id: matches[0].id, velocity: nextVel });
      sequencer.updateNotes(
        track.channel,
        matches.map((m) => ({ id: m.id, velocity: nextVel })),
        false
      );
    };

    paintAt(e.clientX, e.clientY);
    const onMove = (ev: PointerEvent) => paintAt(ev.clientX, ev.clientY);
    const onUp = () => {
      setHoveredVelNote(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const seekFromX = (clientX: number) => {
      const x = Math.max(0, clientX - rect.left);
      const rawBeat = x / pxPerBeat;
      const snapped = snap === 'off' ? rawBeat : snapBeatsValue(rawBeat, snap);
      sequencer.seekBeats(snapped);
    };
    seekFromX(e.clientX);
    const onMove = (ev: PointerEvent) => seekFromX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const pitchRows = useMemo(() => {
    const rows: Array<{ midi: number; label: string; isBlack: boolean; isC: boolean }> = [];
    for (let midi = MAX_MIDI; midi >= MIN_MIDI; midi--) {
      const pc = midi % 12;
      rows.push({
        midi,
        label: midiToNoteName(midi),
        isBlack: BLACK_PCS.has(pc),
        isC: pc === 0,
      });
    }
    return rows;
  }, []);

  const bars = useMemo(() => {
    const count = Math.ceil(totalBeats / 4);
    return Array.from({ length: count }, (_, i) => i);
  }, [totalBeats]);

  const subdivisionsPerBeat = useMemo(() => {
    if (snap === '1/32') return pxPerBeat >= 110 ? 8 : pxPerBeat >= 56 ? 4 : 2;
    if (snap === '1/16') return pxPerBeat >= 56 ? 4 : 2;
    if (snap === '1/8') return 2;
    if (snap === '1/4') return 1;
    return pxPerBeat >= 140 ? 4 : pxPerBeat >= 72 ? 2 : 1;
  }, [snap, pxPerBeat]);

  const effectiveQuantizeGrid: Exclude<QuantizeGrid, 'off'> =
    snap === 'off' ? '1/16' : snap;

  return (
    <section
      aria-label="Piano Roll Note Editor"
      className="flex flex-col h-full min-h-0 bg-[#101318] border border-white/[0.08] rounded-md overflow-hidden"
    >
      {/* Editor Toolbar */}
      <div className="shrink-0 bg-[#151921] border-b border-white/[0.08] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2.5 flex-wrap">
          <select
            aria-label="Editing Track"
            value={track.channel}
            onChange={(e) => onChangeChannel(Number(e.target.value))}
            className="bg-[#1b2029] border border-white/10 rounded px-2 py-1 text-xs font-medium text-amber-300 focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500 cursor-pointer"
          >
            {tracks.map((t) => (
              <option key={t.channel} value={t.channel}>
                Ch {String(t.channel + 1).padStart(2, '0')} · {t.name} ({t.notes.length})
              </option>
            ))}
          </select>

          {/* Select / Draw Tool */}
          <div className="flex items-center bg-[#0c0e12] border border-white/10 rounded p-0.5">
            <button
              type="button"
              onClick={() => setTool('select')}
              title="Select, Move, Marquee & Trim Notes"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-xs transition-colors cursor-pointer ${
                tool === 'select'
                  ? 'bg-[#232934] text-amber-300 font-medium'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <MousePointer className="w-3 h-3" />
              Select
            </button>
            <button
              type="button"
              onClick={() => setTool('draw')}
              title="Click & Drag to Draw Notes"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-xs transition-colors cursor-pointer ${
                tool === 'draw'
                  ? 'bg-[#232934] text-amber-300 font-medium'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Pencil className="w-3 h-3" />
              Draw
            </button>
          </div>

          {/* Snap Grid */}
          <div className="flex items-center gap-1">
            <span className="text-slate-400">Snap</span>
            <select
              aria-label="Snap Grid"
              value={snap}
              onChange={(e) => onChangeQuantize(e.target.value as QuantizeGrid)}
              className="bg-[#0c0e12] border border-white/10 rounded px-1.5 py-1 text-xs font-mono-tabular text-slate-200 focus:outline-none cursor-pointer"
            >
              <option value="off">Off</option>
              <option value="1/4">1/4</option>
              <option value="1/8">1/8</option>
              <option value="1/16">1/16</option>
              <option value="1/32">1/32</option>
            </select>
          </div>

          {/* Zoom Controls */}
          <div className="flex items-center gap-1 bg-[#0c0e12] border border-white/10 rounded px-1 py-0.5">
            <button
              type="button"
              aria-label="Zoom Out"
              onClick={() => setPxPerBeat((z) => Math.max(18, Math.round(z / 1.25)))}
              className="p-1 text-slate-300 hover:text-white cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono-tabular text-[11px] text-slate-400 px-1">
              {Math.round((pxPerBeat / 88) * 100)}%
            </span>
            <button
              type="button"
              aria-label="Zoom In"
              onClick={() => setPxPerBeat((z) => Math.min(260, Math.round(z * 1.25)))}
              className="p-1 text-slate-300 hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Add New Empty Bars / Section Space */}
          <button
            type="button"
            onClick={() => {
              onAddBars();
              window.requestAnimationFrame(() => {
                if (hScrollRef.current) {
                  hScrollRef.current.scrollLeft = hScrollRef.current.scrollWidth;
                }
              });
            }}
            title="Append 4 empty bars to the end of the timeline"
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-amber-300 font-medium cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3 h-3" />
            4 Bars
          </button>
        </div>

        {/* Clipboard, Quantize, Trim & Amplitude Controls */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {avgSelectedVelocity !== null && (
            <div className="flex items-center gap-1.5 bg-[#0c0e12] border border-white/10 rounded px-2 py-0.5 mr-1">
              <span className="text-slate-400">Amp</span>
              <input
                type="range"
                aria-label="Selected Notes Velocity"
                min={1}
                max={127}
                value={avgSelectedVelocity}
                onPointerDown={() => sequencer.pushUndoSnapshot()}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  sequencer.updateNotes(
                    track.channel,
                    Array.from(selectedIds).map((id) => ({ id, velocity: v })),
                    false
                  );
                }}
                className="studio-slider w-16"
              />
              <span className="font-mono-tabular text-amber-300 w-7 text-right">
                {avgSelectedVelocity}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={copySelected}
            disabled={selectedNotes.length === 0}
            title="Copy selected notes (Ctrl/Cmd+C)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Copy className="w-3 h-3" />
            Copy
          </button>

          <button
            type="button"
            onClick={cutSelected}
            disabled={selectedNotes.length === 0}
            title="Cut selected notes (Ctrl/Cmd+X)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Scissors className="w-3 h-3" />
            Cut
          </button>

          <button
            type="button"
            onClick={pasteAtPlayhead}
            disabled={clipboard.length === 0}
            title="Paste copied section at playhead (Ctrl/Cmd+V)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Clipboard className="w-3 h-3" />
            Paste
          </button>

          <button
            type="button"
            onClick={duplicateSelected}
            disabled={selectedNotes.length === 0}
            title="Duplicate selected phrase immediately after selection (Ctrl/Cmd+D)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <CopyPlus className="w-3 h-3" />
            Dup
          </button>

          <button
            type="button"
            onClick={() => {
              const targetIds = selectedIds.size > 0 ? selectedIds : null;
              const moved = sequencer.quantizeNotes(
                track.channel,
                targetIds,
                effectiveQuantizeGrid
              );
              const scope = targetIds ? `${targetIds.size} selected` : 'track';
              if (moved > 0) {
                onNotice(
                  `Quantized ${moved} note${moved === 1 ? '' : 's'} (${scope}) to ${effectiveQuantizeGrid} grid.`
                );
              } else {
                onNotice(`Notes (${scope}) already aligned to ${effectiveQuantizeGrid} grid.`);
              }
            }}
            disabled={track.notes.length === 0}
            title={`Snap selected notes (or whole track) to ${effectiveQuantizeGrid} grid`}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer font-mono-tabular"
          >
            <Grid3X3 className="w-3 h-3" />
            Quantize {effectiveQuantizeGrid}
          </button>

          <button
            type="button"
            onClick={() => {
              if (selectedNotes.length > 0) {
                cropToSelection();
              } else {
                sequencer.trimLeadingSilence(track.channel);
                onNotice('Trimmed leading silence to Bar 1.');
              }
            }}
            disabled={track.notes.length === 0}
            title={
              selectedNotes.length > 0
                ? 'Crop track to selected notes & shift to 01:1'
                : 'Trim leading silence before first note'
            }
            className="px-2 py-1 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-200 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            {selectedNotes.length > 0 ? 'Crop' : 'Trim Start'}
          </button>

          <button
            type="button"
            onClick={() => {
              sequencer.deleteNotes(track.channel, selectedIds);
              setSelectedIds(new Set());
            }}
            disabled={selectedIds.size === 0}
            title="Delete selected notes (Delete / Backspace)"
            className="p-1.5 rounded bg-[#1b2029] hover:bg-red-500/20 border border-white/10 text-slate-300 hover:text-red-300 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <div className="flex items-center gap-0.5 ml-1">
            <button
              type="button"
              onClick={() => sequencer.undo()}
              disabled={!sequencer.canUndo()}
              title="Undo (Ctrl/Cmd+Z)"
              className="p-1.5 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-300 disabled:opacity-30 disabled:pointer-events-none cursor-pointer"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => sequencer.redo()}
              disabled={!sequencer.canRedo()}
              title="Redo (Ctrl/Cmd+Shift+Z)"
              className="p-1.5 rounded bg-[#1b2029] hover:bg-[#242b36] border border-white/10 text-slate-300 disabled:opacity-30 disabled:pointer-events-none cursor-pointer"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Piano Roll Editor"
            className="p-1.5 ml-1 rounded text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Two-Column Synchronized Piano Roll + Velocity Lane */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Gutter: Corner + Pitch Ruler + Velocity Label */}
        <div className="w-16 shrink-0 flex flex-col border-r border-white/[0.08] bg-[#13171e]">
          <div className="h-6 shrink-0 border-b border-white/[0.08] flex items-center justify-center text-[10px] font-mono-tabular text-slate-500">
            Pitch
          </div>

          <div
            ref={pitchRulerRef}
            className="flex-1 min-h-0 overflow-hidden"
          >
            <div style={{ height: GRID_HEIGHT }}>
              {pitchRows.map((row) => (
                <button
                  key={row.midi}
                  type="button"
                  onClick={() => sequencer.auditionNote(track.channel, row.midi, 100, 180)}
                  style={{ height: ROW_HEIGHT }}
                  className={`w-full px-1.5 flex items-center justify-between border-b border-white/[0.04] text-[10px] font-mono-tabular transition-colors cursor-pointer ${
                    row.isBlack
                      ? 'bg-[#0d1015] text-slate-500 hover:text-amber-300'
                      : row.isC
                      ? 'bg-[#1a1f28] text-slate-200 font-semibold hover:text-amber-300'
                      : 'bg-[#151921] text-slate-400 hover:text-amber-300'
                  }`}
                >
                  <span>{row.isC || row.midi % 12 === 5 ? row.label : ''}</span>
                  <span
                    className={`w-1.5 h-2.5 rounded-[1px] ${
                      row.isBlack ? 'bg-slate-700' : 'bg-slate-400/50'
                    }`}
                  />
                </button>
              ))}
            </div>
          </div>

          <div className="h-[76px] shrink-0 border-t border-white/[0.08] bg-[#11151c] px-1.5 py-1 flex flex-col justify-between text-[10px] font-mono-tabular text-slate-400">
            <span>Amp</span>
            <span className="text-[9px] text-slate-500">
              {hoveredVelNote ? `Vel ${hoveredVelNote.velocity}` : '0–127'}
            </span>
          </div>
        </div>

        {/* Right Horizontal Scroll Canvas: Bar Ruler + Note Grid + Velocity Lane */}
        <div
          ref={hScrollRef}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              setPxPerBeat((z) =>
                Math.max(18, Math.min(260, Math.round(z * (e.deltaY < 0 ? 1.12 : 0.89))))
              );
            }
          }}
          className="flex-1 min-w-0 flex flex-col overflow-x-auto overflow-y-hidden studio-scroll bg-[#0b0d11]"
        >
          {/* Bar / Beat Ruler */}
          <div
            onPointerDown={handleRulerPointerDown}
            style={{ width: contentWidth }}
            className="h-6 shrink-0 border-b border-white/[0.08] bg-[#13171e] relative cursor-pointer select-none"
          >
            {bars.map((barIdx) => {
              const barLeft = barIdx * 4 * pxPerBeat;
              return (
                <div
                  key={barIdx}
                  style={{ left: barLeft, width: 4 * pxPerBeat }}
                  className="absolute top-0 bottom-0 border-l border-white/20 flex items-center pl-1.5 text-[10px] font-mono-tabular text-slate-300"
                >
                  <span>{barIdx + 1}</span>
                  {[1, 2, 3].map((b) => (
                    <div
                      key={b}
                      style={{ left: b * pxPerBeat }}
                      className="absolute top-3 bottom-0 border-l border-white/[0.08] pl-1 text-[9px] text-slate-500"
                    >
                      {pxPerBeat >= 64 ? `${barIdx + 1}.${b + 1}` : ''}
                    </div>
                  ))}
                </div>
              );
            })}

            {/* Playhead indicator triangle */}
            <div
              style={{ left: playheadBeats * pxPerBeat - 4 }}
              className="absolute bottom-0 w-0 h-0 border-l-4 border-r-4 border-t-6 border-l-transparent border-r-transparent border-t-amber-400 pointer-events-none"
            />

            {/* End-of-timeline quick extend button */}
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => {
                onAddBars();
                window.requestAnimationFrame(() => {
                  if (hScrollRef.current) {
                    hScrollRef.current.scrollLeft = hScrollRef.current.scrollWidth;
                  }
                });
              }}
              title="Append 4 bars to add a new section"
              className="absolute right-1 top-0.5 bottom-0.5 px-1.5 rounded bg-[#1b2029]/90 hover:bg-[#242b36] border border-white/10 text-[10px] font-medium text-amber-300 inline-flex items-center gap-0.5 cursor-pointer"
            >
              <Plus className="w-2.5 h-2.5" />4 Bars
            </button>
          </div>

          {/* Vertically Scrollable Note Grid */}
          <div
            ref={vScrollRef}
            onScroll={(e) => {
              if (pitchRulerRef.current) {
                pitchRulerRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            style={{ width: contentWidth }}
            className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden studio-scroll relative"
          >
            <div
              ref={gridSurfaceRef}
              onPointerDown={handleGridPointerDown}
              onDoubleClick={handleGridDoubleClick}
              style={{ width: contentWidth, height: GRID_HEIGHT }}
              className={`relative ${tool === 'draw' ? 'cursor-crosshair' : 'cursor-default'}`}
            >
              {/* Pitch Row Stripes */}
              {pitchRows.map((row, idx) => (
                <div
                  key={row.midi}
                  style={{ top: idx * ROW_HEIGHT, height: ROW_HEIGHT }}
                  className={`absolute left-0 right-0 border-b ${
                    row.isC
                      ? 'border-white/[0.09] bg-[#12161e]/70'
                      : row.isBlack
                      ? 'border-white/[0.03] bg-[#0a0c10]/90'
                      : 'border-white/[0.04] bg-[#0f131a]/60'
                  }`}
                />
              ))}

              {/* Vertical Bar & Beat Grid Lines */}
              {Array.from({ length: totalBeats }, (_, beatIdx) => {
                const isBar = beatIdx % 4 === 0;
                return (
                  <div
                    key={beatIdx}
                    style={{ left: beatIdx * pxPerBeat, width: pxPerBeat }}
                    className={`absolute top-0 bottom-0 pointer-events-none border-l ${
                      isBar ? 'border-white/15' : 'border-white/[0.06]'
                    }`}
                  >
                    {subdivisionsPerBeat > 1 &&
                      Array.from({ length: subdivisionsPerBeat - 1 }, (__, sub) => (
                        <div
                          key={sub}
                          style={{ left: ((sub + 1) / subdivisionsPerBeat) * pxPerBeat }}
                          className="absolute top-0 bottom-0 border-l border-white/[0.025]"
                        />
                      ))}
                  </div>
                );
              })}

              {/* Empty Track Hint */}
              {track.notes.length === 0 && (
                <div className="sticky left-4 top-6 inline-block pointer-events-none text-xs text-slate-500 bg-[#13171e]/90 border border-white/[0.06] px-3 py-1.5 rounded">
                  Double-click grid or switch to Draw to add notes, or arm &amp; record live.
                </div>
              )}

              {/* MIDI Note Rectangles */}
              {track.notes.map((n) => {
                if (n.note < MIN_MIDI || n.note > MAX_MIDI) return null;
                const startBeats = sequencer.refSecToBeats(n.startTime);
                const durBeats = sequencer.refSecToBeats(n.duration);
                const left = startBeats * pxPerBeat;
                const width = Math.max(7, durBeats * pxPerBeat);
                const top = (MAX_MIDI - n.note) * ROW_HEIGHT + 1;
                const isSelected = selectedIds.has(n.id);
                const ampAlpha = 0.45 + (n.velocity / 127) * 0.52;

                return (
                  <div
                    key={n.id}
                    onPointerDown={(e) => startNoteDrag(e, n, 'move')}
                    style={{
                      left,
                      top,
                      width,
                      height: ROW_HEIGHT - 2,
                      backgroundColor: isSelected
                        ? `rgba(251, 191, 36, ${Math.min(1, ampAlpha + 0.15)})`
                        : `rgba(245, 158, 11, ${ampAlpha})`,
                    }}
                    className={`group absolute rounded-[2px] flex items-center justify-between overflow-hidden cursor-grab active:cursor-grabbing ${
                      isSelected ? 'ring-1 ring-white z-10' : 'border border-amber-200/30'
                    }`}
                  >
                    {/* Left Trim Handle */}
                    <div
                      onPointerDown={(e) => startNoteDrag(e, n, 'resize-left')}
                      title="Drag to trim note start"
                      className="w-1.5 h-full shrink-0 cursor-ew-resize hover:bg-white/40"
                    />

                    {/* Note Label when wide enough */}
                    {width >= 32 && (
                      <span className="text-[9px] font-mono-tabular font-semibold text-zinc-950 truncate px-0.5 pointer-events-none">
                        {midiToNoteName(n.note)}
                      </span>
                    )}

                    {/* Right Resize Handle */}
                    <div
                      onPointerDown={(e) => startNoteDrag(e, n, 'resize-right')}
                      title="Drag to shorten/lengthen note"
                      className="w-2 h-full shrink-0 cursor-ew-resize hover:bg-white/45"
                    />
                  </div>
                );
              })}

              {/* Marquee Selection Box */}
              {marquee && (
                <div
                  style={{
                    left: Math.min(marquee.x1, marquee.x2),
                    top: Math.min(marquee.y1, marquee.y2),
                    width: Math.abs(marquee.x2 - marquee.x1),
                    height: Math.abs(marquee.y2 - marquee.y1),
                  }}
                  className="absolute z-20 bg-amber-400/15 border border-amber-400/80 pointer-events-none"
                />
              )}

              {/* Playhead Line */}
              <div
                style={{ left: playheadBeats * pxPerBeat }}
                className="absolute top-0 bottom-0 w-[1.5px] bg-white/80 z-20 pointer-events-none"
              />
            </div>
          </div>

          {/* Synchronized Velocity / Amplitude Lane */}
          <div
            ref={velSurfaceRef}
            onPointerDown={handleVelocityLanePointerDown}
            style={{ width: contentWidth }}
            className="h-[76px] shrink-0 border-t border-white/[0.08] bg-[#0e1116] relative cursor-ns-resize"
          >
            {/* Reference guide lines at 25%, 50%, 75% */}
            <div className="absolute left-0 right-0 top-1/4 border-t border-white/[0.04] pointer-events-none" />
            <div className="absolute left-0 right-0 top-1/2 border-t border-white/[0.06] pointer-events-none" />
            <div className="absolute left-0 right-0 top-3/4 border-t border-white/[0.04] pointer-events-none" />

            {/* Bar dividers */}
            {bars.map((barIdx) => (
              <div
                key={barIdx}
                style={{ left: barIdx * 4 * pxPerBeat }}
                className="absolute top-0 bottom-0 border-l border-white/[0.08] pointer-events-none"
              />
            ))}

            {/* Velocity stems */}
            {track.notes.map((n) => {
              const left = sequencer.refSecToBeats(n.startTime) * pxPerBeat;
              const pct = Math.max(4, Math.min(100, (n.velocity / 127) * 100));
              const isSelected = selectedIds.has(n.id);

              return (
                <div
                  key={n.id}
                  onPointerDown={(e) => startVelocityDrag(e, n)}
                  title={`${midiToNoteName(n.note)} · Velocity ${n.velocity}`}
                  style={{ left: left - 3 }}
                  className="absolute top-0 bottom-0 w-2.5 flex flex-col justify-end items-center cursor-ns-resize group"
                >
                  <div
                    style={{ height: `${pct}%` }}
                    className={`w-[3px] rounded-t-xs transition-colors ${
                      isSelected
                        ? 'bg-amber-300'
                        : 'bg-amber-500/70 group-hover:bg-amber-400'
                    }`}
                  >
                    <div
                      className={`w-2 h-1.5 -ml-[2.5px] rounded-[1px] ${
                        isSelected ? 'bg-white' : 'bg-amber-300'
                      }`}
                    />
                  </div>
                </div>
              );
            })}

            {/* Playhead in Velocity Lane */}
            <div
              style={{ left: playheadBeats * pxPerBeat }}
              className="absolute top-0 bottom-0 w-[1.5px] bg-white/75 pointer-events-none"
            />
          </div>
        </div>
      </div>
    </section>
  );
}
