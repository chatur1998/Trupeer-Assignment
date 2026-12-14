import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import { type Annotation, type AssetDTO, viewRect } from '@studio/shared';
import { paths } from '../config.js';

/** Bump when the baking algorithm changes so stale cached bitmaps are not reused. */
const BAKE_VERSION = 2;

type Blur = Extract<Annotation, { type: 'blur' }>;

export interface BakedImage {
  /** URL the print page loads the bitmap from. */
  href: string;
}

/**
 * Produce the bitmap that goes into the PDF.
 *
 * Why bake at all, when the editor renders blur/crop live with SVG? Because a PDF
 * embeds the full source image: a live SVG blur over an embedded original is just a
 * visual overlay, and anyone can extract the un-blurred IBAN with `pdfimages`.
 * Baking burns blurs into the pixels and drops cropped-away pixels entirely, at the
 * ORIGINAL resolution, so redaction is real and sharpness is untouched. Annotations
 * other than blur stay vectors on top (crisp + selectable text).
 *
 * The blur matches the editor's SVG feGaussianBlur: same sigma, sampled with the same
 * 3σ padding around the region, then clipped to the region.
 */
export async function bakeImage(asset: AssetDTO, sourcePath: string, sourceSha: string): Promise<BakedImage> {
  const blurs = asset.edits.annotations.filter((a): a is Blur => a.type === 'blur');
  if (!asset.edits.crop && blurs.length === 0) {
    return { href: `/api/assets/${asset.id}/original?v=${sourceSha.slice(0, 12)}` };
  }
  const v = viewRect(asset, asset.edits);
  const ext = asset.mime === 'image/jpeg' ? 'jpg' : 'png';
  const key = crypto
    .createHash('sha256')
    .update(JSON.stringify({ BAKE_VERSION, sourceSha, crop: v, blurs: blurs.map(({ x, y, w, h, strength }) => [x, y, w, h, strength]) }))
    .digest('hex')
    .slice(0, 32);
  const fileName = `${key}.${ext}`;
  const out = path.join(paths.baked, fileName);
  if (fs.existsSync(out)) return { href: `/api/baked/${fileName}` };

  fs.mkdirSync(paths.baked, { recursive: true });
  // Flatten to a single frame, keep alpha (transparent diagrams stay transparent).
  let base = sharp(sourcePath, { animated: false }).ensureAlpha();
  const W = asset.width;
  const H = asset.height;

  if (blurs.length) {
    const raw = await base.raw().toBuffer({ resolveWithObject: true });
    const composites: OverlayOptions[] = [];
    for (const b of blurs) {
      const r = clampRect(b, W, H);
      if (!r) continue;
      const pad = Math.ceil(b.strength * 3);
      const outer = clampRect({ x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 }, W, H)!;
      const blurred = await sharp(raw.data, { raw: raw.info })
        .extract({ left: outer.x, top: outer.y, width: outer.w, height: outer.h })
        .blur(Math.max(0.3, b.strength))
        .extract({ left: r.x - outer.x, top: r.y - outer.y, width: r.w, height: r.h })
        .png()
        .toBuffer();
      composites.push({ input: blurred, left: r.x, top: r.y });
    }
    base = sharp(raw.data, { raw: raw.info }).composite(composites);
    // composite() + extract() in one pipeline applies extract first; materialize.
    base = sharp(await base.png({ compressionLevel: 1 }).toBuffer());
  }

  const c = clampRect(v, W, H)!;
  if (c.x !== 0 || c.y !== 0 || c.w !== W || c.h !== H) {
    base = base.extract({ left: c.x, top: c.y, width: c.w, height: c.h });
  }
  const encoded =
    ext === 'jpg'
      ? base.flatten({ background: '#ffffff' }).jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      : base.png({ compressionLevel: 6, adaptiveFiltering: false });
  const tmp = `${out}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await encoded.toFile(tmp);
  await fs.promises.rename(tmp, out);
  return { href: `/api/baked/${fileName}` };
}

/** Integer pixel rect inside the image, or null if it doesn't overlap. */
function clampRect(r: { x: number; y: number; w: number; h: number }, W: number, H: number) {
  const x1 = Math.max(0, Math.floor(r.x));
  const y1 = Math.max(0, Math.floor(r.y));
  const x2 = Math.min(W, Math.ceil(r.x + r.w));
  const y2 = Math.min(H, Math.ceil(r.y + r.h));
  if (x2 - x1 < 1 || y2 - y1 < 1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}
