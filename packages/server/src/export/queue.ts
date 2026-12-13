import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { nanoid } from 'nanoid';
import { type ExportJobDTO, type ExportStatus, extractAssetIds } from '@studio/shared';
import { type DB, nowIso } from '../db.js';
import { config, paths } from '../config.js';
import { HttpError, notFound } from '../errors.js';
import type { AssetService } from '../services/assets.js';
import type { DocumentService } from '../services/documents.js';
import { stableJson } from '../services/versions.js';
import { RENDERER_VERSION, type ExportSnapshot, type RenderDeps, renderPdf } from './renderPdf.js';

interface JobRow {
  id: string;
  document_id: string;
  status: ExportStatus;
  title: string;
  content_hash: string;
  snapshot_json: string;
  attempts: number;
  error: string | null;
  file_name: string | null;
  pages: number | null;
  bytes: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export type Renderer = typeof renderPdf;

type Logger = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void; error: (o: object, m?: string) => void };

/**
 * Durable, bounded export queue.
 *
 *  - Jobs live in SQLite, so a server restart re-queues anything that was running.
 *  - At most `exportConcurrency` renders run at once; extra requests wait in the
 *    queue instead of exhausting memory. The editor's API is never blocked: rendering
 *    happens in Chromium processes and the Node side only awaits I/O.
 *  - Each job renders an immutable SNAPSHOT taken at request time, so the user keeps
 *    editing while the PDF reflects exactly what they exported.
 *  - Identical content (same markdown + image edits + renderer version) reuses the
 *    finished PDF, and identical jobs in flight share one render.
 *  - Each attempt has a hard timeout; failures retry once, then surface an error.
 */
export class ExportQueue {
  private running = 0;
  private inflight = new Map<string, Promise<{ fileName: string; pages: number; bytes: number }>>();
  private stopped = false;
  private active = new Set<AbortController>();

  constructor(
    private db: DB,
    private docs: DocumentService,
    private assets: AssetService,
    private deps: RenderDeps,
    private log: Logger,
    /** Injectable so tests can exercise retries, timeouts and concurrency without Chromium. */
    private renderFn: Renderer = renderPdf,
  ) {
    fs.mkdirSync(paths.exports, { recursive: true });
  }

  /** Called once at boot. */
  recover() {
    const r = this.db.prepare(`UPDATE exports SET status = 'queued', started_at = NULL WHERE status = 'running'`).run();
    if (r.changes) this.log.info({ count: r.changes }, 'requeued interrupted exports');
    this.pump();
  }

