'use client';

import React, { useEffect, useRef, useState } from 'react';
import { formatDuration, formatFileSize } from '@/lib/utils';
import { GripIcon } from '@/components/ui/icons';

// Rows are keyed by File identity rather than position, so a moved file keeps its
// row: its length is not read again, and keyboard focus stays on the button that
// moved it.
const rowKeys = new WeakMap<File, number>();
let nextRowKey = 0;
function rowKey(file: File): number {
  let key = rowKeys.get(file);
  if (key === undefined) {
    key = nextRowKey++;
    rowKeys.set(file, key);
  }
  return key;
}

/** The file's length in seconds once the browser has read it, else null. */
function useAudioDuration(file: File): number | null {
  const [duration, setDuration] = useState<number | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let revoked = false;
    const revoke = () => { if (!revoked) { revoked = true; URL.revokeObjectURL(url); } };
    audio.onloadedmetadata = () => { setDuration(audio.duration); revoke(); };
    audio.onerror = () => revoke();
    audio.src = url;
    return () => {
      audio.onloadedmetadata = null;
      revoke();
    };
  }, [file]);
  return duration;
}

const iconButton: React.CSSProperties = {
  width: 30, height: 30, borderRadius: 'var(--radius)',
  border: '1px solid var(--line-2)', background: 'var(--surface)',
  color: 'var(--ink-2)', fontFamily: 'var(--mono)', fontSize: 13,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
};

// Rows measured when a drag starts. Nothing else moves them while it lasts, so the
// pointer's travel alone says where the dragged row is.
interface Drag {
  from: number;
  startY: number;
  y: number;
  mids: number[];
  top: number;
  bottom: number;
  firstTop: number;
  lastBottom: number;
}

/**
 * The dragged row's offset with the pointer at y, kept inside the list, and the
 * position it would land on: it passes a row once its leading edge crosses that
 * row's middle, so the last position is reachable at the clamp whatever the heights.
 */
function placement(d: Drag, y: number): { dy: number; to: number } {
  const dy = Math.min(Math.max(y - d.startY, d.firstTop - d.top), d.lastBottom - d.bottom);
  const below = d.mids.filter((m, j) => j > d.from && m <= d.bottom + dy).length;
  const above = d.mids.filter((m, j) => j < d.from && m >= d.top + dy).length;
  return { dy, to: d.from + below - above };
}

function OrderRow({
  file, position, count, offset, lifted, shifting, onMove, onRemove, onDragStart, onDragMove, onDragEnd, onDragCancel,
}: {
  file: File;
  position: number;
  count: number;
  /** How far the row is drawn from its place while a row is dragged. */
  offset: number;
  lifted: boolean;
  /** Another row is being dragged: this one slides aside to show where it lands. */
  shifting: boolean;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
  onDragStart: (y: number) => void;
  onDragMove: (y: number) => void;
  onDragEnd: (y: number) => void;
  onDragCancel: () => void;
}) {
  const duration = useAudioDuration(file);
  const buttons: { label: string; text: string; disabled: boolean; onClick: () => void }[] = [
    { label: `Flyt ${file.name} op`, text: '↑', disabled: position === 0, onClick: () => onMove(-1) },
    { label: `Flyt ${file.name} ned`, text: '↓', disabled: position === count - 1, onClick: () => onMove(1) },
    { label: `Fjern ${file.name}`, text: '×', disabled: count === 1, onClick: onRemove },
  ];
  return (
    <li
      className={shifting ? 'upload-order-shift' : undefined}
      style={{
        display: 'grid', gridTemplateColumns: '16px 28px 1fr auto auto auto', alignItems: 'center', gap: 14,
        padding: '12px 16px', borderTop: position === 0 ? 'none' : '1px solid var(--line)',
        fontFamily: 'var(--mono)', fontSize: 12.5,
        transform: offset ? `translateY(${offset}px)` : undefined,
        position: 'relative', zIndex: lifted ? 1 : undefined,
        background: lifted ? 'var(--surface)' : undefined,
        boxShadow: lifted ? '0 6px 20px rgba(0,0,0,0.12)' : undefined,
      }}
    >
      {/* Only the grip starts a drag, so a swipe anywhere else on the row still
          scrolls the page on a touch screen. The negative margin widens the target
          without moving the column. The ↑/↓ buttons are the keyboard path. */}
      <span
        title="Træk for at flytte"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          // Keeps the browser from selecting text as the pointer moves.
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          onDragStart(e.clientY);
        }}
        onPointerMove={(e) => onDragMove(e.clientY)}
        onPointerUp={(e) => onDragEnd(e.clientY)}
        onPointerCancel={onDragCancel}
        style={{
          display: 'flex', padding: 8, margin: -8, color: 'var(--muted-2)',
          cursor: lifted ? 'grabbing' : 'grab', touchAction: 'none', userSelect: 'none',
        }}
      >
        <GripIcon />
      </span>
      <span style={{ color: 'var(--muted-2)', fontVariantNumeric: 'tabular-nums' }}>
        {String(position + 1).padStart(2, '0')}
      </span>
      <span style={{ color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {file.name}
      </span>
      <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
        {duration === null ? '…' : formatDuration(duration)}
      </span>
      <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{formatFileSize(file.size)}</span>
      <span style={{ display: 'flex', gap: 6 }}>
        {buttons.map((b) => (
          <button
            key={b.label}
            type="button"
            aria-label={b.label}
            title={b.label}
            disabled={b.disabled}
            onClick={b.onClick}
            style={{ ...iconButton, cursor: b.disabled ? 'default' : 'pointer', opacity: b.disabled ? 0.4 : 1 }}
          >
            {b.text}
          </button>
        ))}
      </span>
    </li>
  );
}

