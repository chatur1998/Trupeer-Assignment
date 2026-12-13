import { useEffect, useRef } from 'react';
import { normalizeMarkdown } from '@studio/shared';
import { EditorContent, useEditor, type Editor as TEditor } from '@tiptap/react';
import { buildExtensions } from './extensions';
import { cloneImages, imageFiles, insertImages, looksLikeMarkdown, markPastedImagesForCloning } from './uploads';
import { Toolbar } from './Toolbar';

interface Props {
  /** Changing this key fully reloads the editor content (document switch / restore). */
  contentKey: string;
  markdown: string;
  onChange: (markdown: string) => void;
  onEditImage: (assetId: string) => void;
  onReady?: (editor: TEditor) => void;
}

export function MarkdownEditor({ contentKey, markdown, onChange, onEditImage, onReady }: Props) {
  // Callbacks live in refs so the editor is created once, not on every render.
  const onChangeRef = useRef(onChange);
  const onEditRef = useRef(onEditImage);
  onChangeRef.current = onChange;
  onEditRef.current = onEditImage;

  const editor = useEditor({
    extensions: buildExtensions({ onEditImage: (id) => onEditRef.current(id), placeholder: true }),
    content: markdown,
    contentType: 'markdown',
    autofocus: false,
    editorProps: {
      attributes: { class: 'ms-doc ms-editor', spellcheck: 'true' },
      transformPasted(slice, view) {
        const pending = new Map<string, string>();
        const out = markPastedImagesForCloning(slice, view, pending);
        if (pending.size) queueMicrotask(() => editorRef.current && cloneImages(editorRef.current, pending));
        return out;
      },
      handlePaste(view, event) {
        const files = imageFiles(event.clipboardData?.files);
        if (files.length) {
          event.preventDefault();
          insertImages(editorRef.current!, files);
          return true;
        }
        // Plain-text markdown (e.g. copied from a README) is converted to rich content.
        const text = event.clipboardData?.getData('text/plain') ?? '';
        const html = event.clipboardData?.getData('text/html') ?? '';
        const inCode = view.state.selection.$from.parent.type.spec.code;
        if (!inCode && text && !html && looksLikeMarkdown(text)) {
          event.preventDefault();
          editorRef.current!.commands.insertContent(text, { contentType: 'markdown' });
          return true;
        }
        return false;
      },
      handleDrop(view, event, _slice, moved) {
        if (moved) return false; // internal drag of an existing node
        const files = imageFiles(event.dataTransfer?.files);
        if (!files.length) return false;
        event.preventDefault();
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
        const $pos = view.state.doc.resolve(pos?.pos ?? view.state.selection.to);
        // Drop between blocks, never inside a word.
        const at = $pos.depth > 0 ? $pos.after(1) : $pos.pos;
        insertImages(editorRef.current!, files, at);
        return true;
      },
    },
    onUpdate({ editor, transaction }) {
      if (!transaction.docChanged) return;
      onChangeRef.current(normalizeMarkdown(editor.getMarkdown()));
    },
  });
  const editorRef = useRef<TEditor | null>(null);
  editorRef.current = editor;

  // Load new content when the document (or a restored version) changes.
  const loadedKey = useRef(contentKey);
  useEffect(() => {
    if (!editor || loadedKey.current === contentKey) return;
    loadedKey.current = contentKey;
    editor.commands.setContent(markdown, { contentType: 'markdown', emitUpdate: false });
    editor.commands.focus('start');
  }, [editor, contentKey, markdown]);

  useEffect(() => {
    if (!editor) return;
    onReady?.(editor);
    // Handle for end-to-end tests and debugging from the console.
    (window as unknown as { __msEditor?: TEditor }).__msEditor = editor;
  }, [editor, onReady]);

  if (!editor) return null;
  return (
    <div className="editor-shell">
      <Toolbar editor={editor} />
      <div className="page" onClick={(e) => e.target === e.currentTarget && editor.commands.focus('end')}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
