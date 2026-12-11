import fs from 'node:fs';
import path from 'node:path';
import MarkdownIt, { type StateCore, type Token, type Options } from 'markdown-it';
import hljs from 'highlight.js';
import { type AssetDTO, assetIdFromUrl, esc, renderAnnotatedSvg, viewRect } from '@studio/shared';
import { REPO_ROOT } from '../config.js';

const DOCUMENT_CSS = fs.readFileSync(path.join(REPO_ROOT, 'packages/shared/styles/document.css'), 'utf8');

export interface FigureSource {
  asset: AssetDTO;
  bakedHref: string;
}

/**
 * Print-specific layout rules. These are what make the PDF meet the brief:
 *  - figures are unbreakable and height-capped (see document.css) so no screenshot
 *    is ever split across pages, even the 3740px-tall capture;
 *  - headings can't be the last thing on a page (keep-with-next);
 *  - tables repeat their header row and never split a row;
 *  - code blocks wrap instead of being clipped at the page edge.
 */
const PRINT_CSS = `
@page { size: A4; margin: 18mm 18mm 20mm 18mm; }
html, body { margin: 0; padding: 0; background: #fff; }
body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.ms-doc { font-size: 10.5pt; }
.ms-doc h1 { font-size: 22pt; }
.ms-doc h2 { font-size: 15.5pt; }
.ms-doc h3 { font-size: 12.5pt; }
.ms-doc h1, .ms-doc h2, .ms-doc h3, .ms-doc h4, .ms-doc h5, .ms-doc h6 { break-after: avoid-page; break-inside: avoid; }
.ms-keep { break-inside: avoid-page; }
.ms-doc .ms-figure { break-inside: avoid-page; break-before: auto; }
.ms-doc .ms-figure > svg { box-shadow: none; outline: 0.6pt solid #e6e4ee; outline-offset: -0.3pt; }
.ms-doc pre { white-space: pre-wrap; word-break: break-word; overflow: visible; font-size: 8.4pt; }
.ms-doc table { break-inside: auto; overflow: visible; }
.ms-doc thead { display: table-header-group; }
.ms-doc tr, .ms-doc li, .ms-doc blockquote { break-inside: avoid-page; }
.ms-doc p { orphans: 3; widows: 3; }
`;

function fontFaces(baseUrl: string): string {
  return `
@font-face { font-family: 'Inter Variable'; font-style: normal; font-display: block; font-weight: 100 900;
  src: url(${baseUrl}/fonts/inter-latin-wght-normal.woff2) format('woff2-variations'); }
@font-face { font-family: 'Inter Variable'; font-style: normal; font-display: block; font-weight: 100 900;
  src: url(${baseUrl}/fonts/inter-latin-ext-wght-normal.woff2) format('woff2-variations');
  unicode-range: U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF; }
@font-face { font-family: 'Inter'; font-style: normal; font-display: block; font-weight: 100 900;
  src: url(${baseUrl}/fonts/inter-latin-wght-normal.woff2) format('woff2-variations'); }
@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-display: block; font-weight: 400;
  src: url(${baseUrl}/fonts/jetbrains-mono-latin-400-normal.woff2) format('woff2'); }
@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-display: block; font-weight: 600;
  src: url(${baseUrl}/fonts/jetbrains-mono-latin-600-normal.woff2) format('woff2'); }
`;
}

interface Env {
  figures: Map<string, FigureSource>;
  counter: { n: number };
}