interface Props {
  files: File[];
  onChange: (files: File[]) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * The step between picking several audio files and transcribing them: the files
 * are one meeting recorded in parts, joined in the order shown here.
 */
export function UploadOrderList({ files, onChange, onConfirm, onCancel }: Props) {
  const [announcement, setAnnouncement] = useState('');
  const [drag, setDrag] = useState<Drag | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const dragging = drag !== null;

  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrag(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dragging]);

  function move(from: number, to: number) {
    const next = [...files];
    const [file] = next.splice(from, 1);
    next.splice(to, 0, file);
    onChange(next);
    setAnnouncement(`${file.name} er flyttet til plads ${to + 1} af ${files.length}.`);
  }

  function startDrag(from: number, y: number) {
    const rects = Array.from(listRef.current!.children, (li) => li.getBoundingClientRect());
    setDrag({
      from, startY: y, y,
      mids: rects.map((r) => r.top + r.height / 2),
      top: rects[from].top, bottom: rects[from].bottom,
      firstTop: rects[0].top, lastBottom: rects[rects.length - 1].bottom,
    });
  }

  // Placed from the pointerup's own position rather than the last rendered one: a
  // pointermove just before it may not have rendered yet.
  function endDrag(y: number) {
    if (!drag) return;
    const { to } = placement(drag, y);
    setDrag(null);
    if (to !== drag.from) move(drag.from, to);
  }

  const placed = drag && placement(drag, drag.y);
  const height = drag ? drag.bottom - drag.top : 0;
  function offsetOf(i: number): number {
    if (!drag || !placed) return 0;
    if (i === drag.from) return placed.dy;
    if (drag.from < i && i <= placed.to) return -height;
    if (placed.to <= i && i < drag.from) return height;
    return 0;
  }

  return (
    <div style={{ minHeight: 'calc(100vh - 56px)', padding: '48px 48px 96px' }}>
      <div style={{ maxWidth: 720, margin: '0 auto' }}>
        <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)', letterSpacing: 0.4 }}>
          {files.length} lydfiler · vælg rækkefølgen
        </div>
        <p style={{ margin: '10px 0 0', fontSize: 22, fontWeight: 300, color: 'var(--ink)', lineHeight: 1.45 }}>
          Filerne samles til én optagelse i rækkefølgen herunder.
        </p>

        {/* Only while a row is dragged: after the drop the rows swap places in the
            DOM, and a transition then would slide them from where they were drawn. */}
        <style>{`
          .upload-order-shift { transition: transform 150ms ease-out; }
          @media (prefers-reduced-motion: reduce) { .upload-order-shift { transition: none; } }
        `}</style>
        <ol
          ref={listRef}
          style={{
            margin: '26px 0 0', padding: 0, listStyle: 'none',
            border: '1px solid var(--line-2)', borderRadius: 'var(--radius)', background: 'var(--surface)',
            overflow: 'hidden',
          }}
        >
          {files.map((file, i) => (
            <OrderRow
              key={rowKey(file)}
              file={file}
              position={i}
              count={files.length}
              offset={offsetOf(i)}
              lifted={drag?.from === i}
              shifting={dragging && drag.from !== i}
              onMove={(by) => move(i, i + by)}
              onRemove={() => onChange(files.filter((_, j) => j !== i))}
              onDragStart={(y) => startDrag(i, y)}
              onDragMove={(y) => setDrag((d) => d && { ...d, y })}
              onDragEnd={endDrag}
              onDragCancel={() => setDrag(null)}
            />
          ))}
        </ol>
        <div role="status" aria-live="polite" className="sr-only">{announcement}</div>

        <div style={{
          marginTop: 36, paddingTop: 22, borderTop: '1px solid var(--line)',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        }}>
          <button
            type="button"
            onClick={onCancel}
            style={{
              fontFamily: 'var(--mono)', fontSize: 12, padding: '7px 14px', borderRadius: 'var(--radius)',
              border: '1px solid var(--line-2)', background: 'var(--surface)', color: 'var(--ink-2)', cursor: 'pointer',
            }}
          >
            annullér
          </button>
          <button
            type="button"
            onClick={onConfirm}
            style={{
              fontFamily: 'var(--mono)', fontSize: 13, padding: '10px 18px', borderRadius: 'var(--radius)',
              border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer',
            }}
          >
            saml og transskribér →
          </button>
        </div>
      </div>
    </div>
  );
}
