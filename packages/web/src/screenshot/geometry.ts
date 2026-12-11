import { type Annotation, type Rect, TEXT_LINE_HEIGHT, round2 } from '@studio/shared';

export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
export const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export interface Pt {
  x: number;
  y: number;
}

export function handlePoint(r: Rect, h: Handle): Pt {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return {
    x: h.includes('w') ? r.x : h.includes('e') ? r.x + r.w : cx,
    y: h.includes('n') ? r.y : h.includes('s') ? r.y + r.h : cy,
  };
}

export const handleCursor: Record<Handle, string> = {
  nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize',
  n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
};

/** Resize by dragging one handle; flips cleanly if dragged past the opposite edge. */
export function resizeRect(r: Rect, h: Handle, p: Pt, min = 4): Rect {
  let x1 = r.x, y1 = r.y, x2 = r.x + r.w, y2 = r.y + r.h;
  if (h.includes('w')) x1 = p.x;
  if (h.includes('e')) x2 = p.x;
  if (h.includes('n')) y1 = p.y;
  if (h.includes('s')) y2 = p.y;
  const x = Math.min(x1, x2), y = Math.min(y1, y2);
  return { x, y, w: Math.max(min, Math.abs(x2 - x1)), h: Math.max(min, Math.abs(y2 - y1)) };
}

export function rectFromPoints(a: Pt, b: Pt): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

/** Approximate box for text before the DOM has measured it. */
export function estimateTextBox(a: Extract<Annotation, { type: 'text' }>): Rect {
  const lines = a.text.split('\n');
  const longest = Math.max(1, ...lines.map((l) => l.length));
  return { x: a.x, y: a.y, w: longest * a.fontSize * 0.58, h: lines.length * a.fontSize * TEXT_LINE_HEIGHT };
}

export function boundsOf(a: Annotation, measured?: Rect): Rect {
  switch (a.type) {
    case 'rect':
    case 'ellipse':
    case 'blur':
      return { x: a.x, y: a.y, w: a.w, h: a.h };
    case 'arrow':
      return rectFromPoints({ x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 });
    case 'text':
      return measured ?? estimateTextBox(a);
  }
}

export function translate(a: Annotation, dx: number, dy: number): Annotation {
  dx = round2(dx);
  dy = round2(dy);
  if (a.type === 'arrow') return { ...a, x1: round2(a.x1 + dx), y1: round2(a.y1 + dy), x2: round2(a.x2 + dx), y2: round2(a.y2 + dy) };
  return { ...a, x: round2(a.x + dx), y: round2(a.y + dy) } as Annotation;
}

export function clampToImage(r: Rect, W: number, H: number): Rect {
  const x = Math.max(0, Math.min(r.x, W - 1));
  const y = Math.max(0, Math.min(r.y, H - 1));
  return { x, y, w: Math.max(1, Math.min(r.w, W - x)), h: Math.max(1, Math.min(r.h, H - y)) };
}

export const newId = () => Math.random().toString(36).slice(2, 10);
