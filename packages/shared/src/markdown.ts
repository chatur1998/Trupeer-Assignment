/**
 * Conventions for how images live inside markdown.
 *
 * A document image is written as standard markdown: `![alt](/api/assets/<id>)`.
 * The asset id points at the immutable original + its edit JSON on the server, so the
 * markdown stays portable and readable while edits stay non-destructive.
 */
export const ASSET_PATH_PREFIX = '/api/assets/';
const ASSET_ID = '[A-Za-z0-9_-]{6,64}';
const ASSET_URL_RE = new RegExp(`^${ASSET_PATH_PREFIX.replace(/\//g, '\\/')}(${ASSET_ID})(?:[/?#].*)?$`);

export function assetUrl(id: string): string {
  return `${ASSET_PATH_PREFIX}${id}`;
}

export function assetIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let path = url;
  try {
    // Accept absolute URLs pointing at this app too.
    if (/^https?:\/\//.test(url)) path = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = ASSET_URL_RE.exec(path);
  return m ? m[1] : null;
}

/** All asset ids referenced by a markdown string, in order of first appearance. */
export function extractAssetIds(markdown: string): string[] {
  const re = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  const ids: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown))) {
    const id = assetIdFromUrl(m[1]);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** First `# heading` (or first non-empty line) as a human title. */
export function deriveTitle(markdown: string): string {
  const h = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(markdown);
  const raw = h ? h[1] : (markdown.split('\n').find((l) => l.trim()) ?? '');
  const clean = raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~>#]/g, '')
    .trim();
  return clean.slice(0, 120) || 'Untitled';
}

/**
 * Canonical form for stored markdown: no runs of 3+ blank lines outside fenced
 * code, exactly one trailing newline. Keeps diffs and version summaries clean.
 */
export function normalizeMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let blank = 0;
  for (const line of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = m[1][0].repeat(m[1].length);
      else if (line.trim().startsWith(fence)) fence = null;
    }
    if (!fence && line.trim() === '') {
      if (++blank > 1) continue;
    } else blank = 0;
    out.push(line);
  }
  return out.join('\n').replace(/\n+$/, '') + '\n';
}
