import type { Editor } from '@tiptap/core';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { assetIdFromUrl, assetUrl } from '@studio/shared';
import { api } from '../lib/api';
import { assetStore } from '../lib/assetStore';
import { toast } from '../components/Toasts';

const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_BYTES = 40 * 1024 * 1024;

// ── In-flight work tracking ────────────────────────────────────────────────
// Uploads/clones patch the editor when they finish. If the user switched documents
// meanwhile, that editor is gone and the image would be silently lost, so the app
// waits for these before leaving a document (and warns before closing the tab).
const inflight = new Set<Promise<unknown>>();
function track<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  const done = () => inflight.delete(p);
  p.then(done, done);
  return p;
}
export const pendingImageWork = () => inflight.size;
export async function waitForImageWork(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight]);
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (inflight.size) e.preventDefault(); // browser shows "Leave site?" while an upload runs
  });
}

export function imageFiles(list: FileList | File[] | null | undefined): File[] {
  return Array.from(list ?? []).filter((f) => f.type.startsWith('image/'));
}

/**
 * Insert images at a position (or the cursor) and upload them.
 *
 * The node appears immediately with a local preview so the user can keep typing;
 * when the upload finishes the node is swapped to the real asset URL in a
 * transaction excluded from undo history (undo should remove the image, not
 * revert it to "uploading").
 */
export function insertImages(editor: Editor, files: File[], pos?: number) {
  let at = pos ?? editor.state.selection.to;
  for (const file of files) {
    if (!ACCEPTED.includes(file.type)) {
      toast.error(`${file.name || 'That file'} isn't a supported image (PNG, JPEG, WebP or GIF).`);
      continue;
    }
    if (file.size > MAX_BYTES) {
      toast.error(`${file.name} is larger than 40 MB.`);
      continue;
    }
    const uploadId = crypto.randomUUID();
    const previewUrl = URL.createObjectURL(file);
    const alt = file.name && !/^image\.\w+$/.test(file.name) ? file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ') : 'Screenshot';
    editor
      .chain()
      .insertContentAt(at, { type: 'image', attrs: { uploadId, previewUrl, alt, src: '' } })
      .run();
    at = editor.state.selection.to;

    track(api.uploadImage(file, file.name || 'pasted.png'))
      .then((asset) => {
        assetStore.put(asset);
        replaceUpload(editor, uploadId, (tr, p, attrs) =>
          tr.setNodeMarkup(p, undefined, { ...attrs, src: assetUrl(asset.id), uploadId: null, previewUrl: null }),
        );
      })
      .catch((e: Error) => {
        toast.error(`Upload failed: ${e.message}`);
        replaceUpload(editor, uploadId, (tr, p, _a, size) => tr.delete(p, p + size));
      })
      .finally(() => setTimeout(() => URL.revokeObjectURL(previewUrl), 1000));
  }
}

/**
 * Pasted images must not share edit state with their source.
 *
 * An image's edits live on its asset, so pasting `![](/api/assets/abc)` into another
 * document (or twice into the same one) would make both copies change together.
 * `transformPasted` runs synchronously on every paste/drop: we swap each pasted
 * asset image for a "copying" placeholder, then `cloneImages()` asks the server for
 * a copy (new asset row, same immutable file, same edits) and swaps it in.
 * Moving an image by dragging inside a document is a move, not a copy: untouched.
 */
export function markPastedImagesForCloning(slice: Slice, view: EditorView, pending: Map<string, string>): Slice {
  if (view.dragging?.move) return slice;
  const map = (frag: Fragment): Fragment => {
    const out: PMNode[] = [];
    frag.forEach((node) => {
      const sourceId = node.type.name === 'image' && !node.attrs.uploadId ? assetIdFromUrl(node.attrs.src) : null;
      if (sourceId) {
        const uploadId = crypto.randomUUID();
        pending.set(uploadId, sourceId);
        out.push(node.type.create({ ...node.attrs, src: '', uploadId, previewUrl: null }));
      } else {
        out.push(node.isLeaf ? node : node.copy(map(node.content)));
      }
    });
    return Fragment.fromArray(out);
  };
  const content = map(slice.content);
  return pending.size ? new Slice(content, slice.openStart, slice.openEnd) : slice;
}

export function cloneImages(editor: Editor, pending: Map<string, string>) {
  for (const [uploadId, sourceId] of pending) {
    track(api.cloneAsset(sourceId))
      .then((asset) => {
        assetStore.put(asset);
        replaceUpload(editor, uploadId, (tr, p, attrs) =>
          tr.setNodeMarkup(p, undefined, { ...attrs, src: assetUrl(asset.id), uploadId: null }),
        );
      })
      .catch((e: Error) => {
        // Never lose the image: fall back to referencing the original asset.
        toast.error(`Couldn't copy the image (${e.message}). It's linked to the original instead.`);
        replaceUpload(editor, uploadId, (tr, p, attrs) =>
          tr.setNodeMarkup(p, undefined, { ...attrs, src: assetUrl(sourceId), uploadId: null }),
        );
      });
  }
  pending.clear();
}

type Tr = Editor['state']['tr'];

function replaceUpload(
  editor: Editor,
  uploadId: string,
  apply: (tr: Tr, pos: number, attrs: Record<string, unknown>, size: number) => Tr,
) {
  if (editor.isDestroyed) return;
  let found: { pos: number; attrs: Record<string, unknown>; size: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'image' && node.attrs.uploadId === uploadId) {
      found = { pos, attrs: node.attrs, size: node.nodeSize };
      return false;
    }
    return true;
  });
  if (!found) return; // user deleted it while uploading
  const f = found as { pos: number; attrs: Record<string, unknown>; size: number };
  const tr = apply(editor.state.tr, f.pos, f.attrs, f.size);
  tr.setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

/** Heuristic: does pasted plain text look like markdown worth converting? */
export function looksLikeMarkdown(text: string): boolean {
  return /(^|\n)(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|\|.+\|)|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|!\[[^\]]*\]\(/.test(text);
}
