/**
 * The ONE renderer for annotated images.
 *
 * The editor surface, the screenshot editor canvas and the PDF print page all call
 * this function, so an annotation can never be in one place on screen and another
 * place in the PDF. Output is a self-contained SVG string whose viewBox is the crop
 * rect (in original pixels); annotations are vectors on top of the bitmap, so they
 * stay razor sharp at any zoom and text inside them is selectable in the PDF.
 */
import type { Annotation, AssetInfo, ImageEdits, Rect } from './edits.js';
import { viewRect } from './edits.js';

export const ANNOTATION_FONT = `Inter, 'Inter Variable', system-ui, sans-serif`;
export const TEXT_LINE_HEIGHT = 1.25;
/** Baseline offset of the first line, as a fraction of font size (Inter ascent). */
export const TEXT_ASCENT = 0.92;

export interface RenderOptions {
  /** Unique per instance on a page – SVG ids (filters, clips) are document-global. */
  idPrefix: string;
  /** href for the original bitmap (live mode). */
  imageHref: string;
  /**
   * Baked mode (used for PDF export): a server-produced bitmap of exactly the crop
   * region with blurs burnt into the pixels. Redacted/cropped-away pixels then never
   * reach the PDF file, where they could otherwise be extracted.
   */
  baked?: { href: string };
  /** Extra attributes on the root <svg>. */
  className?: string;
  title?: string;
}

export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const n = (v: number) => (Math.round(v * 100) / 100).toString();

export function arrowHead(a: Extract<Annotation, { type: 'arrow' }>): string {
  const len = Math.max(a.strokeWidth * 4.5, 12);
  const ang = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
  const spread = Math.PI / 7;
  const p1x = a.x2 - len * Math.cos(ang - spread);
  const p1y = a.y2 - len * Math.sin(ang - spread);
  const p2x = a.x2 - len * Math.cos(ang + spread);
  const p2y = a.y2 - len * Math.sin(ang + spread);
  return `${n(a.x2)},${n(a.y2)} ${n(p1x)},${n(p1y)} ${n(p2x)},${n(p2y)}`;
}

/** Where the line stops so the round cap doesn't poke through the arrowhead tip. */
function arrowShaftEnd(a: Extract<Annotation, { type: 'arrow' }>) {
  const len = Math.max(a.strokeWidth * 4.5, 12) * 0.8;
  const d = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) || 1;
  const t = Math.max(0, (d - len) / d);
  return { x: a.x1 + (a.x2 - a.x1) * t, y: a.y1 + (a.y2 - a.y1) * t };
}

export function renderAnnotation(a: Annotation): string {
  switch (a.type) {
    case 'rect':
      return `<rect data-id="${esc(a.id)}" x="${n(a.x)}" y="${n(a.y)}" width="${n(a.w)}" height="${n(a.h)}" rx="${n(a.strokeWidth)}" fill="${a.fill ? a.stroke : 'none'}" fill-opacity="${a.fill ? 0.18 : 0}" stroke="${a.stroke}" stroke-width="${n(a.strokeWidth)}"/>`;
    case 'ellipse':
      return `<ellipse data-id="${esc(a.id)}" cx="${n(a.x + a.w / 2)}" cy="${n(a.y + a.h / 2)}" rx="${n(a.w / 2)}" ry="${n(a.h / 2)}" fill="${a.fill ? a.stroke : 'none'}" fill-opacity="${a.fill ? 0.18 : 0}" stroke="${a.stroke}" stroke-width="${n(a.strokeWidth)}"/>`;
    case 'arrow': {
      const end = arrowShaftEnd(a);
      return `<g data-id="${esc(a.id)}"><line x1="${n(a.x1)}" y1="${n(a.y1)}" x2="${n(end.x)}" y2="${n(end.y)}" stroke="${a.stroke}" stroke-width="${n(a.strokeWidth)}" stroke-linecap="round"/><polygon points="${arrowHead(a)}" fill="${a.stroke}" stroke="${a.stroke}" stroke-width="${n(a.strokeWidth / 2)}" stroke-linejoin="round"/></g>`;
    }
    case 'text': {
      const lines = a.text.split('\n');
      const tspans = lines
        .map(
          (line, i) =>
            `<tspan x="${n(a.x)}" y="${n(a.y + a.fontSize * TEXT_ASCENT + i * a.fontSize * TEXT_LINE_HEIGHT)}">${esc(line) || ' '}</tspan>`,
        )
        .join('');
      // White halo (paint-order) keeps labels legible on any screenshot without
      // needing text measurement – which would differ between browser and server.
      return `<text data-id="${esc(a.id)}" font-family="${esc(ANNOTATION_FONT)}" font-weight="600" font-size="${n(a.fontSize)}" fill="${a.color}" stroke="#ffffff" stroke-width="${n(a.fontSize * 0.16)}" stroke-linejoin="round" paint-order="stroke" xml:space="preserve">${tspans}</text>`;
    }
    case 'blur':
      return ''; // blurs are rendered in the bitmap layer, see below
  }
}

