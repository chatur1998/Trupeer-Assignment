import type { Editor } from '@tiptap/core';
import { assetUrl } from '@studio/shared';
import { api } from '../lib/api';
import { assetStore } from '../lib/assetStore';
import { toast } from '../components/Toasts';

const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_BYTES = 40 * 1024 * 1024;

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

    api
      .uploadImage(file, file.name || 'pasted.png')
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
