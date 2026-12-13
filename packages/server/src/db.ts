import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

/**
 * SQLite via Node's BUILT-IN driver (`node:sqlite`, Node ≥ 22.13).
 *
 * We deliberately avoid native addons such as better-sqlite3: they need a prebuilt
 * binary for every Node version / OS / CPU, and fail to install (C++ compile errors)
 * on a Node release they don't support yet. The built-in module ships with Node, so
 * `npm install` has nothing to compile.
 *
 * `DB` is a thin wrapper exposing the small surface our services use:
 * prepare(), exec(), pragma(), transaction() (nestable, via SAVEPOINTs) and close().
 */
const require = createRequire(import.meta.url);

// Node 22/23 print an "SQLite is experimental" warning on first load. The API we use
// is stable in practice; silence only that specific warning.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning?.message;
  if (msg && msg.includes('SQLite is an experimental feature')) return;
  return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync: Database } = require('node:sqlite') as typeof import('node:sqlite');
process.emitWarning = emitWarning;

type Params = Record<string, unknown> | unknown;

export interface Statement {
  run(...params: Params[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: Params[]): unknown;
  all(...params: Params[]): unknown[];
}

export class DB {
  private depth = 0;
  private cache = new Map<string, StatementSync>();

  constructor(private raw: DatabaseSync) {}

  /** Prepared statements are cached: services call prepare() on every request. */
  prepare(sql: string): Statement {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      this.cache.set(sql, stmt);
    }
    // node:sqlite returns null-prototype objects; spread into plain objects so
    // they behave like normal JSON-able rows everywhere.
    const s = stmt;
    return {
      run: (...p) => s.run(...(p as never[])),
      get: (...p) => {
        const row = s.get(...(p as never[]));
        return row ? { ...row } : undefined;
      },
      all: (...p) => s.all(...(p as never[])).map((r) => ({ ...r })),
    };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** `pragma('journal_mode = WAL')`, or `pragma('user_version', true)` → the single value. */
  pragma(cmd: string, simple = false): unknown {
    const rows = this.raw.prepare(`PRAGMA ${cmd}`).all() as Record<string, unknown>[];
    return simple ? (rows[0] ? Object.values(rows[0])[0] : undefined) : rows;
  }

  /**
   * Wrap `fn` in a transaction and return a function that runs it (same shape as
   * better-sqlite3). Nested calls become SAVEPOINTs, so a service that uses a
   * transaction can safely be called from inside another one.
   */
  transaction<T>(fn: () => T): () => T {
    return () => {
      const sp = `sp${this.depth}`;
      this.raw.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const result = fn();
        this.depth--;
        this.raw.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
        return result;
      } catch (err) {
        this.depth--;
        this.raw.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw err;
      }
    };
  }

  close() {
    this.cache.clear();
    this.raw.close();
  }
}

/**
 * Forward-only migrations. Each entry runs once, in order, inside a transaction;
 * `PRAGMA user_version` records how far we got.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE documents (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    markdown    TEXT NOT NULL,
    revision    INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    deleted_at  TEXT
  );

  CREATE TABLE assets (
    id              TEXT PRIMARY KEY,
    sha256          TEXT NOT NULL,
    file_name       TEXT NOT NULL,
    mime            TEXT NOT NULL,
    width           INTEGER NOT NULL,
    height          INTEGER NOT NULL,
    bytes           INTEGER NOT NULL,
    edits_json      TEXT NOT NULL,
    edits_revision  INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL
  );

  CREATE TABLE versions (
    id                TEXT PRIMARY KEY,
    document_id       TEXT NOT NULL REFERENCES documents(id),
    created_at        TEXT NOT NULL,
    reason            TEXT NOT NULL,
    title             TEXT NOT NULL,
    summary           TEXT NOT NULL,
    markdown          TEXT NOT NULL,
    asset_edits_json  TEXT NOT NULL
  );
  CREATE INDEX versions_doc ON versions(document_id, created_at DESC);

  CREATE TABLE exports (
    id            TEXT PRIMARY KEY,
    document_id   TEXT NOT NULL REFERENCES documents(id),
    status        TEXT NOT NULL,
    title         TEXT NOT NULL,
    content_hash  TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    attempts      INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    file_name     TEXT,
    pages         INTEGER,
    bytes         INTEGER,
    created_at    TEXT NOT NULL,
    started_at    TEXT,
    finished_at   TEXT
  );
  CREATE INDEX exports_status ON exports(status, created_at);
  CREATE INDEX exports_doc ON exports(document_id, created_at DESC);
  CREATE INDEX exports_hash ON exports(content_hash, status);
  `,
];

export function openDb(file: string): DB {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DB(new Database(file));
  // WAL: readers never block the writer, so the editor stays snappy while
  // export workers update job rows.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = Number(db.pragma('user_version', true) ?? 0);
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export const nowIso = () => new Date().toISOString();
