/**
 * Real end-to-end export: sample documents → real Chromium → real PDF.
 * Skips (rather than fails) when no Chromium is available on the machine.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-'));
process.env.DATA_DIR = tmp;
process.env.PORT = String(4400 + Math.floor(Math.random() * 500));

const { buildApp } = await import('../src/app.js');
const { importMarkdown } = await import('../src/seed.js');
const { config } = await import('../src/config.js');

let built: Awaited<ReturnType<typeof buildApp>>;
let browserOk = true;

before(async () => {
  built = await buildApp({ dbFile: path.join(tmp, 'e2e.db'), logger: false });
  await built.app.listen({ port: config.port, host: '127.0.0.1' });
  try {
    await built.ctx.browsers.get();
  } catch {
    browserOk = false;
  }
});
after(async () => {
  await built.app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function exportPdf(docId: string): Promise<Buffer> {
  const job = built.ctx.exports.enqueue(docId, { bypassCache: true });
  for (let i = 0; i < 600; i++) {
    const j = built.ctx.exports.get(job.id);
    if (j.status === 'done') return fs.readFileSync(built.ctx.exports.filePath(job.id).path);
    if (j.status === 'failed') throw new Error(`export failed: ${j.error}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('export timed out');
}

async function importSample(name: string) {
  const dir = path.join(config.samplesDir, name);
  const md = await importMarkdown(built.ctx, fs.readFileSync(path.join(dir, 'document.md'), 'utf8'), dir);
  return built.ctx.docs.create(md, 'import');
}

test('every sample document exports, deterministically, with images at full resolution', async (t) => {
  if (!browserOk) return t.skip('Chromium not available (run `npm run browsers` or set CHROMIUM_PATH)');
  for (const name of fs.readdirSync(config.samplesDir).filter((n) => !n.startsWith('.'))) {
    const doc = await importSample(name);
    const a = await exportPdf(doc.id);
    const b = await exportPdf(doc.id);
    assert.equal(
      crypto.createHash('sha256').update(a).digest('hex'),
      crypto.createHash('sha256').update(b).digest('hex'),
      `${name}: two independent renders are byte-identical`,
    );
    const pdf = await PDFDocument.load(a);
    assert.ok(pdf.getPageCount() > 1, `${name}: has pages`);
    assert.equal(pdf.getTitle(), doc.title, `${name}: title metadata`);
    if (name.startsWith('02')) {
      assert.match(a.toString('latin1'), /\/Width 3840\b/, '4K screenshot embedded at its full 3840px width');
    }
  }
});

test('blur and crop are baked: the embedded bitmap is the cropped size, not the original', async (t) => {
  if (!browserOk) return t.skip('Chromium not available');
  const doc = await importSample('03-checkout-visual-audit');
  const [imgId] = [...doc.markdown.matchAll(/\/api\/assets\/([\w-]+)/g)].map((m) => m[1]).slice(-1);
  const asset = built.ctx.assets.get(imgId);
  built.ctx.assets.updateEdits(
    imgId,
    {
      version: 1,
      crop: { x: 100, y: 50, w: 1200, h: 700 },
      annotations: [
        { type: 'blur', id: 'b1', x: 200, y: 100, w: 400, h: 80, strength: 20 },
        { type: 'text', id: 't1', x: 300, y: 400, text: 'Selectable label', color: '#ef4444', fontSize: 40 },
      ],
    },
    asset.editsRevision,
  );
  const pdf = (await exportPdf(doc.id)).toString('latin1');
  // The cropped bitmap (1200×700) is embedded; the full original (asset.width) is not.
  assert.match(pdf, /\/Width 1200\s*\/Height 700|\/Height 700\s*\/Width 1200|\/Width 1200[\s\S]{0,80}\/Height 700/);
  assert.ok(!new RegExp(`/Width ${asset.width}\\b[\\s\\S]{0,80}/Height ${asset.height}\\b`).test(pdf), 'original not embedded');
});
