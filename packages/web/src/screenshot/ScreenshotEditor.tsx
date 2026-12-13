import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  MousePointer2, Square, Circle, MoveUpRight, Type, Droplets, Crop, Undo2, Redo2, Trash2, RotateCcw, X, Check, Loader2,
} from 'lucide-react';
import {
  type Annotation, type AssetDTO, type ImageEdits, type Rect,
  defaultsFor, normalizeRect, renderAnnotatedSvg, round2, viewRect, TEXT_LINE_HEIGHT,
} from '@studio/shared';
import { useHistory } from './history';
import {
  HANDLES, type Handle, type Pt, boundsOf, clampToImage, handleCursor, handlePoint, newId, rectFromPoints, resizeRect, translate,
} from './geometry';
import { api, ApiError } from '../lib/api';
import { assetStore } from '../lib/assetStore';
import { toast } from '../components/Toasts';

type Tool = 'select' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'blur' | 'crop';

const TOOLS: { id: Tool; label: string; key: string; Icon: typeof Square }[] = [
  { id: 'select', label: 'Select & move', key: 'V', Icon: MousePointer2 },
  { id: 'rect', label: 'Rectangle', key: 'R', Icon: Square },
  { id: 'ellipse', label: 'Ellipse', key: 'O', Icon: Circle },
  { id: 'arrow', label: 'Arrow', key: 'A', Icon: MoveUpRight },
  { id: 'text', label: 'Text', key: 'T', Icon: Type },
  { id: 'blur', label: 'Blur (redact)', key: 'B', Icon: Droplets },
  { id: 'crop', label: 'Crop', key: 'C', Icon: Crop },
];

const COLORS = ['#ef4444', '#6a4cff', '#f59e0b', '#16a34a', '#2563eb', '#111827', '#ffffff'];
const SIZES = [
  { id: 's', label: 'S', k: 0.6 },
  { id: 'm', label: 'M', k: 1 },
  { id: 'l', label: 'L', k: 1.8 },
] as const;

type Drag =
  | { kind: 'create'; start: Pt; id: string }
  | { kind: 'move'; start: Pt; id: string; orig: Annotation }
  | { kind: 'resize'; id: string; handle: Handle; orig: Annotation }
  | { kind: 'arrow-end'; id: string; end: 1 | 2 }
  | { kind: 'crop-new'; start: Pt }
  | { kind: 'crop-move'; start: Pt; orig: Rect }
  | { kind: 'crop-resize'; handle: Handle; orig: Rect };

interface Props {
  asset: AssetDTO;
  documentId: string;
  onClose: () => void;
}

