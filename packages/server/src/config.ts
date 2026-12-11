import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../../..');

function int(name: string, fallback: number): number {
  const v = process.env[name];
  const n = v ? Number.parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  port: int('PORT', 4310),
  host: process.env.HOST ?? '127.0.0.1',
  dataDir: path.resolve(process.env.DATA_DIR ?? path.join(REPO_ROOT, 'data')),
  webDist: path.join(REPO_ROOT, 'packages/web/dist'),
  samplesDir: path.join(REPO_ROOT, 'samples'),
  /** Parallel PDF renders. Each is a Chromium tab; 3 keeps a laptop responsive. */
  exportConcurrency: int('EXPORT_CONCURRENCY', 3),
  /** Hard ceiling for a single render before it is killed and retried. */
  exportTimeoutMs: int('EXPORT_TIMEOUT_MS', 90_000),
  exportMaxAttempts: int('EXPORT_MAX_ATTEMPTS', 2),
  /** Reject new exports beyond this backlog instead of growing without bound. */
  exportMaxQueue: int('EXPORT_MAX_QUEUE', 200),
  /** Use a system Chromium/Chrome instead of Playwright's bundled one. */
  chromiumPath: process.env.CHROMIUM_PATH || undefined,
  maxUploadBytes: int('MAX_UPLOAD_MB', 40) * 1024 * 1024,
  /** Autosaves within this window update the latest version instead of adding one. */
  versionCoalesceMs: int('VERSION_COALESCE_MS', 60_000),
  isProd: process.env.NODE_ENV === 'production',
};

export const paths = {
  db: path.join(config.dataDir, 'studio.db'),
  blobs: path.join(config.dataDir, 'blobs'),
  baked: path.join(config.dataDir, 'baked'),
  exports: path.join(config.dataDir, 'exports'),
};
