import fs from 'node:fs';
import path from 'node:path';
import { assetUrl } from '@studio/shared';
import type { AppContext } from './app.js';

/**
 * First run: import the sample documents shipped in /samples so the app opens with
 * real content (and the hard cases) instead of an empty screen. Relative image
 * references are uploaded as assets and rewritten to asset URLs.
 */
export async function seedIfEmpty(ctx: AppContext, samplesDir: string, log: { info: (o: object, m: string) => void }) {
  if (ctx.docs.list().length > 0 || !fs.existsSync(samplesDir)) return;
  const folders = fs
    .readdirSync(samplesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse(); // newest-first list shows 01 on top
  for (const folder of folders) {
    const dir = path.join(samplesDir, folder);
    const mdFile = path.join(dir, 'document.md');
    if (!fs.existsSync(mdFile)) continue;
    const markdown = await importMarkdown(ctx, fs.readFileSync(mdFile, 'utf8'), dir);
    ctx.docs.create(markdown, 'import');
    log.info({ folder }, 'seeded sample document');
  }
}

/** Upload every local image a markdown file references and point it at the new asset. */
export async function importMarkdown(ctx: AppContext, markdown: string, baseDir: string): Promise<string> {
  const re = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g;
  const replacements = new Map<string, string>();
  for (const m of markdown.matchAll(re)) {
    const src = m[2];
    if (/^(https?:|data:|\/api\/)/.test(src) || replacements.has(src)) continue;
    const file = path.resolve(baseDir, decodeURI(src));
    if (!file.startsWith(path.resolve(baseDir)) || !fs.existsSync(file)) continue;
    const asset = await ctx.assets.create(fs.readFileSync(file));
    replacements.set(src, assetUrl(asset.id));
  }
  return markdown.replace(re, (all, alt: string, src: string, title?: string) => {
    const to = replacements.get(src);
    return to ? `![${alt}](${to}${title ?? ''})` : all;
  });
}
