import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { extractAssetIds } from '@studio/shared';
import { config, paths, REPO_ROOT } from './config.js';
import { type DB, openDb } from './db.js';
import { HttpError, badRequest } from './errors.js';
import { AssetService } from './services/assets.js';
import { DocumentService } from './services/documents.js';
import { VersionService } from './services/versions.js';
import { BrowserManager } from './export/browser.js';
import { ExportQueue, type Renderer } from './export/queue.js';

export interface AppContext {
  db: DB;
  assets: AssetService;
  docs: DocumentService;
  versions: VersionService;
  exports: ExportQueue;
  browsers: BrowserManager;
}

export async function buildApp(opts: { dbFile?: string; logger?: boolean; render?: Renderer } = {}) {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 8 * 1024 * 1024,
  });

  const db = openDb(opts.dbFile ?? paths.db);
  const assets = new AssetService(db);
  const versions = new VersionService(db, assets);
  const docs = new DocumentService(db, versions);
  const browsers = new BrowserManager();
  const baseUrl = `http://127.0.0.1:${config.port}`;
  const exports = new ExportQueue(
    db,
    docs,
    assets,
    { browsers, baseUrl, resolveBlob: (id) => assets.filePath(id) },
    app.log,
    opts.render,
  );
  const ctx: AppContext = { db, assets, docs, versions, exports, browsers };

  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: err.message, code: err.code, ...err.extra });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: err.issues[0]?.message ?? 'Invalid request', code: 'bad_request' });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'Something went wrong on the server.' });
  });

  registerRoutes(app, ctx);

  // Fonts for the print page (same files the editor bundles).
  const fontDirs = [
    path.join(REPO_ROOT, 'node_modules/@fontsource-variable/inter/files'),
    path.join(REPO_ROOT, 'node_modules/@fontsource/jetbrains-mono/files'),
  ];
  app.get('/fonts/:file', async (req, reply) => {
    const file = path.basename((req.params as { file: string }).file);
    for (const dir of fontDirs) {
      const p = path.join(dir, file);
      if (fs.existsSync(p)) {
        reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        return reply.type('font/woff2').send(fs.createReadStream(p));
      }
    }
    throw new HttpError(404, 'font not found');
  });

  // Built SPA (production). In dev, Vite serves the UI and proxies /api here.
  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, { root: config.webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }

  app.addHook('onClose', async () => {
    await exports.stop();
    await browsers.close();
    db.close();
  });

  return { app, ctx };
}

const SaveBody = z.object({ markdown: z.string(), baseRevision: z.number().int(), force: z.boolean().optional() });
const EditsBody = z.object({
  edits: z.unknown(),
  baseRevision: z.number().int(),
  documentId: z.string().optional(),
  force: z.boolean().optional(),
});

function registerRoutes(app: FastifyInstance, { assets, docs, versions, exports, db }: AppContext) {
  type P = { id: string; vid: string };

  app.get('/api/health', async () => ({ ok: true, exports: exports.stats() }));

  // ── Documents ────────────────────────────────────────────────────────────
  app.get('/api/documents', async () => docs.list());
  app.post('/api/documents', async (req) => {
    const body = z.object({ markdown: z.string().default('') }).parse(req.body ?? {});
    return docs.create(body.markdown || '# Untitled\n\n');
  });
  app.get('/api/documents/:id', async (req) => docs.get((req.params as P).id));
  app.put('/api/documents/:id', async (req) => {
    const b = SaveBody.parse(req.body);
    return docs.save((req.params as P).id, b.markdown, b.baseRevision, b.force);
  });
  app.delete('/api/documents/:id', async (req, reply) => {
    docs.softDelete((req.params as P).id);
    return reply.status(204).send();
  });
  app.post('/api/documents/:id/duplicate', async (req) => {
    const src = docs.get((req.params as P).id);
    // Duplicate images too, so editing a screenshot in the copy can't change the original.
    let md = src.markdown;
    for (const id of extractAssetIds(md)) {
      const copy = assets.clone(id);
      md = md.split(`/api/assets/${id}`).join(`/api/assets/${copy.id}`);
    }
    return docs.create(md.replace(/^(#\s+.+)$/m, '$1 (copy)'));
  });

  // ── Images ───────────────────────────────────────────────────────────────
  app.post('/api/assets', async (req) => {
    const file = await req.file();
    if (!file) throw badRequest('No file uploaded.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, 'Image is too large.', 'too_large');
    return assets.create(buf);
  });
  app.get('/api/assets/:id', async (req) => assets.get((req.params as P).id));
  app.post('/api/assets/:id/clone', async (req) => assets.clone((req.params as P).id));
  app.get('/api/assets/:id/original', async (req, reply) => {
    const f = assets.filePath((req.params as P).id);
    // Originals are immutable (content-addressed), so cache forever.
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    reply.header('ETag', `"${f.sha256}"`);
    return reply.type(f.mime).send(fs.createReadStream(f.path));
  });
  app.put('/api/assets/:id/edits', async (req) => {
    const b = EditsBody.parse(req.body);
    const id = (req.params as P).id;
    return db.transaction(() => {
      const updated = assets.updateEdits(id, b.edits, b.baseRevision, b.force);
      if (b.documentId) {
        docs.row(b.documentId);
        docs.touch(b.documentId);
        versions.record(b.documentId, 'image-edit');
      }
      return updated;
    })();
  });
  app.get('/api/baked/:file', async (req, reply) => {
    const file = path.basename((req.params as { file: string }).file);
    const p = path.join(paths.baked, file);
    if (!fs.existsSync(p)) throw new HttpError(404, 'Not found');
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    return reply.type(file.endsWith('.jpg') ? 'image/jpeg' : 'image/png').send(fs.createReadStream(p));
  });

  // ── Version history ──────────────────────────────────────────────────────
  app.get('/api/documents/:id/versions', async (req) => {
    docs.row((req.params as P).id);
    return versions.list((req.params as P).id);
  });
  app.get('/api/documents/:id/versions/:vid', async (req) => {
    const p = req.params as P;
    const v = versions.get(p.id, p.vid);
    // Include image metadata so the client can preview historical edits.
    return { ...v, assets: assets.getMany(Object.keys(v.assetEdits)) };
  });
  app.post('/api/documents/:id/versions/:vid/restore', async (req) => {
    const p = req.params as P;
    versions.restore(p.id, p.vid);
    return docs.get(p.id);
  });

  // ── PDF export ───────────────────────────────────────────────────────────
  app.post('/api/documents/:id/exports', async (req, reply) => {
    const q = req.query as { fresh?: string };
    const job = exports.enqueue((req.params as P).id, { bypassCache: q.fresh === '1' });
    return reply.status(202).send(job);
  });
  app.get('/api/documents/:id/exports', async (req) => exports.listForDocument((req.params as P).id));
  app.get('/api/exports/:id', async (req) => exports.get((req.params as P).id));
  app.get('/api/exports/:id/download', async (req, reply) => {
    const f = exports.filePath((req.params as P).id);
    const name = `${f.title.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 80) || 'document'}.pdf`;
    reply.header('Content-Disposition', `attachment; filename="${name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header('Cache-Control', 'private, max-age=3600');
    return reply.type('application/pdf').send(fs.createReadStream(f.path));
  });
}
