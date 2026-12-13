import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// Isolated data dir per test run – must be set before config is imported.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
process.env.DATA_DIR = tmp;
process.env.VERSION_COALESCE_MS = '60000';

const { buildApp } = await import('../src/app.js');
const { renderPrintHtml } = await import('../src/export/printHtml.js');
type Built = Awaited<ReturnType<typeof buildApp>>;
let built: Built;

before(async () => {
  built = await buildApp({ dbFile: path.join(tmp, 'test.db'), logger: false });
});
after(async () => {
  await built.app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const png = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#88aaff' } }).png().toBuffer();

test('save uses optimistic concurrency', async () => {
  const { docs } = built.ctx;
  const d = docs.create('# One\n');
  const saved = docs.save(d.id, '# One\n\nmore\n', d.revision);
  assert.equal(saved.revision, d.revision + 1);
  assert.throws(() => docs.save(d.id, '# stale\n', d.revision), (e: { statusCode: number }) => e.statusCode === 409);
  // same content re-sent with the current revision is a no-op, not an error
  assert.equal(docs.save(d.id, '# One\n\nmore\n', saved.revision).revision, saved.revision);
});

test('rapid autosaves coalesce into one version; restore brings back text and image edits', async () => {
  const { docs, versions, assets } = built.ctx;
  const a = await assets.create(await png(400, 200));
  const d = docs.create(`# Doc\n\n![x](/api/assets/${a.id})\n`);
  let r = d.revision;
  for (let i = 0; i < 5; i++) r = docs.save(d.id, `# Doc\n\nedit ${i}\n\n![x](/api/assets/${a.id})\n`, r).revision;
  const list = versions.list(d.id);
  assert.equal(list.length, 2, 'created + one rolling autosave version');

  const before = list[0];
  assets.updateEdits(a.id, { version: 1, crop: { x: 10, y: 10, w: 100.4, h: 50 }, annotations: [] }, 0);
  versions.record(d.id, 'image-edit');
  assert.equal(assets.get(a.id).edits.crop?.w, 100, 'crop snaps to whole pixels');

  versions.restore(d.id, before.id);
  assert.equal(assets.get(a.id).edits.crop, null, 'image edits restored');
  assert.match(docs.get(d.id).markdown, /edit 4/);
  assert.equal(versions.list(d.id)[0].reason, 'restore');
});

test('uploads reject non-images and keep separate edit state per upload', async () => {
  const { assets } = built.ctx;
  await assert.rejects(assets.create(Buffer.from('not an image')), /supported image/);
  const buf = await png(10, 10);
  const a = await assets.create(buf);
  const b = await assets.create(buf);
  assert.notEqual(a.id, b.id);
  assets.updateEdits(a.id, { version: 1, crop: null, annotations: [{ type: 'blur', id: 'q', x: 0, y: 0, w: 5, h: 5, strength: 2 }] }, 0);
  assert.equal(assets.get(b.id).edits.annotations.length, 0);
});

test('cloning an image gives an independent copy that shares the file', async () => {
  const { assets } = built.ctx;
  const a = await assets.create(await png(50, 40));
  assets.updateEdits(a.id, { version: 1, crop: null, annotations: [{ type: 'rect', id: 'r', x: 1, y: 1, w: 10, h: 10, stroke: '#ff0000', strokeWidth: 2, fill: false }] }, 0);
  const c = assets.clone(a.id);
  assert.notEqual(c.id, a.id);
  assert.equal(c.edits.annotations.length, 1, 'edits copied');
  assert.equal(assets.filePath(c.id).path, assets.filePath(a.id).path, 'same immutable file, no bytes copied');
  assets.updateEdits(c.id, { version: 1, crop: { x: 0, y: 0, w: 20, h: 20 }, annotations: [] }, c.editsRevision);
  assert.equal(assets.get(a.id).edits.annotations.length, 1, 'source untouched');
  assert.equal(assets.get(a.id).edits.crop, null);
});

test('print HTML: figures, keep-with-next, no raw HTML', () => {
  const asset = { id: 'img123', width: 1920, height: 3740, mime: 'image/png', url: '/u', edits: { version: 1 as const, crop: null, annotations: [] }, editsRevision: 0 };
  const html = renderPrintHtml({
    title: 't',
    baseUrl: 'http://127.0.0.1:1',
    figures: new Map([['img123', { asset, bakedHref: '/b.png' }]]),
    markdown: '## Heading\n\n![tall](/api/assets/img123)\n\n<script>alert(1)</script>\n\n- [x] done\n',
  });
  assert.match(html, /<div class="ms-keep">\s*<h2>Heading<\/h2>\s*<figure class="ms-figure" style="--w:1920;--h:3740">/);
  assert.ok(!html.includes('<script>alert'), 'raw HTML is escaped');
  assert.match(html, /<input type="checkbox" disabled checked>/);
});

test('export queue snapshot dedupes identical content', () => {
  const { docs, exports } = built.ctx;
  const d = docs.create('# Export me\n');
  const j1 = exports.enqueue(d.id);
  assert.equal(j1.status, 'queued');
  // Mark it done artificially with a file present → the next request reuses it.
  const file = path.join(tmp, 'exports', 'fake.pdf');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '%PDF-fake');
  built.ctx.db.prepare(`UPDATE exports SET status='done', file_name='fake.pdf', pages=1, bytes=9, finished_at=? WHERE id=?`).run(new Date().toISOString(), j1.id);
  const j2 = exports.enqueue(d.id);
  assert.equal(j2.status, 'done');
  assert.notEqual(j2.id, j1.id);
});