function createMarkdown(): MarkdownIt {
  const md: MarkdownIt = new MarkdownIt({
    // Raw HTML is NOT rendered: the print page runs in a real browser with access to
    // the local server, so documents must not be able to inject scripts or fetches.
    html: false,
    linkify: true,
    typographer: false,
    highlight(code: string, lang: string): string {
      const language = lang && hljs.getLanguage(lang) ? lang : null;
      const html = language
        ? hljs.highlight(code, { language, ignoreIllegals: true }).value
        : md.utils.escapeHtml(code);
      return `<pre class="ms-code"><code class="hljs${language ? ` language-${language}` : ''}">${html}</code></pre>`;
    },
  });

  // Block images: a paragraph that only contains an image becomes a <figure>.
  md.core.ruler.after('inline', 'ms_block_images', (state: StateCore) => {
    const t = state.tokens;
    for (let i = 0; i < t.length - 2; i++) {
      if (t[i].type !== 'paragraph_open' || t[i + 1].type !== 'inline' || t[i + 2].type !== 'paragraph_close') continue;
      const kids = (t[i + 1].children ?? []).filter((c: Token) => !(c.type === 'text' && !c.content.trim()) && c.type !== 'softbreak');
      if (kids.length && kids.every((c: Token) => c.type === 'image')) {
        t[i].hidden = true;
        t[i + 2].hidden = true;
        for (const k of kids) k.meta = { ...(k.meta ?? {}), block: true };
      }
    }
  });

  // GitHub task lists: "- [x] done"
  md.core.ruler.after('inline', 'ms_task_lists', (state: StateCore) => {
    const t = state.tokens;
    for (let i = 2; i < t.length; i++) {
      if (t[i].type !== 'inline' || t[i - 1].type !== 'paragraph_open' || t[i - 2].type !== 'list_item_open') continue;
      const first = t[i].children?.[0];
      const m = first && first.type === 'text' ? /^\[([ xX])\]\s+/.exec(first.content) : null;
      if (!m || !first) continue;
      first.content = first.content.slice(m[0].length);
      const box = new state.Token('html_inline', '', 0);
      box.content = `<input type="checkbox" disabled${m[1] !== ' ' ? ' checked' : ''}> `;
      t[i].children!.unshift(box);
      t[i - 2].attrJoin('class', 'task-list-item');
      // mark the parent list
      for (let j = i - 3; j >= 0; j--) {
        if (t[j].type === 'bullet_list_open' && t[j].level === t[i - 2].level - 1) {
          t[j].attrJoin('class', 'contains-task-list');
          break;
        }
      }
    }
  });

  // Keep-with-next: wrap each top-level heading together with the block that follows
  // it in an unbreakable container, so a heading always moves to the next page with
  // its content. Very long followers (huge code/tables) stay breakable; the heading
  // then relies on `break-after: avoid-page`, which Chromium honours.
  md.core.ruler.push('ms_keep_with_next', (state: StateCore) => {
    const t = state.tokens;
    const out: Token[] = [];
    for (let i = 0; i < t.length; i++) {
      const tok = t[i];
      if (tok.type !== 'heading_open' || tok.level !== 0) {
        out.push(tok);
        continue;
      }
      const headEnd = i + 2; // heading_open, inline, heading_close
      const next = headEnd + 1;
      let end = next;
      if (next < t.length && t[next].nesting === 1) {
        while (end < t.length && !(t[end].nesting === -1 && t[end].level === t[next].level)) end++;
      }
      const follower = t.slice(next, end + 1);
      const tooLong =
        follower.length === 0 ||
        t[next]?.type === 'heading_open' ||
        follower.reduce((n: number, x: Token) => n + (x.content?.length ?? 0), 0) > 1800 ||
        follower.filter((x: Token) => x.type === 'tr_open').length > 14;
      if (tooLong) {
        out.push(...t.slice(i, headEnd + 1));
        i = headEnd;
        continue;
      }
      const open = new state.Token('html_block', '', 0);
      open.content = '<div class="ms-keep">\n';
      const close = new state.Token('html_block', '', 0);
      close.content = '</div>\n';
      out.push(open, ...t.slice(i, end + 1), close);
      i = end;
    }
    state.tokens = out;
  });

  md.renderer.rules.image = (tokens: Token[], idx: number, _opts: Options, env: Env) => {
    const tok = tokens[idx];
    const src = tok.attrGet('src') ?? '';
    const alt = tok.children ? md.renderer.renderInlineAsText(tok.children, md.options, env) : tok.content;
    const id = assetIdFromUrl(src);
    const fig = id ? env.figures.get(id) : undefined;
    const block = !!tok.meta?.block;
    let inner: string;
    if (fig) {
      const v = viewRect(fig.asset, fig.asset.edits);
      inner = renderAnnotatedSvg(fig.asset, fig.asset.edits, {
        idPrefix: `f${env.counter.n++}`,
        imageHref: fig.asset.url,
        baked: { href: fig.bakedHref },
        title: alt,
      });
      return `<figure class="ms-figure" style="--w:${v.w};--h:${v.h}">${inner}</figure>`;
    }
    if (src.startsWith('data:image/')) {
      return `<img src="${esc(src)}" alt="${esc(alt)}" style="max-width:100%">`;
    }
    // External / unknown images are not fetched during export (determinism + privacy).
    inner = `<span class="ms-figure-missing">Image not available offline: ${esc(alt || src)}</span>`;
    return block ? `<figure class="ms-figure">${inner}</figure>` : inner;
  };

  return md;
}

const md = createMarkdown();

export function renderPrintHtml(opts: {
  title: string;
  markdown: string;
  figures: Map<string, FigureSource>;
  baseUrl: string;
}): string {
  const env: Env = { figures: opts.figures, counter: { n: 0 } };
  const body = md.render(opts.markdown, env);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<base href="${opts.baseUrl}/">
<title>${esc(opts.title)}</title>
<style>${fontFaces(opts.baseUrl)}${DOCUMENT_CSS}${PRINT_CSS}</style>
</head><body><main class="ms-doc">${body}</main></body></html>`;
}
