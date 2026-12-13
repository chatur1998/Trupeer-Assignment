# Markdown Studio

A standalone web app for writing documents in markdown, annotating the screenshots inside them, and downloading them as clean, deterministic PDFs.

> Built for the Trupeer *Markdown & Screenshot Editor* assignment. Product craft, reliability and engineering judgment were prioritised over feature count.

![End-to-end: write, annotate and redact a screenshot, export a PDF, browse version history](docs/workflow.gif)

| Editor | Screenshot editor |
|---|---|
| ![Markdown editor](docs/screenshots/editor.png) | ![Screenshot editor with blur, box, arrow and text](docs/screenshots/screenshot-editor.png) |
| **Non-destructive crop** | **Version history (text + images)** |
| ![Crop tool](docs/screenshots/crop.png) | ![Version preview](docs/screenshots/version-history.png) |

A real exported PDF of the sample checkout document (after blurring, annotating and cropping its billing screenshot) is in [`docs/sample-export.pdf`](docs/sample-export.pdf).

**Contents:** [Quick start](#quick-start) · [Features](#features) · [Architecture](#architecture) · [Data model](#data-model) · [Key flows](#key-flows) · [Decisions and tradeoffs](#key-decisions-and-tradeoffs) · [API](#http-api) · [Testing](#testing-and-verification) · [Known gaps / next steps](#what-doesnt-work-yet--what-id-do-next)

---

## Quick start

```bash
npm install && npm start        # → http://localhost:4310
```

- Requires **Node 22.13 or newer** (tested on 22 and 26; `.nvmrc` pins 22). There are no native modules to compile, so `npm install` works on any OS or CPU.
- `npm install` also downloads Playwright's Chromium once (about 150 MB). It is used only to render PDFs.
  To use a browser already on your machine instead: `CHROMIUM_PATH=/path/to/chrome npm install`, then the same variable for `npm start`.
- The three sample documents in [`samples/`](samples) are imported automatically on first start, including the hard cases: the 4K image, the very tall capture and the transparent PNG.

**With Docker** (no local Node or Chromium needed):

```bash
docker compose up --build       # → http://localhost:4310, data kept in a named volume
```

| Command | What it does |
|---|---|
| `npm start` | Builds the web app and serves everything from one Node process on `:4310` |
| `npm run dev` | API on `:4310` plus Vite with hot reload on `:5173` (proxied) |
| `npm test` | Unit, queue and end-to-end tests (the real-Chromium export tests skip themselves if no browser is installed) |
| `npm run typecheck` | Strict TypeScript across all three packages |
| `npm run loadtest` | Fires 12 uncached exports at once while simulating typing; asserts all complete, outputs are byte-identical, and reports editor save latency (`N=30 npm run loadtest` for more) |

| Env variable | Default | Purpose |
|---|---|---|
| `PORT` | `4310` | HTTP port |
| `DATA_DIR` | `./data` | SQLite DB, image blobs, baked bitmaps, PDFs |
| `EXPORT_CONCURRENCY` | `3` | Max PDF renders in parallel (Chromium tabs) |
| `EXPORT_TIMEOUT_MS` | `90000` | Hard timeout per render attempt |
| `EXPORT_MAX_ATTEMPTS` | `2` | Attempts per job (1 retry) |
| `EXPORT_MAX_QUEUE` | `200` | Backlog limit before new exports get `503` |
| `CHROMIUM_PATH` | — | Use a system Chrome/Chromium |
| `MAX_UPLOAD_MB` | `40` | Image upload limit |

---

## Features

### 1. Markdown editor
- **Single-surface inline editor** (like Notion or Typora). Markdown formats as you type: `# ` headings, `- ` / `1. ` / `[ ] ` lists, `> ` quotes, ```` ``` ```` code blocks, `**bold**`, `` `code` ``, `---`.
- Headings, lists, task lists, links, blockquotes, inline and fenced code (syntax-highlighted), and **tables** (insert, add and remove rows and columns).
- **Images at the cursor** by upload button, **drag and drop** (lands between blocks), or **paste from clipboard**. You can keep typing while an upload runs; the image shows a local preview until it's stored.
- Pasting plain-text markdown (from a README, say) is converted to rich content.
- **Copying an image makes an independent copy.** Pasting an image (within a document, or from another document or tab) clones its asset, so annotating the copy never changes the original.
- **Alt text** for every image (the *Alt* button on hover). It's written to the markdown and to the figure's accessible title in the PDF.
- Switching documents while an image is still uploading waits for the upload to finish, so the image is never lost or put in the wrong document.
- **Never loses work.** Every keystroke goes to localStorage first, debounced autosave goes to the backend, saves are retried when offline and flushed when the tab closes, and conflicts between tabs are detected. The save-status pill in the header always shows the true state.

### 2. Screenshot editor
- Click **Edit image** on any screenshot (or double-click it) to open a full-screen editor without leaving the document.
- Tools: **select/move/resize, rectangle, ellipse, arrow, text, blur, crop**. There are colours, three sizes and a "highlight fill" option.
- **Undo/redo** (`⌘Z` / `⌘⇧Z`). A drag counts as one undo step.
- Keyboard: `V R O A T B C` switch tools, `⌫` deletes, arrow keys nudge (`⇧` for ×10), `Enter` applies a crop, `⌘S` saves, `Esc` backs out.
- **Non-destructive.** The original file is never modified. After reopening, every annotation can still be moved, edited or deleted, and crops can be adjusted or **reset**.

### 3. PDF export
- **Asynchronous.** Click *Export PDF* and keep editing; a toast offers the download when the PDF is ready. The dropdown lists recent exports with status, queue position and size.
- **Clean pagination.** No screenshot is split across pages, headings stay with their content, and table headers repeat on each page.
- **Sharp.** Bitmaps are embedded at original resolution (the 3840×2160 capture goes in at 3840 px) and annotations are vectors.
- **Selectable text**, including annotation labels. The PDF also has bookmarks (an outline) and tagged structure.
- **Exact positions.** The editor and the PDF use the same renderer.
- **Deterministic.** The same document always produces byte-identical PDFs.
- **Real redaction.** Blur is burned into the exported pixels and cropped-away pixels are removed.
- **Holds up under load.** A bounded, durable queue with one shared Chromium, retries and timeouts.

### Bonus
- **Local version history** covering text and images. Versions can be previewed (including that version's image edits) and restored, and a restore is itself a version.
- **Trupeer-style UI:** white surfaces, a violet accent, Inter, soft borders and generous radii.

---

## Architecture

### System overview

```mermaid
flowchart LR
  subgraph Browser["Browser (React + TipTap)"]
    ED["Markdown editor<br/>TipTap / ProseMirror"]
    SS["Screenshot editor<br/>SVG canvas + undo stack"]
    VH["Version history<br/>panel + read-only preview"]
    SESS["DocSession<br/>autosave · draft · conflicts"]
    AST["AssetStore<br/>per-image subscriptions"]
    LS[("localStorage<br/>crash-safe drafts")]
  end

  subgraph Shared["@studio/shared (used by both sides)"]
    R["renderAnnotatedSvg()<br/>the ONE image renderer"]
    M["Edit model (zod)<br/>markdown helpers · document.css"]
  end

  subgraph Server["Node · Fastify"]
    API["REST API"]
    SVC["Services<br/>documents · assets · versions"]
    Q["ExportQueue<br/>durable · bounded · retries"]
    BK["bake()<br/>sharp: blur + crop → pixels"]
    PH["Print HTML<br/>markdown-it + page-break rules"]
    BR["BrowserManager<br/>1 shared Chromium"]
    DB[("SQLite (WAL)<br/>documents · assets · versions · exports")]
    FS[("Disk<br/>blobs/ · baked/ · exports/")]
  end

  ED --> SESS --> API
  ED -.render images.-> R
  SS -.render canvas.-> R
  SS --> API
  VH --> API
  SESS --> LS
  ED --- AST
  API --> SVC --> DB
  SVC --> FS
  API --> Q --> BK --> FS
  Q --> PH -.render figures.-> R
  PH --> BR -->|"page.pdf()"| FS
```

### Repository layout

```
packages/
  shared/                     ← imported by BOTH server and web
    src/edits.ts              Image edit model (zod schemas, defaults, geometry helpers)
    src/render.ts             renderAnnotatedSvg(): the single renderer for editor, canvas and PDF
    src/markdown.ts           Asset-URL conventions, extractAssetIds, title, normalizeMarkdown
    src/api.ts                Wire types (DTOs)
    styles/document.css       Document typography shared by the editor and the print page
  server/
    src/app.ts                Fastify app, routes, error handling, static/font serving
    src/db.ts                 SQLite (WAL) + forward-only migrations
    src/services/             documents.ts · assets.ts · versions.ts (business logic)
    src/export/
      queue.ts                Durable export queue (claim, run, retry, timeout, dedupe)
      browser.ts              Shared Chromium lifecycle (lazy launch, auto-relaunch)
      renderPdf.ts            Snapshot → bake → print HTML → page.pdf() → normalize metadata
      printHtml.ts            markdown-it pipeline + pagination CSS + keep-with-next rule
      bake.ts                 sharp: burn blurs into pixels and apply crop at full resolution
    src/seed.ts               Imports samples/ (relative images → assets) on first run
    scripts/loadtest.mjs      Concurrent export load test
    test/                     node:test suites
  web/
    src/editor/               TipTap setup, image node view, uploads (paste/drop), toolbar
    src/screenshot/           ScreenshotEditor, history (undo/redo), geometry
    src/history/              VersionPanel, VersionPreview
    src/lib/                  docSession (autosave), assetStore, exports hook, API client
    src/components/           DocumentView, Toasts
samples/                      Provided sample documents + images (seeded on first run)
data/                         Created at runtime (git-ignored)
```

**Why a three-package monorepo:** the `shared` package is the architectural core. The edit model, the image renderer and the document CSS are imported by both the browser and the PDF renderer, so they cannot diverge. Server and web never duplicate this logic.

**Stack:** TypeScript everywhere · React 19 + Vite · TipTap 3 (ProseMirror) + `@tiptap/markdown` · Fastify 5 · SQLite via Node's built-in `node:sqlite` · sharp · Playwright (Chromium) · markdown-it + highlight.js · pdf-lib · zod.

---

## Data model

```mermaid
erDiagram
  documents ||--o{ versions : "has history"
  documents ||--o{ exports : "has PDF jobs"
  documents }o--o{ assets : "references via markdown ![](/api/assets/id)"

  documents {
    text id PK
    text title "derived from first heading"
    text markdown "source of truth"
    int revision "optimistic concurrency"
    text updated_at
    text deleted_at "soft delete"
  }
  assets {
    text id PK
    text sha256 "blob = data/blobs/sha256.ext (immutable)"
    int width
    int height
    text edits_json "crop + annotations, original-pixel coords"
    int edits_revision "optimistic concurrency"
  }
  versions {
    text id PK
    text document_id FK
    text reason "autosave | image-edit | restore | import"
    text markdown "full snapshot"
    text asset_edits_json "edits of every referenced image"
    text summary "e.g. Edited text (+12 words) · Edited 1 image"
  }
  exports {
    text id PK
    text document_id FK
    text status "queued | running | done | failed"
    text content_hash "dedupe key"
    text snapshot_json "frozen doc + edits at request time"
    int attempts
    text file_name
  }
```

**The image edit model** (`packages/shared/src/edits.ts`) uses coordinates in **original image pixels** throughout:

```jsonc
{
  "version": 1,
  "crop": { "x": 480, "y": 10, "w": 2070, "h": 1110 },        // null = uncropped
  "annotations": [
    { "type": "blur",  "id": "k2", "x": 560, "y": 408, "w": 880, "h": 54, "strength": 23 },
    { "type": "rect",  "id": "p9", "x": 1572, "y": 610, "w": 888, "h": 88, "stroke": "#ef4444", "strokeWidth": 6, "fill": false },
    { "type": "arrow", "id": "a1", "x1": 1250, "y1": 860, "x2": 1560, "y2": 700, "stroke": "#ef4444", "strokeWidth": 6 },
    { "type": "text",  "id": "t4", "x": 900, "y": 840, "text": "Credit applied", "color": "#ef4444", "fontSize": 43 }
  ]
}
```

On disk, image bytes are content-addressed and immutable (`blobs/<sha256>.png`), so every version of every document shares them at no cost. Edits are small JSON, which makes versions cheap.

---

## Key flows

### Typing → persisted

```mermaid
sequenceDiagram
  participant U as User
  participant E as TipTap editor
  participant S as DocSession
  participant L as localStorage
  participant A as API
  U->>E: keystroke
  E->>S: change(getMarkdown())
  S->>L: write draft (synchronous)
  Note over S: debounce 600 ms (max wait 4 s)<br/>one PUT in flight at a time
  S->>A: PUT /documents/:id {markdown, baseRevision}
  alt revision matches
    A-->>S: 200 {revision+1}  → rolling autosave version
    S->>L: clear draft
  else another tab saved first
    A-->>S: 409 {current}
    S-->>U: banner: Keep mine / Load theirs
  else offline / 5xx
    S-->>U: "Offline — saved on this device, retrying" (exponential backoff)
  end
```

### Editing a screenshot

1. The figure in the document is rendered by `renderAnnotatedSvg(asset, edits)`: an SVG whose `viewBox` is the crop, with the original bitmap and vector annotations inside.
2. The editor modal renders **the same SVG** as its base layer, with an interaction overlay on top that shares the same `viewBox` (hit areas, selection handles, crop mask). Pointer positions are mapped to image pixels with `getScreenCTM().inverse()`, so they're exact at any zoom.
3. Changes are immutable snapshots in an undo stack. A drag is `begin → transient… → end`, which makes it one undo step.
4. **Save** sends `PUT /assets/:id/edits {edits, baseRevision, documentId}`. The server validates the edits with zod, snaps the crop to whole pixels and records an `image-edit` version. The asset store then re-renders only the figures that show that image.

### Exporting a PDF

```mermaid
sequenceDiagram
  participant U as User
  participant W as Web
  participant API
  participant Q as ExportQueue
  participant B as bake (sharp)
  participant C as Chromium (shared)
  U->>W: Export PDF
  W->>W: session.flush() (last keystroke saved)
  W->>API: POST /documents/:id/exports
  API->>Q: snapshot(markdown + image edits), hash
  alt identical content already exported
    Q-->>W: 202 {status: done}  (reuses the PDF)
  else
    Q-->>W: 202 {status: queued, queuePosition}
    Note over W: user keeps editing; client polls with backoff
    Q->>Q: atomic claim (UPDATE … RETURNING), ≤ EXPORT_CONCURRENCY
    Q->>B: burn blurs + crop into full-res bitmaps (cached)
    Q->>C: new isolated context · setContent(print HTML) · wait fonts + image decode
    C-->>Q: page.pdf()
    Q->>Q: pdf-lib: fixed metadata/dates → deterministic bytes
    Q-->>W: status done → toast "PDF ready · Download"
  end
```

Failure handling: each attempt has a hard timeout. A failed attempt is re-queued once, then the job is marked `failed` with a readable error. A crashed Chromium is relaunched for the next job. Jobs that were `running` when the server stopped are re-queued on boot.

---

## Key decisions and tradeoffs

**1. Markdown is the stored format; the editor is a view over it.**
Documents are plain markdown in SQLite. Images are standard references (`![alt](/api/assets/<id>)`), so the markdown stays portable and readable. TipTap's serializer HTML-encodes every `&` (turning "SSO & SAML" into `SSO &amp; SAML`). I patched that to keep only the encodings markdown actually needs, and I normalize blank lines, so stored markdown stays clean and diff-friendly.
*Tradeoff:* when markdown round-trips through the editor, the formatting is normalized (for example, tables are re-padded). The meaning is preserved, and I verified this on all three samples.

**2. Image edits are data, not pixels.**
Each asset points to an immutable original plus an `edits` JSON in original-pixel coordinates. That is what makes "every annotation can still be moved, edited or deleted" and "crops can be adjusted or reset" hold permanently. Each upload gets its own asset row even when the bytes are identical, so editing one copy never changes another. The same rule applies to **copy/paste**: a ProseMirror `transformPasted` hook swaps every pasted image for a placeholder and asks the server to **clone** the asset (a new row pointing at the same immutable file, with the edits copied). Edits are therefore always scoped to one image in one place. Dragging an image within a document is a move, so it isn't cloned.

**3. One renderer for the editor, the screenshot canvas and the PDF.**
`renderAnnotatedSvg()` lives in `shared/` and is called in all three places. That is the guarantee that annotations appear "in the exact position shown in the editor". Annotations are SVG vectors, so they are crisp at any zoom and their text is selectable in the PDF.
*Rejected:* Konva or Fabric canvases. They would need a second rendering path for the PDF, or would rasterize annotations, which loses sharpness and selectable text.

**4. Blur and crop are baked for export.**
A live SVG blur is only an overlay: the PDF would still embed the original image, and `pdfimages` could extract the un-blurred IBAN. At export time `sharp` burns each blur into the pixels with the same Gaussian σ as the editor and removes cropped-away pixels, at full resolution. The result is cached by content hash. I verified that the image embedded in the exported sample is the blurred, cropped bitmap.

**5. One durable, bounded queue and one shared Chromium.**
Launching a browser per export costs hundreds of milliseconds and about 150 MB, so ten concurrent exports would mean ten browsers. Instead, each job gets an isolated `BrowserContext` in one Chromium, and concurrency is capped. Jobs are stored in SQLite and claimed atomically, so a restart loses nothing. Identical content reuses the finished PDF, and identical jobs in flight share one render. The queue rejects new jobs with `503` past its backlog limit instead of degrading.
*Tradeoff:* the workers run in the server process. Rendering itself happens in Chromium's own processes, so the Node event loop only waits on I/O; the measured save latency under load is below. Scaling across machines would mean moving the workers out (see next steps).

**6. Pagination is deterministic CSS plus a markdown-it rule, not guesswork.**
- Figures use `break-inside: avoid` and their size is capped by `min(column width, natural width, max-height × aspect ratio)`, so the 1920×3740 capture always fits on a single page. The same sizing rule is used in the editor.
- A markdown-it core rule wraps each heading with the block that follows it in an unbreakable container (**keep-with-next**), so a heading is never left at the bottom of a page. Very long followers (big tables or code) stay breakable and rely on `break-after: avoid-page`; this is verified by a stress test (see [Testing](#testing-and-verification)).
- Table headers repeat and rows never split. Code wraps instead of being clipped.
- Raw HTML in markdown is **escaped**, because the print page runs in a real browser with access to the local server. External images aren't fetched, which keeps exports deterministic and offline.

**7. Determinism is designed in.**
Fonts are bundled and served locally (no network). Chromium runs with `--font-render-hinting=none`. pdf-lib replaces Chromium's "now" timestamps with the document's own `updatedAt` and writes without volatile IDs. Three separate uncached exports of the same document gave the same SHA-256.

**8. Autosave is built so work can't be lost.**
The `DocSession` class owns persistence: a synchronous local draft, debounced saves sent one at a time, offline retries with backoff, a `keepalive` flush on tab close, and **optimistic concurrency** (`baseRevision` → `409`) so two tabs produce an explicit choice instead of silent data loss. On load, a leftover draft is restored automatically if it was based on the current server revision, and offered to the user otherwise. Export calls `flush()` first, so the PDF always contains the last keystroke.

**9. Version history snapshots text and images together.**
Each version stores the full markdown plus the edits of every image it references, so restoring brings back text and screenshots together. Autosaves within 60 s update one rolling version to keep the history readable. A restore is itself a new version, so it can be undone. Each version has a summary such as "Edited text (+12 words) · Edited 1 image".

**10. SQLite instead of Postgres.**
The brief asks for local persistence and no cloud setup. SQLite in WAL mode gives transactions and concurrent readers with zero configuration. The service layer is plain SQL behind small classes, so swapping the database is contained.
We use Node's **built-in** `node:sqlite` driver through a thin wrapper (`server/src/db.ts`) rather than a native addon such as `better-sqlite3`. Native addons need a prebuilt binary for every Node version, OS and CPU, and fail to install (C++ compile errors) on Node releases they don't support yet. The built-in module ships with Node, so there is nothing to compile. The wrapper adds statement caching and nestable transactions (SAVEPOINTs).

---

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/documents` | List documents (newest first) |
| `POST` | `/api/documents` | Create `{markdown}` |
| `GET` | `/api/documents/:id` | Get document |
| `PUT` | `/api/documents/:id` | Save `{markdown, baseRevision, force?}` → `409` on conflict |
| `DELETE` | `/api/documents/:id` | Soft delete |
| `POST` | `/api/documents/:id/duplicate` | Duplicate (also clones its images) |
| `POST` | `/api/assets` | Upload image (multipart, PNG/JPEG/WebP/GIF, EXIF-rotated) |
| `GET` | `/api/assets/:id` | Metadata + current edits |
| `POST` | `/api/assets/:id/clone` | Independent copy (same file, copied edits), used on paste and duplicate |
| `GET` | `/api/assets/:id/original` | Original bytes (immutable, cached forever) |
| `PUT` | `/api/assets/:id/edits` | Save `{edits, baseRevision, documentId}` → `409` on conflict |
| `GET` | `/api/documents/:id/versions` | Version list |
| `GET` | `/api/documents/:id/versions/:vid` | Version with markdown, image edits and assets |
| `POST` | `/api/documents/:id/versions/:vid/restore` | Restore (creates a new version) |
| `POST` | `/api/documents/:id/exports` | Start export → `202` job (`?fresh=1` bypasses the cache) |
| `GET` | `/api/documents/:id/exports` | Recent export jobs |
| `GET` | `/api/exports/:id` | Job status / queue position |
| `GET` | `/api/exports/:id/download` | The PDF |
| `GET` | `/api/health` | Liveness + queue stats |

Errors are always JSON: `{ "error": "message", "code": "conflict" | "not_found" | "bad_request" | "queue_full" | … }`.

---

## Testing and verification

Every claim below can be reproduced with the command next to it.

### Automated (`npm test`, 23 tests)

| Area | What's tested |
|---|---|
| Shared renderer | viewBox follows the crop; baked mode never references the original; text escaping; deterministic output |
| Data model | Edit validation; rect normalization; asset-id extraction; markdown normalization |
| Persistence | Optimistic concurrency (`409`); idempotent saves; version coalescing; restore of text **and** image edits; crop pixel snapping |
| Images | Upload validation; per-upload edit isolation; **clone gives an independent copy sharing the file** |
| Print HTML | Figure sizing; keep-with-next wrapper; raw HTML escaped; task lists |
| **Export queue** (`test/queue.test.ts`) | 12 jobs never exceed the concurrency limit; transient failure is retried and succeeds; permanent failure ends `failed` with a user-safe message; a hung render is killed by the timeout; **the PDF uses the snapshot, not later edits**; jobs left `running` by a crash are re-queued on boot; identical concurrent requests render once |
| **Real export** (`test/export.e2e.test.ts`) | All three sample documents through real Chromium: two independent renders are **byte-identical**; the 4K screenshot is embedded at **3840 px**; a blurred and cropped image is embedded **as the cropped bitmap only** |

### Hard PDF cases

`packages/server/scripts/check-pdf.py` (needs `pip install pymupdf`) inspects the PDF file itself. For each one it reports orphaned headings, images split across pages, every embedded image's pixel size, and whether text is selectable.

| Check | Command | Result |
|---|---|---|
| All three sample PDFs | `python3 packages/server/scripts/check-pdf.py <pdfs>` | All pass: 0 orphaned headings, 0 split images, images at original size (3840×2160, 1920×3740, 1800×906…), text selectable |
| Headings before long tables and code at many page positions | `python3 packages/server/scripts/check-pdf.py --stress 12` | 12 generated documents, 145 pages: **0 orphaned headings** |
| Is the stress check meaningful? | Same documents rendered with the page-break rules removed | **14 orphaned headings**, so the detector catches orphans and the rules prevent them |
| Annotation positions | Visual comparison of editor and PDF ([`docs/sample-export.pdf`](docs/sample-export.pdf)) | Identical: both use `renderAnnotatedSvg()` |
| Annotation text selectable | Extract text from the sample PDF | "Credit applied to INV-0804" is extractable |

### Load (`npm run loadtest`, defaults: 12 uncached exports across the 3 samples)

| Measure | Result (laptop-class, 2 cores) |
|---|---|
| 12 concurrent uncached exports | All done in **8.2 s**, 0 failures |
| Repeat exports of each document | **Byte-identical** |
| Editor save latency during the load | p50 **3.1 ms**, p95 **26 ms** |
| Chromium killed mid-render (manual) | Jobs retried automatically and completed |

### Browser end-to-end (manual scripts, Playwright)
Annotate → save → reload → still editable; crop → reset; copy an image from document A into B, edit it in B, A unchanged; switch documents during a slow upload (image kept in the right document); restore an old version (text and image edits both revert).

---

## What doesn't work yet / what I'd do next

- **Real-time collaboration.** Conflicts are detected and resolved by choosing one version for the whole document, not merged. The next step is Yjs on the ProseMirror document.
- **No garbage collection** for old PDFs, baked bitmaps or orphaned blobs. A periodic sweep would handle all three.
- **Screenshot editor:** no shape rotation, no text background box, no copy/paste of annotations. Chrome can draw a faint tile seam in the *live* blur on very large regions; the exported, baked blur is unaffected.
- **Pagination:** headings followed by very long code or tables rely on Chromium's `break-after: avoid`. It held in every stress test (0 orphans in 145 pages), but it's a browser behaviour rather than our own layout pass. A post-layout measurement pass would make it a guarantee.
- **Horizontal scaling:** move export workers to a separate process (the jobs table already supports multiple workers through atomic claims) or to Redis/BullMQ.
- **Leaving with the browser Back button during an upload** isn't intercepted (links in the app are), so that one upload can be lost. A `popstate` guard would close this.
- **Very large documents:** the editor serializes the whole document to markdown on each change. That's a few milliseconds at these sizes; for book-length documents I'd serialize inside the autosave debounce instead.
- **Smaller items:** the bundle is about 1.1 MB (lazy-load the highlight grammars); no markdown/zip import in the UI (the importer exists server-side in `seed.ts`); mobile layout is basic; no image captions.

---

## Development notes

- **Adding an annotation type:** add a schema to `AnnotationSchema` (`shared/src/edits.ts`), a `case` in `renderAnnotation()` (`shared/src/render.ts`), a tool entry and creation branch in `ScreenshotEditor.tsx`, and a bounds case in `geometry.ts`. The PDF picks it up automatically.
- **Changing print output:** bump `RENDERER_VERSION` in `server/src/export/renderPdf.ts` so cached PDFs are invalidated.
- **Schema changes:** append a migration to `MIGRATIONS` in `server/src/db.ts`. Migrations are forward-only and tracked with `PRAGMA user_version`.
