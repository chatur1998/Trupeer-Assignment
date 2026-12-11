import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderAnnotatedSvg } from './render.js';
import { extractAssetIds, assetIdFromUrl, deriveTitle, normalizeMarkdown } from './markdown.js';
import { normalizeRect, parseEdits, type ImageEdits } from './edits.js';

const asset = { id: 'abc123', width: 2000, height: 1000, mime: 'image/png', url: '/api/assets/abc123/original' };

test('svg viewBox follows the crop, in original pixels', () => {
  const edits: ImageEdits = { version: 1, crop: { x: 100, y: 50, w: 800, h: 400 }, annotations: [] };
  const svg = renderAnnotatedSvg(asset, edits, { idPrefix: 't', imageHref: asset.url });
  assert.match(svg, /viewBox="100 50 800 400"/);
  assert.match(svg, /<image href="\/api\/assets\/abc123\/original" x="0" y="0" width="2000" height="1000"/);
});

test('baked mode never references the original (redaction is real)', () => {
  const edits: ImageEdits = {
    version: 1,
    crop: null,
    annotations: [{ type: 'blur', id: 'b', x: 10, y: 10, w: 100, h: 20, strength: 8 }],
  };
  const svg = renderAnnotatedSvg(asset, edits, { idPrefix: 't', imageHref: asset.url, baked: { href: '/api/baked/x.png' } });
  assert.ok(!svg.includes('/original'));
  assert.ok(!svg.includes('feGaussianBlur'));
});

test('annotation text is escaped and multi-line', () => {
  const edits: ImageEdits = {
    version: 1,
    crop: null,
    annotations: [{ type: 'text', id: 't1', x: 0, y: 0, text: '<b>&\nline2', color: '#ff0000', fontSize: 20 }],
  };
  const svg = renderAnnotatedSvg(asset, edits, { idPrefix: 't', imageHref: asset.url });
  assert.match(svg, /&lt;b&gt;&amp;/);
  assert.equal(svg.match(/<tspan/g)?.length, 2);
});

test('rendering is deterministic', () => {
  const edits = parseEdits({ version: 1, crop: null, annotations: [{ type: 'arrow', id: 'a', x1: 0, y1: 0, x2: 100.123456, y2: 50, stroke: '#000000', strokeWidth: 4 }] });
  const a = renderAnnotatedSvg(asset, edits, { idPrefix: 'x', imageHref: 'u' });
  const b = renderAnnotatedSvg(asset, edits, { idPrefix: 'x', imageHref: 'u' });
  assert.equal(a, b);
});

test('invalid edits fall back to empty instead of throwing', () => {
  assert.deepEqual(parseEdits({ nope: true }), { version: 1, crop: null, annotations: [] });
});

test('normalizeRect handles reversed drags and clamps', () => {
  assert.deepEqual(normalizeRect({ x: 50, y: 50, w: -100, h: -100 }, { width: 200, height: 200 }), { x: 0, y: 0, w: 50, h: 50 });
});

test('asset ids are found in markdown', () => {
  const md = '![a](/api/assets/abc123)\n![b](https://x.test/i.png)\n![c](/api/assets/def456/original?v=1 "t")';
  assert.deepEqual(extractAssetIds(md), ['abc123', 'def456']);
  assert.equal(assetIdFromUrl('http://localhost:4310/api/assets/abc123'), 'abc123');
  assert.equal(assetIdFromUrl('/elsewhere/abc123'), null);
});

test('title derivation and markdown normalisation', () => {
  assert.equal(deriveTitle('\n# Hello **World**\n\ntext'), 'Hello World');
  assert.equal(normalizeMarkdown('a\n\n\n\nb'), 'a\n\nb\n');
  // blank lines inside fenced code are preserved
  assert.equal(normalizeMarkdown('```\nx\n\n\n\ny\n```'), '```\nx\n\n\n\ny\n```\n');
});
