import { nanoid } from 'nanoid';
import {
  type ImageEdits,
  type VersionDTO,
  type VersionReason,
  type VersionSummary,
  deriveTitle,
  extractAssetIds,
} from '@studio/shared';
import { type DB, nowIso } from '../db.js';
import { config } from '../config.js';
import { notFound } from '../errors.js';
import type { AssetService } from './assets.js';

interface VersionRow {
  id: string;
  document_id: string;
  created_at: string;
  reason: VersionReason;
  title: string;
  summary: string;
  markdown: string;
  asset_edits_json: string;
}

/**
 * Local version history.
 *
 * A version is a full snapshot of the document's markdown PLUS the edit state of
 * every image it references, so restoring brings back text and screenshots
 * together. Snapshots are cheap (markdown + small JSON; image bytes are immutable
 * blobs shared by all versions). Rapid autosaves are coalesced into one rolling
 * version per minute so history stays readable.
 */
export class VersionService {
  constructor(
    private db: DB,
    private assets: AssetService,
  ) {}

  /** Snapshot the current state of a document. Must be called inside the writer's transaction. */
  record(documentId: string, reason: VersionReason): void {
    const doc = this.db.prepare(`SELECT markdown FROM documents WHERE id = ?`).get(documentId) as
      | { markdown: string }
      | undefined;
    if (!doc) return;
    const assetEdits = this.editsFor(doc.markdown);
    const editsJson = stableJson(assetEdits);

    const [last, beforeLast] = this.db
      .prepare(`SELECT * FROM versions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 2`)
      .all(documentId) as VersionRow[];

    if (last && last.markdown === doc.markdown && last.asset_edits_json === editsJson) return; // nothing changed

    const now = nowIso();
    const coalesce =
      last &&
      (reason === 'autosave' || reason === 'image-edit') &&
      last.reason === reason &&
      Date.now() - Date.parse(last.created_at) < config.versionCoalesceMs;

    if (coalesce) {
      const summary = summarize(beforeLast, doc.markdown, assetEdits);
      this.db
        .prepare(
          `UPDATE versions SET created_at = ?, title = ?, summary = ?, markdown = ?, asset_edits_json = ? WHERE id = ?`,
        )
        .run(now, deriveTitle(doc.markdown), summary, doc.markdown, editsJson, last.id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO versions (id, document_id, created_at, reason, title, summary, markdown, asset_edits_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nanoid(12),
        documentId,
        now,
        reason,
        deriveTitle(doc.markdown),
        reason === 'import' ? 'Imported' : summarize(last, doc.markdown, assetEdits),
        doc.markdown,
        editsJson,
      );
  }

  list(documentId: string): VersionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, document_id, created_at, reason, title, summary FROM versions
         WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500`,
      )
      .all(documentId) as VersionRow[];
    return rows.map(toSummary);
  }

  get(documentId: string, versionId: string): VersionDTO {
    const r = this.db.prepare(`SELECT * FROM versions WHERE id = ? AND document_id = ?`).get(versionId, documentId) as
      | VersionRow
      | undefined;
    if (!r) throw notFound('Version');
    return { ...toSummary(r), markdown: r.markdown, assetEdits: JSON.parse(r.asset_edits_json) };
  }

  /** Restoring is itself a new version, so a restore can always be undone. */
  restore(documentId: string, versionId: string): void {
    const v = this.get(documentId, versionId);
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE documents SET markdown = ?, title = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(v.markdown, deriveTitle(v.markdown), nowIso(), documentId);
      this.assets.restoreEdits(v.assetEdits);
      this.record(documentId, 'restore');
      this.db
        .prepare(
          `UPDATE versions SET summary = ? WHERE id = (SELECT id FROM versions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1) AND reason = 'restore'`,
        )
        .run(`Restored an earlier version (${v.summary.toLowerCase()})`, documentId);
    })();
  }

  editsFor(markdown: string): Record<string, ImageEdits> {
    const out: Record<string, ImageEdits> = {};
    for (const a of this.assets.getMany(extractAssetIds(markdown))) out[a.id] = a.edits;
    return out;
  }
}

function toSummary(r: VersionRow): VersionSummary {
  return {
    id: r.id,
    documentId: r.document_id,
    createdAt: r.created_at,
    reason: r.reason,
    title: r.title,
    summary: r.summary,
  };
}

const words = (s: string) => (s.match(/\S+/g) ?? []).length;

function summarize(prev: VersionRow | undefined, markdown: string, edits: Record<string, ImageEdits>): string {
  if (!prev) return 'Created';
  const parts: string[] = [];
  const dw = words(markdown) - words(prev.markdown);
  const prevEdits = JSON.parse(prev.asset_edits_json) as Record<string, ImageEdits>;
  const before = new Set(Object.keys(prevEdits));
  const after = new Set(Object.keys(edits));
  const added = [...after].filter((id) => !before.has(id)).length;
  const removed = [...before].filter((id) => !after.has(id)).length;
  const changed = [...after].filter((id) => before.has(id) && stableJson(prevEdits[id]) !== stableJson(edits[id])).length;
  const textChanged = prev.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') !== markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  if (textChanged) parts.push(dw === 0 ? 'Edited text' : `Edited text (${dw > 0 ? '+' : '−'}${Math.abs(dw)} words)`);
  if (added) parts.push(`Added ${added} image${added > 1 ? 's' : ''}`);
  if (removed) parts.push(`Removed ${removed} image${removed > 1 ? 's' : ''}`);
  if (changed) parts.push(`Edited ${changed} image${changed > 1 ? 's' : ''}`);
  return parts.join(' · ') || 'Minor changes';
}

/** JSON with sorted keys, so equal states always serialize to equal strings. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, (val as Record<string, unknown>)[k]]))
      : val,
  );
}
