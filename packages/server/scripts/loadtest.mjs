// Fires N concurrent PDF exports (cache bypassed, so every one really renders) while
// measuring the editor-facing API latency, then checks that every job finished and
// that repeated exports of the same document are byte-identical.
//
//   npm run loadtest            # 12 exports against http://localhost:4310
//   N=30 BASE=http://localhost:4310 npm run loadtest
import crypto from 'node:crypto';

const BASE = process.env.BASE ?? 'http://localhost:4310';
const N = Number(process.env.N ?? 12);
const j = (r) => (r.ok ? r.json() : r.text().then((t) => Promise.reject(new Error(`${r.status} ${t}`))));

const docs = await fetch(`${BASE}/api/documents`).then(j);
if (!docs.length) throw new Error('No documents to export');
// A scratch document to "type" into, so real documents' history isn't polluted.
const probeDoc = await fetch(`${BASE}/api/documents`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ markdown: '# Load probe\n\nTyping while exports run.\n' }),
}).then(j);

console.log(`Starting ${N} concurrent exports across ${docs.length} documents…`);
const t0 = Date.now();
const jobs = await Promise.all(
  Array.from({ length: N }, (_, i) =>
    fetch(`${BASE}/api/documents/${docs[i % docs.length].id}/exports?fresh=1`, { method: 'POST' }).then(j),
  ),
);

// While exports run, behave like a user typing: save every 250 ms and time it.
const latencies = [];
let rev = probeDoc.revision;
let stop = false;
const editor = (async () => {
  let n = 0;
  while (!stop) {
    const s = performance.now();
    const md = `${probeDoc.markdown}\n<!-- load-probe ${n++} -->\n`;
    const saved = await fetch(`${BASE}/api/documents/${probeDoc.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ markdown: md, baseRevision: rev }),
    }).then(j);
    rev = saved.revision;
    latencies.push(performance.now() - s);
    await new Promise((r) => setTimeout(r, 250));
  }
})();

const pending = new Map(jobs.map((x) => [x.id, x]));
const done = [];
while (pending.size) {
  await new Promise((r) => setTimeout(r, 500));
  for (const id of [...pending.keys()]) {
    const s = await fetch(`${BASE}/api/exports/${id}`).then(j);
    if (s.status === 'done' || s.status === 'failed') {
      pending.delete(id);
      done.push(s);
    }
  }
}
stop = true;
await editor;
await fetch(`${BASE}/api/documents/${probeDoc.id}`, { method: 'DELETE' });

const failed = done.filter((d) => d.status === 'failed');
const hashes = new Map();
for (const d of done.filter((x) => x.status === 'done')) {
  const buf = Buffer.from(await fetch(`${BASE}${d.downloadUrl}`).then((r) => r.arrayBuffer()));
  const h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  (hashes.get(d.documentId) ?? hashes.set(d.documentId, new Set()).get(d.documentId)).add(h);
}
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]?.toFixed(1);

console.log(`\nAll ${N} exports settled in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${N - failed.length} done, ${failed.length} failed`);
for (const [doc, set] of hashes) console.log(`  doc ${doc}: ${set.size === 1 ? 'identical bytes across exports ✓' : `${set.size} different outputs ✗`}`);
console.log(`Editor save latency during load: p50 ${pct(0.5)} ms · p95 ${pct(0.95)} ms · max ${pct(1)} ms (${latencies.length} saves)`);
if (failed.length || [...hashes.values()].some((s) => s.size !== 1)) process.exit(1);
