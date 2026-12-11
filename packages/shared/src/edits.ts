/**
 * The non-destructive image edit model.
 *
 * Every coordinate is expressed in ORIGINAL image pixels, never in screen pixels.
 * That single rule is what makes edits survive any display size, any crop change,
 * and the trip into the PDF renderer without drift.
 */
import { z } from 'zod';

export const RectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().positive(),
  h: z.number().finite().positive(),
});
export type Rect = z.infer<typeof RectSchema>;

const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const Id = z.string().min(1).max(64);

const BoxShape = RectSchema.extend({
  id: Id,
  stroke: Color,
  strokeWidth: z.number().positive().max(200),
  fill: z.boolean().default(false),
});

export const AnnotationSchema = z.discriminatedUnion('type', [
  BoxShape.extend({ type: z.literal('rect') }),
  BoxShape.extend({ type: z.literal('ellipse') }),
  z.object({
    type: z.literal('arrow'),
    id: Id,
    x1: z.number().finite(),
    y1: z.number().finite(),
    x2: z.number().finite(),
    y2: z.number().finite(),
    stroke: Color,
    strokeWidth: z.number().positive().max(200),
  }),
  z.object({
    type: z.literal('text'),
    id: Id,
    x: z.number().finite(),
    y: z.number().finite(),
    text: z.string().max(2000),
    color: Color,
    fontSize: z.number().positive().max(1000),
  }),
  RectSchema.extend({
    type: z.literal('blur'),
    id: Id,
    strength: z.number().positive().max(200),
  }),
]);
export type Annotation = z.infer<typeof AnnotationSchema>;
export type AnnotationType = Annotation['type'];

export const ImageEditsSchema = z.object({
  version: z.literal(1),
  crop: RectSchema.nullable(),
  annotations: z.array(AnnotationSchema).max(500),
});
export type ImageEdits = z.infer<typeof ImageEditsSchema>;

export const EMPTY_EDITS: ImageEdits = Object.freeze({
  version: 1,
  crop: null,
  annotations: [],
}) as ImageEdits;

export interface AssetInfo {
  id: string;
  width: number;
  height: number;
  mime: string;
  /** URL of the untouched original file. */
  url: string;
}

export function hasEdits(e: ImageEdits | null | undefined): boolean {
  return !!e && (e.crop !== null || e.annotations.length > 0);
}

/** Visible region of the image: the crop, or the full image. */
export function viewRect(asset: Pick<AssetInfo, 'width' | 'height'>, edits: ImageEdits): Rect {
  return edits.crop ?? { x: 0, y: 0, w: asset.width, h: asset.height };
}

/** Normalise a rect drawn in any direction and clamp it to the image bounds. */
export function normalizeRect(r: Rect, bounds?: { width: number; height: number }): Rect {
  let x = r.w < 0 ? r.x + r.w : r.x;
  let y = r.h < 0 ? r.y + r.h : r.y;
  let w = Math.abs(r.w);
  let h = Math.abs(r.h);
  if (bounds) {
    const x2 = Math.min(bounds.width, x + w);
    const y2 = Math.min(bounds.height, y + h);
    x = Math.max(0, x);
    y = Math.max(0, y);
    w = Math.max(1, x2 - x);
    h = Math.max(1, y2 - y);
  }
  return { x: round2(x), y: round2(y), w: round2(w), h: round2(h) };
}

/** Keep persisted numbers short and stable (deterministic output, smaller JSON). */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Sensible tool defaults that scale with the image so a 4K capture and a thumbnail both look right. */
export function defaultsFor(asset: Pick<AssetInfo, 'width' | 'height'>) {
  const base = Math.max(asset.width, asset.height);
  return {
    strokeWidth: Math.max(2, Math.round(base / 400)),
    fontSize: Math.max(14, Math.round(base / 60)),
    blurStrength: Math.max(8, Math.round(base / 110)),
  };
}

export function parseEdits(raw: unknown): ImageEdits {
  const r = ImageEditsSchema.safeParse(raw);
  return r.success ? r.data : { ...EMPTY_EDITS, annotations: [] };
}