  enqueue(documentId: string, opts: { bypassCache?: boolean } = {}): ExportJobDTO {
    const doc = this.docs.get(documentId);
    const backlog = (this.db.prepare(`SELECT COUNT(*) AS n FROM exports WHERE status = 'queued'`).get() as { n: number }).n;
    if (backlog >= config.exportMaxQueue) {
      throw new HttpError(503, 'The export queue is full. Please try again in a moment.', 'queue_full');
    }

    const assets = this.assets.getMany(extractAssetIds(doc.markdown)).sort((a, b) => a.id.localeCompare(b.id));
    const snapshot: ExportSnapshot = {
      documentId,
      title: doc.title,
      markdown: doc.markdown,
      updatedAt: doc.updatedAt,
      assets,
    };
    const hash = crypto
      .createHash('sha256')
      .update(
        stableJson({
          r: RENDERER_VERSION,
          title: doc.title,
          md: doc.markdown,
          at: doc.updatedAt,
          a: assets.map((a) => [a.id, a.url, a.edits]),
        }),
      )
      .digest('hex');

    const id = nanoid(12);
    const now = nowIso();
    const cached = opts.bypassCache
      ? undefined
      : (this.db
          .prepare(`SELECT * FROM exports WHERE content_hash = ? AND status = 'done' ORDER BY finished_at DESC LIMIT 1`)
          .get(hash) as JobRow | undefined);

    if (cached?.file_name && fs.existsSync(path.join(paths.exports, cached.file_name))) {
      this.db
        .prepare(
          `INSERT INTO exports (id, document_id, status, title, content_hash, snapshot_json, attempts, file_name, pages, bytes, created_at, started_at, finished_at)
           VALUES (?, ?, 'done', ?, ?, '{}', 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, documentId, doc.title, hash, cached.file_name, cached.pages, cached.bytes, now, now, now);
    } else {
      this.db
        .prepare(
          `INSERT INTO exports (id, document_id, status, title, content_hash, snapshot_json, created_at)
           VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(id, documentId, doc.title, opts.bypassCache ? `${hash}:${id}` : hash, JSON.stringify(snapshot), now);
      setImmediate(() => this.pump());
    }
    return this.get(id);
  }

  get(id: string): ExportJobDTO {
    const r = this.db.prepare(`SELECT * FROM exports WHERE id = ?`).get(id) as JobRow | undefined;
    if (!r) throw notFound('Export');
    return this.toDto(r);
  }

  listForDocument(documentId: string): ExportJobDTO[] {
    const rows = this.db
      .prepare(`SELECT * FROM exports WHERE document_id = ? ORDER BY created_at DESC LIMIT 20`)
      .all(documentId) as JobRow[];
    return rows.map((r) => this.toDto(r));
  }

  filePath(id: string): { path: string; title: string } {
    const r = this.db.prepare(`SELECT * FROM exports WHERE id = ?`).get(id) as JobRow | undefined;
    if (!r || r.status !== 'done' || !r.file_name) throw notFound('Export');
    return { path: path.join(paths.exports, r.file_name), title: r.title };
  }

  stats() {
    const rows = this.db.prepare(`SELECT status, COUNT(*) AS n FROM exports GROUP BY status`).all() as { status: string; n: number }[];
    return { running: this.running, concurrency: config.exportConcurrency, byStatus: Object.fromEntries(rows.map((r) => [r.status, r.n])) };
  }

  async stop() {
    this.stopped = true;
    for (const c of this.active) c.abort(new Error('server shutting down'));
  }

  private claimNext(): JobRow | undefined {
    // Atomic claim: UPDATE … RETURNING in one statement, so two pumps can't take the same job.
    return this.db
      .prepare(
        `UPDATE exports SET status = 'running', started_at = ?, attempts = attempts + 1
         WHERE id = (SELECT id FROM exports WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1)
         RETURNING *`,
      )
      .get(nowIso()) as JobRow | undefined;
  }

  private pump() {
    while (!this.stopped && this.running < config.exportConcurrency) {
      const job = this.claimNext();
      if (!job) return;
      this.running++;
      void this.run(job).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async run(job: JobRow) {
    const started = Date.now();
    try {
      let work = this.inflight.get(job.content_hash);
      if (!work) {
        work = this.render(job);
        this.inflight.set(job.content_hash, work);
        work.finally(() => this.inflight.delete(job.content_hash)).catch(() => {});
      }
      const result = await work;
      this.db
        .prepare(
          `UPDATE exports SET status = 'done', file_name = ?, pages = ?, bytes = ?, error = NULL, finished_at = ?, snapshot_json = '{}' WHERE id = ?`,
        )
        .run(result.fileName, result.pages, result.bytes, nowIso(), job.id);
      this.log.info({ job: job.id, ms: Date.now() - started, pages: result.pages }, 'export done');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const retry = !this.stopped && job.attempts < config.exportMaxAttempts;
      this.log.warn({ job: job.id, attempt: job.attempts, retry, err: message }, 'export failed');
      if (this.stopped) {
        this.db.prepare(`UPDATE exports SET status = 'queued', started_at = NULL WHERE id = ?`).run(job.id);
      } else {
        this.db
          .prepare(`UPDATE exports SET status = ?, error = ?, finished_at = ? WHERE id = ?`)
          .run(retry ? 'queued' : 'failed', retry ? null : friendlyError(message), retry ? null : nowIso(), job.id);
      }
    }
  }

  private async render(job: JobRow) {
    const snap = JSON.parse(job.snapshot_json) as ExportSnapshot;
    const ctl = new AbortController();
    this.active.add(ctl);
    const timer = setTimeout(() => ctl.abort(new Error(`Export timed out after ${config.exportTimeoutMs / 1000}s`)), config.exportTimeoutMs);
    try {
      const { pdf, pages } = await Promise.race([
        this.renderFn(snap, this.deps, ctl.signal),
        new Promise<never>((_, rej) => ctl.signal.addEventListener('abort', () => rej(ctl.signal.reason), { once: true })),
      ]);
      const fileName = `${job.content_hash.slice(0, 40).replace(/[^a-z0-9]/gi, '')}-${job.id}.pdf`;
      const out = path.join(paths.exports, fileName);
      const tmp = `${out}.tmp`;
      await fs.promises.writeFile(tmp, pdf);
      await fs.promises.rename(tmp, out); // a download never sees a half-written file
      return { fileName, pages, bytes: pdf.byteLength };
    } finally {
      clearTimeout(timer);
      this.active.delete(ctl);
    }
  }

  private toDto(r: JobRow): ExportJobDTO {
    let queuePosition: number | null = null;
    if (r.status === 'queued') {
      queuePosition = (
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM exports WHERE status = 'queued' AND (created_at < ? OR (created_at = ? AND id < ?))`)
          .get(r.created_at, r.created_at, r.id) as { n: number }
      ).n;
    }
    return {
      id: r.id,
      documentId: r.document_id,
      status: r.status,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
      error: r.error,
      pages: r.pages,
      bytes: r.bytes,
      downloadUrl: r.status === 'done' ? `/api/exports/${r.id}/download` : null,
      queuePosition,
      title: r.title,
    };
  }
}

function friendlyError(msg: string): string {
  if (/timed out/i.test(msg)) return 'The export took too long and was stopped. Try again.';
  if (/Executable doesn't exist|browserType\.launch/i.test(msg)) return 'PDF engine (Chromium) is not installed. Run `npm run browsers`.';
  return 'The export failed. Try again.';
}