/** Blur regions as filtered, clipped copies of the bitmap (live mode only). */
function renderLiveBlurs(blurs: Extract<Annotation, { type: 'blur' }>[], asset: AssetInfo, o: RenderOptions) {
  if (!blurs.length) return { defs: '', body: '' };
  let defs = '';
  let body = '';
  blurs.forEach((b, i) => {
    const fid = `${o.idPrefix}-bf${i}`;
    const cid = `${o.idPrefix}-bc${i}`;
    const pad = b.strength * 3;
    defs += `<filter id="${fid}" filterUnits="userSpaceOnUse" x="${n(b.x - pad)}" y="${n(b.y - pad)}" width="${n(b.w + pad * 2)}" height="${n(b.h + pad * 2)}" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${n(b.strength)}" edgeMode="duplicate"/></filter>`;
    defs += `<clipPath id="${cid}"><rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}"/></clipPath>`;
    body += `<g data-id="${esc(b.id)}" clip-path="url(#${cid})"><image href="${esc(o.imageHref)}" x="0" y="0" width="${asset.width}" height="${asset.height}" filter="url(#${fid})" preserveAspectRatio="none"/></g>`;
  });
  return { defs, body };
}

export function renderAnnotatedSvg(asset: AssetInfo, edits: ImageEdits, o: RenderOptions): string {
  const v: Rect = viewRect(asset, edits);
  const blurs = edits.annotations.filter((a): a is Extract<Annotation, { type: 'blur' }> => a.type === 'blur');
  const shapes = edits.annotations.filter((a) => a.type !== 'blur');

  let bitmap: string;
  let defs = `<clipPath id="${o.idPrefix}-view"><rect x="${n(v.x)}" y="${n(v.y)}" width="${n(v.w)}" height="${n(v.h)}"/></clipPath>`;
  if (o.baked) {
    bitmap = `<image href="${esc(o.baked.href)}" x="${n(v.x)}" y="${n(v.y)}" width="${n(v.w)}" height="${n(v.h)}" preserveAspectRatio="none"/>`;
  } else {
    const live = renderLiveBlurs(blurs, asset, o);
    defs += live.defs;
    bitmap = `<image href="${esc(o.imageHref)}" x="0" y="0" width="${asset.width}" height="${asset.height}" preserveAspectRatio="none"/>${live.body}`;
  }

  const title = o.title ? `<title>${esc(o.title)}</title>` : '';
  const cls = o.className ? ` class="${esc(o.className)}"` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg"${cls} viewBox="${n(v.x)} ${n(v.y)} ${n(v.w)} ${n(v.h)}" width="${n(v.w)}" height="${n(v.h)}" preserveAspectRatio="xMidYMid meet" role="img">` +
    title +
    `<defs>${defs}</defs>` +
    `<g clip-path="url(#${o.idPrefix}-view)">${bitmap}${shapes.map(renderAnnotation).join('')}</g>` +
    `</svg>`
  );
}
