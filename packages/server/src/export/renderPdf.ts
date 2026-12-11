import { PDFDocument } from 'pdf-lib';
import type { AssetDTO } from '@studio/shared';
import type { BrowserManager } from './browser.js';
import { renderPrintHtml, type FigureSource } from './printHtml.js';
import { bakeImage } from './bake.js';

export interface ExportSnapshot {
  documentId: string;
  title: string;
  markdown: string;
  /** Document's last-modified time; used as the PDF's dates so output is reproducible. */
  updatedAt: string;
  assets: AssetDTO[];
}

export interface RenderDeps {
  browsers: BrowserManager;
  baseUrl: string;
  resolveBlob: (assetId: string) => { path: string; sha256: string };
}

/** Bump when the print pipeline changes in a way that alters the PDF (invalidates export cache). */
export const RENDERER_VERSION = 3;

const FOOTER = `<div style="width:100%;font-family:Helvetica,Arial,sans-serif;font-size:7.5px;color:#8b8d99;padding:0 18mm;display:flex;justify-content:space-between;-webkit-print-color-adjust:exact;">
<span class="title"></span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;

export async function renderPdf(snap: ExportSnapshot, deps: RenderDeps, signal: AbortSignal): Promise<{ pdf: Uint8Array; pages: number }> {
  // 1. Bake redactions/crops into bitmaps (cached by content hash).
  const figures = new Map<string, FigureSource>();
  for (const asset of snap.assets) {
    const blob = deps.resolveBlob(asset.id);
    const baked = await bakeImage(asset, blob.path, blob.sha256);
    figures.set(asset.id, { asset, bakedHref: baked.href });
  }
  signal.throwIfAborted();

  // 2. Print HTML from the snapshot (not the live document – the user keeps editing).
  const html = renderPrintHtml({ title: snap.title, markdown: snap.markdown, figures, baseUrl: deps.baseUrl });

  // 3. Render in an isolated context of the shared browser.
  const browser = await deps.browsers.get();
  const context = await browser.newContext({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 1 });
  const onAbort = () => void context.close().catch(() => {});
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const page = await context.newPage();
    // Only our own server may be contacted. Anything else (tracking pixels, remote
    // images) is blocked: exports must be offline-deterministic.
    await page.route('**/*', (route) => {
      const url = route.request().url();
      return url.startsWith(deps.baseUrl) || url.startsWith('data:') ? route.continue() : route.abort();
    });
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      // SVG <image> bitmaps: make sure every one is fully decoded before printing.
      const hrefs = [...document.querySelectorAll('image')].map((i) => i.getAttribute('href') || '');
      await Promise.all(
        [...new Set(hrefs)].filter(Boolean).map(
          (h) =>
            new Promise<void>((res) => {
              const img = new Image();
              img.onload = img.onerror = () => res();
              img.src = h;
              img.decode?.().then(() => res(), () => res());
            }),
        ),
      );
    });
    signal.throwIfAborted();
    const raw = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: FOOTER,
      margin: { top: '18mm', bottom: '20mm', left: '18mm', right: '18mm' },
      outline: true, // PDF bookmarks from headings
      tagged: true, // accessible structure tree
    });
    return await normalizePdf(raw, snap);
  } finally {
    signal.removeEventListener('abort', onAbort);
    await context.close().catch(() => {});
  }
}

/**
 * Chromium stamps "now" into the PDF. Replace volatile metadata with values derived
 * from the document itself so the same document always yields identical bytes.
 */
async function normalizePdf(raw: Buffer, snap: ExportSnapshot) {
  const doc = await PDFDocument.load(raw, { updateMetadata: false });
  const when = new Date(snap.updatedAt);
  doc.setTitle(snap.title, { showInWindowTitleBar: true });
  doc.setCreator('Markdown Studio');
  doc.setProducer('Markdown Studio (Chromium)');
  doc.setCreationDate(when);
  doc.setModificationDate(when);
  // Drop any trailer /ID Chromium may have written; pdf-lib writes none by default.
  doc.context.trailerInfo.ID = undefined;
  const pdf = await doc.save({ useObjectStreams: false });
  return { pdf, pages: doc.getPageCount() };
}
