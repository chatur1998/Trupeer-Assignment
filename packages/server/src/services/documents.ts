import { nanoid } from 'nanoid';
import { type DocumentDTO, type DocumentSummary, deriveTitle } from '@studio/shared';
import { type DB, nowIso } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import type { VersionService } from './versions.js';

interface DocRow {
  id: string;
  title: string;
  markdown: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

const MAX_MARKDOWN = 5 * 1024 * 1024;

export class DocumentService {
  constructor(
    private db: DB,
    private versions: VersionService,
  ) {}

  list(): DocumentSummary[] {
    const rows = this.db
      .prepare(`SELECT id, title, revision, updated_at FROM documents WHERE deleted_at IS NULL ORDER BY updated_at DESC`)
      .all() as DocRow[];
    return rows.map((r) => ({ id: r.id, title: r.title, revision: r.revision, updatedAt: r.updated_at }));
  }

  get(id: string): DocumentDTO {
    return toDto(this.row(id));
  }

  create(markdown: string, reason: 'manual' | 'import' = 'manual'): DocumentDTO {
    const now = nowIso();
    const row: DocRow = {
      id: nanoid(10),
      title: deriveTitle(markdown),
      markdown,
      revision: 1,
      created_at: now,
      updated_at: now,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO documents (id, title, markdown, revision, created_at, updated_at)
           VALUES (@id, @title, @markdown, @revision, @created_at, @updated_at)`,
        )
        .run(row);
      this.versions.record(row.id, reason);
    })();
    return toDto(row);
  }

  /**
   * Persist markdown. `baseRevision` must match the stored revision, otherwise the
   * client is editing a stale copy (another tab, another device) and gets a 409
   * with the current document so it can decide instead of silently losing work.
   */
  save(id: string, markdown: string, baseRevision: number, force = false): DocumentDTO {
    if (markdown.length > MAX_MARKDOWN) throw new HttpError(413, 'Document is too large.', 'too_large');
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!force && row.revision !== baseRevision) {
        throw new HttpError(409, 'This document was changed in another tab or window.', 'conflict', {
          current: toDto(row),
        });
      }
      if (row.markdown === markdown && !force) return toDto(row); // idempotent retries
      const updated_at = nowIso();
      this.db
        .prepare(`UPDATE documents SET markdown = ?, title = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(markdown, deriveTitle(markdown), updated_at, id);
      this.versions.record(id, 'autosave');
      return toDto(this.row(id));
    })();
  }

  /** Bump revision/updated time when something the document *contains* changed (image edits). */
  touch(id: string) {
    this.db.prepare(`UPDATE documents SET updated_at = ? WHERE id = ?`).run(nowIso(), id);
  }

  replaceFromRestore(id: string, markdown: string): void {
    this.db
      .prepare(`UPDATE documents SET markdown = ?, title = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(markdown, deriveTitle(markdown), nowIso(), id);
  }

  rename(id: string, title: string) {
    this.row(id);
    this.db.prepare(`UPDATE documents SET title = ? WHERE id = ?`).run(title.slice(0, 200), id);
  }

  softDelete(id: string) {
    this.row(id);
    this.db.prepare(`UPDATE documents SET deleted_at = ? WHERE id = ?`).run(nowIso(), id);
  }

  row(id: string): DocRow {
    const r = this.db.prepare(`SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL`).get(id) as
      | DocRow
      | undefined;
    if (!r) throw notFound('Document');
    return r;
  }
}

function toDto(r: DocRow): DocumentDTO {
  return {
    id: r.id,
    title: r.title,
    markdown: r.markdown,
    revision: r.revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
