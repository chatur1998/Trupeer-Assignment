import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp, { type Metadata } from 'sharp';
import { nanoid } from 'nanoid';
import {
  type AssetDTO,
  type ImageEdits,
  EMPTY_EDITS,
  ImageEditsSchema,
  assetUrl,
  normalizeRect,
} from '@studio/shared';
import { type DB, nowIso } from '../db.js';
import { paths } from '../config.js';
import { HttpError, badRequest, notFound } from '../errors.js';

interface AssetRow {
  id: string;
  sha256: string;
  file_name: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  edits_json: string;
  edits_revision: number;
  created_at: string;
}

const FORMATS: Record<string, { mime: string; ext: string }> = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
};

export class AssetService {
  constructor(private db: DB) {
    fs.mkdirSync(paths.blobs, { recursive: true });
  }

  /**
   * Store an uploaded image. The bytes are content-addressed on disk (identical
   * uploads share one blob) but every upload gets its OWN asset row, so editing
   * one copy of a screenshot never changes another.
   */
  async create(input: Buffer): Promise<AssetDTO> {
    let buf = input;
    let meta: Metadata;
    try {
      meta = await sharp(buf, { animated: true }).metadata();
    } catch {
      throw badRequest('That file is not a supported image.');
    }
    const fmt = meta.format && FORMATS[meta.format];
    if (!fmt) throw badRequest(`Unsupported image format "${meta.format ?? 'unknown'}". Use PNG, JPEG, WebP or GIF.`);
    if (!meta.width || !meta.height) throw badRequest('Could not read image dimensions.');
    if (meta.width * meta.height > 120_000_000) throw badRequest('Image is too large (over 120 megapixels).');

    // Phone photos carry EXIF rotation; bake it in so every renderer agrees on "up".
    if (meta.orientation && meta.orientation !== 1 && fmt.ext !== 'gif') {
      buf = await sharp(buf).rotate().toBuffer();
      meta = await sharp(buf).metadata();
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const fileName = `${sha256}.${fmt.ext}`;
    const filePath = path.join(paths.blobs, fileName);
    if (!fs.existsSync(filePath)) {
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmp, buf);
      await fs.promises.rename(tmp, filePath); // atomic: never a half-written blob
    }

    const row: AssetRow = {
      id: nanoid(12),
      sha256,
      file_name: fileName,
      mime: fmt.mime,
      width: meta.width!,
      height: meta.pageHeight && meta.pages && meta.pages > 1 ? meta.pageHeight : meta.height!,
      bytes: buf.length,
      edits_json: JSON.stringify(EMPTY_EDITS),
      edits_revision: 0,
      created_at: nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO assets (id, sha256, file_name, mime, width, height, bytes, edits_json, edits_revision, created_at)
         VALUES (@id, @sha256, @file_name, @mime, @width, @height, @bytes, @edits_json, @edits_revision, @created_at)`,
      )
      .run(row);
    return toDto(row);
  }

  /**
   * A new, independent asset for the same image: shares the immutable file on disk
   * (no bytes copied), copies the current edits. Used when an image is pasted or a
   * document duplicated, so the copy can be edited without affecting the source.
   */
  clone(id: string): AssetDTO {
    const src = this.row(id);
    const row: AssetRow = { ...src, id: nanoid(12), edits_revision: 0, created_at: nowIso() };
    this.db
      .prepare(
        `INSERT INTO assets (id, sha256, file_name, mime, width, height, bytes, edits_json, edits_revision, created_at)
         VALUES (@id, @sha256, @file_name, @mime, @width, @height, @bytes, @edits_json, @edits_revision, @created_at)`,
      )
      .run(row);
    return toDto(row);
  }

  get(id: string): AssetDTO {
    return toDto(this.row(id));
  }

  /** Bulk lookup; unknown ids are silently skipped (e.g. an image from another app). */
  getMany(ids: string[]): AssetDTO[] {
    if (!ids.length) return [];
    const rows = this.db
      .prepare(`SELECT * FROM assets WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as AssetRow[];
    return rows.map(toDto);
  }

  filePath(id: string): { path: string; mime: string; sha256: string } {
    const r = this.row(id);
    return { path: path.join(paths.blobs, r.file_name), mime: r.mime, sha256: r.sha256 };
  }

  /**
   * Save edits with optimistic concurrency: the client says which revision it
   * edited; if someone else saved in between we refuse rather than clobber.
   */
  updateEdits(id: string, raw: unknown, baseRevision: number, force = false): AssetDTO {
    const parsed = ImageEditsSchema.safeParse(raw);
    if (!parsed.success) throw badRequest(`Invalid edits: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!force && row.edits_revision !== baseRevision) {
        throw new HttpError(409, 'This image was changed elsewhere.', 'conflict', { current: toDto(row) });
      }
      const edits = sanitize(parsed.data, row);
      this.db
        .prepare(`UPDATE assets SET edits_json = ?, edits_revision = edits_revision + 1 WHERE id = ?`)
        .run(JSON.stringify(edits), id);
      return toDto(this.row(id));
    })();
  }

  /** Used by version restore: set edits unconditionally, skipping assets that no longer exist. */
  restoreEdits(map: Record<string, ImageEdits>) {
    const stmt = this.db.prepare(
      `UPDATE assets SET edits_json = ?, edits_revision = edits_revision + 1 WHERE id = ? AND edits_json != ?`,
    );
    for (const [id, edits] of Object.entries(map)) {
      const json = JSON.stringify(edits);
      stmt.run(json, id, json);
    }
  }

  private row(id: string): AssetRow {
    const r = this.db.prepare(`SELECT * FROM assets WHERE id = ?`).get(id) as AssetRow | undefined;
    if (!r) throw notFound('Image');
    return r;
  }
}

/** Clamp the crop to the image so a stale client can't persist an impossible crop. */
function sanitize(e: ImageEdits, r: AssetRow): ImageEdits {
  const bounds = { width: r.width, height: r.height };
  // Crops snap to whole pixels so the baked PDF bitmap and the live SVG agree exactly.
  let crop = e.crop ? intRect(normalizeRect(e.crop, bounds), bounds) : null;
  if (crop && crop.x === 0 && crop.y === 0 && crop.w === r.width && crop.h === r.height) crop = null;
  return { version: 1, crop, annotations: e.annotations };
}

function intRect(r: { x: number; y: number; w: number; h: number }, b: { width: number; height: number }) {
  const x = Math.max(0, Math.round(r.x));
  const y = Math.max(0, Math.round(r.y));
  const w = Math.max(1, Math.min(b.width - x, Math.round(r.w)));
  const h = Math.max(1, Math.min(b.height - y, Math.round(r.h)));
  return { x, y, w, h };
}

function toDto(r: AssetRow): AssetDTO {
  return {
    id: r.id,
    width: r.width,
    height: r.height,
    mime: r.mime,
    url: `${assetUrl(r.id)}/original?v=${r.sha256.slice(0, 12)}`,
    edits: ImageEditsSchema.parse(JSON.parse(r.edits_json)),
    editsRevision: r.edits_revision,
  };
}
