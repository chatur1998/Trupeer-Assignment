/**
 * Export queue behaviour under failure and load, with a fake renderer so the
 * tests are fast and deterministic (the real Chromium path is covered by
 * export.e2e.test.ts).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-queue-'));
process.env.DATA_DIR = tmp;
process.env.EXPORT_CONCURRENCY = '2';
process.env.EXPORT_MAX_ATTEMPTS = '2';
process.env.EXPORT_TIMEOUT_MS = '300';

const { buildApp } = await import('../src/app.js');
type Snap = { markdown: string; documentId: string };

// The fake renderer's behaviour is chosen per document by a marker in its markdown.
const calls: string[] = [];
const seenMarkdown = new Map<string, string>();
const attemptsByDoc = new Map<string, number>();
let running = 0;
let maxRunning = 0;

async function fakeRender(snap: Snap, _deps: unknown, signal: AbortSignal) {
  calls.push(snap.documentId);
  seenMarkdown.set(snap.documentId, snap.markdown);
  const n = (attemptsByDoc.get(snap.documentId) ?? 0) + 1;
  attemptsByDoc.set(snap.documentId, n);
  running++;
  maxRunning = Math.max(maxRunning, running);
  try {
    if (snap.markdown.includes('HANG')) {
      await new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason), { once: true }));
    }
    await new Promise((r) => setTimeout(r, 60));
    if (snap.markdown.includes('ALWAYS_FAIL')) throw new Error('chromium crashed');
    if (snap.markdown.includes('FAIL_ONCE') && n === 1) throw new Error('Target closed');
    return { pdf: new TextEncoder().encode(`%PDF-fake ${snap.documentId}`), pages: 1 };
  } finally {
    running--;
  }
}

let built: Awaited<ReturnType<typeof buildApp>>;
before(async () => {
  built = await buildApp({ dbFile: path.join(tmp, 'q.db'), logger: false, render: fakeRender as never });
});
after(async () => {
  await built.app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function settle(id: string, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    const j = built.ctx.exports.get(id);
    if (j.status === 'done' || j.status === 'failed') return j;
    if (Date.now() - t0 > timeoutMs) throw new Error(`job ${id} stuck in ${j.status}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('concurrency is bounded and every job completes', async () => {
  const { docs, exports } = built.ctx;
  maxRunning = 0;
  const jobs = Array.from({ length: 12 }, (_, i) => exports.enqueue(docs.create(`# Doc ${i}\n`).id));
  const results = await Promise.all(jobs.map((j) => settle(j.id)));
  assert.ok(results.every((r) => r.status === 'done'), 'all 12 done');
  assert.ok(maxRunning <= 2, `never more than EXPORT_CONCURRENCY renders at once (saw ${maxRunning})`);
  assert.equal(maxRunning, 2, 'and the pool is actually used');
});

test('a transient failure is retried and succeeds', async () => {
  const d = built.ctx.docs.create('# FAIL_ONCE\n');
  const j = await settle(built.ctx.exports.enqueue(d.id).id);
  assert.equal(j.status, 'done');
  assert.equal(attemptsByDoc.get(d.id), 2);
});

test('a permanent failure ends as failed with a readable message, after max attempts', async () => {
  const d = built.ctx.docs.create('# ALWAYS_FAIL\n');
  const j = await settle(built.ctx.exports.enqueue(d.id).id);
  assert.equal(j.status, 'failed');
  assert.equal(attemptsByDoc.get(d.id), 2);
  assert.match(j.error ?? '', /export failed/i);
  assert.ok(!/chromium crashed/.test(j.error ?? ''), 'internal error text is not leaked to users');
});

test('a hung render is killed by the timeout and reported', async () => {
  const d = built.ctx.docs.create('# HANG\n');
  const j = await settle(built.ctx.exports.enqueue(d.id).id);
  assert.equal(j.status, 'failed');
  assert.match(j.error ?? '', /took too long/);
});

test('exports render the snapshot taken at request time, not later edits', async () => {
  const { docs, exports } = built.ctx;
  // Fill the pool with slow jobs so ours waits in the queue while we edit.
  const blockers = [docs.create('# HANG\n'), docs.create('# HANG\n')].map((d) => exports.enqueue(d.id));
  const d = docs.create('# Original text\n');
  const job = exports.enqueue(d.id);
  docs.save(d.id, '# Edited after export was requested\n', d.revision);
  await settle(job.id);
  assert.equal(seenMarkdown.get(d.id), '# Original text\n');
  await Promise.all(blockers.map((b) => settle(b.id)));
});

test('jobs interrupted by a crash are re-queued on boot and complete', async () => {
  const { docs, exports, db } = built.ctx;
  const d = docs.create('# Crash recovery\n');
  const job = exports.enqueue(d.id);
  // Simulate a server that died mid-render: before any worker picks the job up
  // (pumping happens on the next tick), mark it "running" as a dead worker would leave it.
  db.prepare(`UPDATE exports SET status = 'running', attempts = 1 WHERE id = ?`).run(job.id);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(exports.get(job.id).status, 'running', 'nobody picks up a running job by itself');
  exports.recover(); // what main.ts calls on boot
  const j = await settle(job.id);
  assert.equal(j.status, 'done');
});

test('identical content requested twice at once renders only once', async () => {
  const { docs, exports } = built.ctx;
  const d = docs.create('# Same content twice\n');
  const before = calls.filter((c) => c === d.id).length;
  const [a, b] = [exports.enqueue(d.id), exports.enqueue(d.id)];
  const [ra, rb] = await Promise.all([settle(a.id), settle(b.id)]);
  assert.equal(ra.status, 'done');
  assert.equal(rb.status, 'done');
  assert.equal(calls.filter((c) => c === d.id).length - before, 1, 'one render shared by both jobs');
});