export function ScreenshotEditor({ asset, documentId, onClose }: Props) {
  const hist = useHistory<ImageEdits>(asset.edits);
  const edits = hist.present;
  const defaults = useMemo(() => defaultsFor(asset), [asset]);
  const [tool, setTool] = useState<Tool>('select');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [color, setColor] = useState(COLORS[0]);
  const [size, setSize] = useState<(typeof SIZES)[number]['id']>('m');
  const [editingText, setEditingText] = useState<{ id: string; value: string; isNew: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [measured, setMeasured] = useState<Record<string, Rect>>({});
  const drag = useRef<Drag | null>(null);
  const overlayRef = useRef<SVGSVGElement>(null);
  const baseRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ w: 800, h: 600 });

  const k = SIZES.find((s) => s.id === size)!.k;
  const full: Rect = { x: 0, y: 0, w: asset.width, h: asset.height };
  const cropMode = tool === 'crop';
  const view = cropMode ? full : viewRect(asset, edits);
  const scale = Math.min(stageSize.w / view.w, stageSize.h / view.h);
  const px = 1 / scale; // one screen pixel in image units
  const dirty = JSON.stringify(edits) !== JSON.stringify(asset.edits);
  const selected = edits.annotations.find((a) => a.id === selectedId) ?? null;

  // ── layout ─────────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStageSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── rendering through the SAME function the document and PDF use ──────
  const renderEdits: ImageEdits = useMemo(() => {
    let anns = edits.annotations;
    if (editingText) anns = anns.map((a) => (a.id === editingText.id && a.type === 'text' ? { ...a, text: '' } : a));
    return { ...edits, crop: cropMode ? null : edits.crop, annotations: anns };
  }, [edits, cropMode, editingText]);
  const svg = useMemo(
    () => renderAnnotatedSvg(asset, renderEdits, { idPrefix: 'ssed', imageHref: asset.url }),
    [asset, renderEdits],
  );

  // Measure text annotations from the real rendered SVG for exact selection boxes.
  useLayoutEffect(() => {
    const root = baseRef.current;
    if (!root) return;
    const next: Record<string, Rect> = {};
    root.querySelectorAll<SVGTextElement>('text[data-id]').forEach((t) => {
      const b = t.getBBox();
      if (b.width > 0) next[t.dataset.id!] = { x: b.x, y: b.y, w: b.width, h: b.height };
    });
    setMeasured(next);
  }, [svg]);

  // ── helpers ────────────────────────────────────────────────────────────
  const toImage = useCallback((e: { clientX: number; clientY: number }): Pt => {
    const svgEl = overlayRef.current!;
    const pt = svgEl.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svgEl.getScreenCTM()!.inverse());
    return { x: round2(p.x), y: round2(p.y) };
  }, []);

  const updateAnn = (id: string, fn: (a: Annotation) => Annotation, transient = false) => {
    const next = { ...edits, annotations: edits.annotations.map((a) => (a.id === id ? fn(a) : a)) };
    if (transient) hist.transient(next);
    else hist.set(next);
  };

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    hist.set({ ...edits, annotations: edits.annotations.filter((a) => a.id !== selectedId) });
    setSelectedId(null);
  }, [selectedId, edits, hist]);

  // Ref guard: pointerdown and textarea blur can both try to finish the same edit.
  const editingRef = useRef(editingText);
  editingRef.current = editingText;
  const finishText = useCallback(
    (cancel = false) => {
      const current = editingRef.current;
      if (!current) return;
      editingRef.current = null;
      const { id, value, isNew } = current;
      setEditingText(null);
      const text = value.replace(/\s+$/, '');
      if (!text || (cancel && isNew)) {
        hist.set({ ...edits, annotations: edits.annotations.filter((a) => a.id !== id) });
        setSelectedId(null);
        return;
      }
      if (!cancel) updateAnn(id, (a) => (a.type === 'text' ? { ...a, text } : a));
      setSelectedId(id);
      setTool('select'); // like shapes: after placing text, the next click selects rather than adds another box
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editingText, edits],
  );

  // ── pointer interactions ───────────────────────────────────────────────
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // No native mousedown side-effects (focus changes would instantly blur a
    // just-opened text field; no accidental text selection while dragging).
    e.preventDefault();
    if (editingText) {
      finishText();
      return;
    }
    const p = toImage(e);
    const target = e.target as Element;
    const handle = target.getAttribute('data-handle') as Handle | '1' | '2' | null;
    const hitId = target.closest('[data-hit]')?.getAttribute('data-hit') ?? null;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);

    if (cropMode) {
      const crop = edits.crop ?? full;
      hist.begin();
      if (handle && handle !== '1' && handle !== '2') drag.current = { kind: 'crop-resize', handle, orig: crop };
      // With no crop yet, dragging anywhere draws one (the full-image frame isn't "grabbable").
      else if (edits.crop && target.getAttribute('data-crop') === 'body') drag.current = { kind: 'crop-move', start: p, orig: crop };
      else drag.current = { kind: 'crop-new', start: p };
      return;
    }

    if (tool === 'select') {
      if (handle && selected) {
        hist.begin();
        drag.current =
          handle === '1' || handle === '2'
            ? { kind: 'arrow-end', id: selected.id, end: handle === '1' ? 1 : 2 }
            : { kind: 'resize', id: selected.id, handle, orig: selected };
        return;
      }
      if (hitId) {
        const a = edits.annotations.find((x) => x.id === hitId)!;
        setSelectedId(hitId);
        hist.begin();
        drag.current = { kind: 'move', start: p, id: hitId, orig: a };
        return;
      }
      setSelectedId(null);
      return;
    }

    if (tool === 'text') {
      const id = newId();
      const a: Annotation = { type: 'text', id, x: p.x, y: p.y - (defaults.fontSize * k) / 2, text: '', color, fontSize: round2(defaults.fontSize * k) };
      hist.set({ ...edits, annotations: [...edits.annotations, a] });
      setSelectedId(id);
      setEditingText({ id, value: '', isNew: true });
      return;
    }

    // Shape tools: create a zero-size shape and grow it while dragging.
    const id = newId();
    const sw = round2(defaults.strokeWidth * k);
    let a: Annotation;
    if (tool === 'arrow') a = { type: 'arrow', id, x1: p.x, y1: p.y, x2: p.x, y2: p.y, stroke: color, strokeWidth: sw };
    else if (tool === 'blur') a = { type: 'blur', id, x: p.x, y: p.y, w: 1, h: 1, strength: round2(defaults.blurStrength * k) };
    else a = { type: tool, id, x: p.x, y: p.y, w: 1, h: 1, stroke: color, strokeWidth: sw, fill: false };
    hist.begin();
    hist.transient({ ...edits, annotations: [...edits.annotations, a] });
    setSelectedId(id);
    drag.current = { kind: 'create', start: p, id };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toImage(e);
    switch (d.kind) {
      case 'create':
        updateAnn(d.id, (a) => {
          if (a.type === 'arrow') return { ...a, x2: p.x, y2: p.y };
          let r = rectFromPoints(d.start, p);
          if (e.shiftKey) {
            const s = Math.max(r.w, r.h);
            r = { x: p.x < d.start.x ? d.start.x - s : d.start.x, y: p.y < d.start.y ? d.start.y - s : d.start.y, w: s, h: s };
          }
          if (a.type === 'blur') r = clampToImage(r, asset.width, asset.height);
          return { ...a, ...normalizeRect({ ...r, w: Math.max(r.w, 1), h: Math.max(r.h, 1) }) } as Annotation;
        }, true);
        break;
      case 'move':
        hist.transient({
          ...edits,
          annotations: edits.annotations.map((a) => (a.id === d.id ? translate(d.orig, p.x - d.start.x, p.y - d.start.y) : a)),
        });
        break;
      case 'resize':
        updateAnn(d.id, (a) => {
          if (a.type === 'rect' || a.type === 'ellipse' || a.type === 'blur') {
            const r = normalizeRect(resizeRect(boundsOf(d.orig), d.handle, p, 4 * px));
            return { ...a, ...r };
          }
          return a;
        }, true);
        break;
      case 'arrow-end':
        updateAnn(d.id, (a) => (a.type !== 'arrow' ? a : d.end === 1 ? { ...a, x1: p.x, y1: p.y } : { ...a, x2: p.x, y2: p.y }), true);
        break;
      case 'crop-new': {
        const r = clampToImage(rectFromPoints(d.start, p), asset.width, asset.height);
        hist.transient({ ...edits, crop: r.w > 4 && r.h > 4 ? r : edits.crop });
        break;
      }
      case 'crop-move': {
        const nx = Math.min(Math.max(0, d.orig.x + p.x - d.start.x), asset.width - d.orig.w);
        const ny = Math.min(Math.max(0, d.orig.y + p.y - d.start.y), asset.height - d.orig.h);
        hist.transient({ ...edits, crop: { ...d.orig, x: Math.round(nx), y: Math.round(ny) } });
        break;
      }
      case 'crop-resize': {
        const clamped = { x: Math.min(Math.max(p.x, 0), asset.width), y: Math.min(Math.max(p.y, 0), asset.height) };
        hist.transient({ ...edits, crop: clampToImage(resizeRect(d.orig, d.handle, clamped, 16 * px), asset.width, asset.height) });
        break;
      }
    }
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.kind === 'create') {
      const a = edits.annotations.find((x) => x.id === d.id);
      const b = a && boundsOf(a);
      // A click without a drag shouldn't leave an invisible 1px shape behind.
      if (!a || !b || (Math.max(b.w, b.h) < 6 * px)) {
        hist.transient({ ...edits, annotations: edits.annotations.filter((x) => x.id !== d.id) });
        hist.end();
        setSelectedId(null);
        return;
      }
      setTool('select');
    }
    if (d.kind.startsWith('crop') && edits.crop) {
      const c = edits.crop;
      hist.transient({ ...edits, crop: { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.w), h: Math.round(c.h) } });
    }
    hist.end();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const hitId = (e.target as Element).closest('[data-hit]')?.getAttribute('data-hit');
    const a = edits.annotations.find((x) => x.id === hitId);
    if (a?.type === 'text') {
      setSelectedId(a.id);
      setEditingText({ id: a.id, value: a.text, isNew: false });
    }
  };

  // ── style changes apply to the selection (or to the next shape) ────────
  const applyColor = (c: string) => {
    setColor(c);
    if (selected && selected.type !== 'blur') {
      updateAnn(selected.id, (a) => (a.type === 'text' ? { ...a, color: c } : a.type === 'blur' ? a : { ...a, stroke: c }));
    }
  };
  const applySize = (id: (typeof SIZES)[number]['id']) => {
    setSize(id);
    const kk = SIZES.find((s) => s.id === id)!.k;
    if (!selected) return;
    updateAnn(selected.id, (a) => {
      if (a.type === 'text') return { ...a, fontSize: round2(defaults.fontSize * kk) };
      if (a.type === 'blur') return { ...a, strength: round2(defaults.blurStrength * kk) };
      return { ...a, strokeWidth: round2(defaults.strokeWidth * kk) };
    });
  };
  const toggleFill = () => {
    if (selected && (selected.type === 'rect' || selected.type === 'ellipse')) updateAnn(selected.id, (a) => ({ ...a, fill: !(a as { fill: boolean }).fill }) as Annotation);
  };

  // ── save / close ───────────────────────────────────────────────────────
  const save = async (force = false) => {
    if (editingText) finishText();
    setSaving(true);
    try {
      const updated = await api.saveEdits(asset.id, hist.present, asset.editsRevision, documentId, force);
      assetStore.put(updated);
      onClose();
    } catch (e) {
      const err = e as ApiError;
      if (err.isConflict) {
        toast.error('This image was changed in another tab.', { sticky: true, action: { label: 'Overwrite with mine', onClick: () => void save(true) } });
      } else toast.error(`Could not save image edits: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };
  const requestClose = () => (dirty ? setConfirmDiscard(true) : onClose());

  // ── keyboard ───────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editingText) return; // textarea handles its own keys
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) hist.redo();
        else hist.undo();
        return;
      }
      if (meta && e.key.toLowerCase() === 'y') { e.preventDefault(); hist.redo(); return; }
      if (meta && e.key === 'Enter') { e.preventDefault(); void save(); return; }
      if (meta && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); return; }
      if (e.key === 'Enter' && cropMode) { e.preventDefault(); setTool('select'); return; }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (confirmDiscard) setConfirmDiscard(false);
        else if (selectedId) setSelectedId(null);
        else if (tool !== 'select') setTool('select');
        else requestClose();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); deleteSelected(); return; }
      if (e.key.startsWith('Arrow') && selected) {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) * px;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        updateAnn(selected.id, (a) => translate(a, dx, dy));
        return;
      }
      if (!meta && !e.altKey) {
        const t = TOOLS.find((x) => x.key.toLowerCase() === e.key.toLowerCase());
        if (t) { setTool(t.id); if (t.id !== 'select') setSelectedId(null); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ── overlay: hit areas, selection, crop UI ─────────────────────────────
  const hs = 9 * px; // handle size
  const hitStroke = 12 * px;
  const overlay = (
    <>
      {!cropMode &&
        edits.annotations.map((a) => {
          const common = { 'data-hit': a.id, style: { cursor: tool === 'select' ? 'move' : undefined } } as const;
          if (a.type === 'arrow')
            return <line key={a.id} {...common} x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} stroke="transparent" strokeWidth={Math.max(hitStroke, a.strokeWidth * 2)} strokeLinecap="round" />;
          const b = boundsOf(a, measured[a.id]);
          return <rect key={a.id} {...common} x={b.x} y={b.y} width={b.w} height={b.h} fill="transparent" stroke="transparent" strokeWidth={hitStroke} />;
        })}

      {!cropMode && selected && !editingText && <Selection a={selected} measured={measured[selected.id]} px={px} hs={hs} />}

      {cropMode && <CropOverlay crop={edits.crop ?? full} hasCrop={!!edits.crop} full={full} px={px} hs={hs} />}
    </>
  );

  const textAnn = editingText ? (edits.annotations.find((a) => a.id === editingText.id) as Extract<Annotation, { type: 'text' }> | undefined) : undefined;

  const cursor = cropMode ? 'crosshair' : tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'crosshair';

  return (
    <div className="ss-backdrop" role="dialog" aria-modal="true" aria-label="Edit screenshot">
      <div className="ss-modal">
        <header className="ss-top">
          <div className="ss-tools" role="toolbar" aria-label="Tools">
            {TOOLS.map(({ id, label, key, Icon }) => (
              <button
                key={id}
                className={`ss-tool${tool === id ? ' is-active' : ''}`}
                title={`${label} (${key})`}
                aria-label={label}
                aria-pressed={tool === id}
                onClick={() => {
                  if (editingText) finishText();
                  setTool(id);
                  if (id !== 'select') setSelectedId(null);
                }}
              >
                <Icon size={17} />
              </button>
            ))}
          </div>
          <div className="ss-sep" />
          {cropMode ? (
            <div className="ss-props">
              <span className="ss-hint">Drag to crop · drag inside to move · handles to resize</span>
              <button className="btn btn-sm" disabled={!edits.crop} onClick={() => hist.set({ ...edits, crop: null })}>
                <RotateCcw size={14} /> Reset crop
              </button>
              <button className="btn btn-sm btn-primary" onClick={() => setTool('select')}>
                <Check size={14} /> Apply crop
              </button>
            </div>
          ) : (
            <div className="ss-props">
              {selected?.type !== 'blur' && (
                <div className="ss-colors" role="radiogroup" aria-label="Color">
                  {COLORS.map((c) => {
                    const cur = selected ? (selected.type === 'text' ? selected.color : 'stroke' in selected ? selected.stroke : color) : color;
                    return (
                      <button key={c} role="radio" aria-checked={cur === c} aria-label={c} className={`ss-swatch${cur === c ? ' is-active' : ''}`} style={{ background: c }} onClick={() => applyColor(c)} />
                    );
                  })}
                </div>
              )}
              <div className="seg" role="radiogroup" aria-label={selected?.type === 'blur' ? 'Blur strength' : 'Size'}>
                {SIZES.map((s) => (
                  <button key={s.id} role="radio" aria-checked={size === s.id} className={size === s.id ? 'is-active' : ''} onClick={() => applySize(s.id)}>
                    {s.label}
                  </button>
                ))}
              </div>
              {selected && (selected.type === 'rect' || selected.type === 'ellipse') && (
                <button className={`btn btn-sm${selected.fill ? ' is-active' : ''}`} onClick={toggleFill}>Highlight fill</button>
              )}
              {selected && (
                <button className="btn btn-sm btn-ghost-danger" onClick={deleteSelected} title="Delete (⌫)">
                  <Trash2 size={14} /> Delete
                </button>
              )}
            </div>
          )}
          <div className="ss-spacer" />
          <button className="tb-btn" title="Undo (⌘Z)" aria-label="Undo" disabled={!hist.canUndo} onClick={hist.undo}><Undo2 size={16} /></button>
          <button className="tb-btn" title="Redo (⌘⇧Z)" aria-label="Redo" disabled={!hist.canRedo} onClick={hist.redo}><Redo2 size={16} /></button>
          <div className="ss-sep" />
          <button className="btn" onClick={requestClose}>Cancel</button>
          <button className="btn btn-primary" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 size={15} className="spin" /> : <Check size={15} />} Save
          </button>
          <button className="tb-btn" aria-label="Close" onClick={requestClose}><X size={18} /></button>
        </header>

        <div className="ss-stage" ref={stageRef}>
          <div
            className="ss-canvas"
            style={{ width: view.w * scale, height: view.h * scale, cursor }}
          >
            <div ref={baseRef} className="ss-base" dangerouslySetInnerHTML={{ __html: svg }} />
            <svg
              ref={overlayRef}
              className="ss-overlay"
              viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onDoubleClick={onDoubleClick}
            >
              <rect x={view.x} y={view.y} width={view.w} height={view.h} fill="transparent" />
              {overlay}
            </svg>
            {textAnn && editingText && (
              <textarea
                className="ss-textedit"
                autoFocus
                value={editingText.value}
                placeholder="Type…"
                rows={Math.max(1, editingText.value.split('\n').length)}
                style={{
                  left: (textAnn.x - view.x) * scale,
                  top: (textAnn.y - view.y) * scale,
                  fontSize: textAnn.fontSize * scale,
                  lineHeight: TEXT_LINE_HEIGHT,
                  color: textAnn.color,
                  width: Math.max(80, (Math.max(...editingText.value.split('\n').map((l) => l.length), 4) + 2) * textAnn.fontSize * 0.6 * scale),
                }}
                onChange={(e) => setEditingText({ ...editingText, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.preventDefault(); finishText(true); }
                  else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finishText(); }
                }}
                onBlur={() => finishText()}
              />
            )}
          </div>
        </div>

        <footer className="ss-foot">
          <span>{asset.width} × {asset.height}px{edits.crop ? ` · cropped to ${Math.round(edits.crop.w)} × ${Math.round(edits.crop.h)}` : ''} · {edits.annotations.length} annotation{edits.annotations.length === 1 ? '' : 's'}</span>
          <span className="ss-foot-hint">Original is never modified — every edit stays adjustable. Shift = square · Enter = finish text · ⌘S = save</span>
        </footer>

        {confirmDiscard && (
          <div className="ss-confirm" role="alertdialog" aria-label="Discard changes?">
            <p><strong>Discard your changes to this image?</strong></p>
            <div className="row">
              <button className="btn" autoFocus onClick={() => setConfirmDiscard(false)}>Keep editing</button>
              <button className="btn btn-danger" onClick={onClose}>Discard</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Selection({ a, measured, px, hs }: { a: Annotation; measured?: Rect; px: number; hs: number }) {
  if (a.type === 'arrow') {
    return (
      <g className="ss-sel">
        {([1, 2] as const).map((end) => (
          <circle key={end} data-handle={String(end)} cx={end === 1 ? a.x1 : a.x2} cy={end === 1 ? a.y1 : a.y2} r={hs * 0.7} className="ss-handle" strokeWidth={1.5 * px} style={{ cursor: 'grab' }} />
        ))}
      </g>
    );
  }
  const b = boundsOf(a, measured);
  const pad = a.type === 'text' ? 4 * px : 0;
  const r = { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
  return (
    <g className="ss-sel">
      <rect x={r.x} y={r.y} width={r.w} height={r.h} fill="none" className="ss-sel-box" strokeWidth={1.5 * px} strokeDasharray={a.type === 'text' ? `${4 * px} ${3 * px}` : undefined} pointerEvents="none" />
      {a.type !== 'text' &&
        HANDLES.map((h) => {
          const p = handlePoint(r, h);
          return <rect key={h} data-handle={h} x={p.x - hs / 2} y={p.y - hs / 2} width={hs} height={hs} rx={2 * px} className="ss-handle" strokeWidth={1.5 * px} style={{ cursor: handleCursor[h] }} />;
        })}
    </g>
  );
}

function CropOverlay({ crop, hasCrop, full, px, hs }: { crop: Rect; hasCrop: boolean; full: Rect; px: number; hs: number }) {
  const thirdsX = [crop.x + crop.w / 3, crop.x + (2 * crop.w) / 3];
  const thirdsY = [crop.y + crop.h / 3, crop.y + (2 * crop.h) / 3];
  return (
    <g>
      <path
        d={`M0 0H${full.w}V${full.h}H0Z M${crop.x} ${crop.y}V${crop.y + crop.h}H${crop.x + crop.w}V${crop.y}Z`}
        fill="rgba(12, 10, 30, 0.55)"
        fillRule="evenodd"
        pointerEvents="none"
      />
      <rect data-crop="body" x={crop.x} y={crop.y} width={crop.w} height={crop.h} fill="transparent" stroke="#fff" strokeWidth={1.5 * px} style={{ cursor: hasCrop ? 'move' : 'crosshair' }} />
      {thirdsX.map((x) => <line key={x} x1={x} x2={x} y1={crop.y} y2={crop.y + crop.h} stroke="rgba(255,255,255,.45)" strokeWidth={px} pointerEvents="none" />)}
      {thirdsY.map((y) => <line key={y} y1={y} y2={y} x1={crop.x} x2={crop.x + crop.w} stroke="rgba(255,255,255,.45)" strokeWidth={px} pointerEvents="none" />)}
      {HANDLES.map((h) => {
        const p = handlePoint(crop, h);
        return <rect key={h} data-handle={h} x={p.x - hs / 2} y={p.y - hs / 2} width={hs} height={hs} rx={2 * px} className="ss-handle" strokeWidth={1.5 * px} style={{ cursor: handleCursor[h] }} />;
      })}
      <text x={crop.x + 6 * px} y={crop.y - 8 * px} fill="#fff" fontSize={12 * px} fontFamily="Inter, sans-serif" pointerEvents="none">
        {Math.round(crop.w)} × {Math.round(crop.h)}
      </text>
    </g>
  );
}
