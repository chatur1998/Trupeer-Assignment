import { useRef, useState } from 'react';
import { useEditorState, type Editor } from '@tiptap/react';
import {
  Bold, Italic, Strikethrough, Code, Link2, List, ListOrdered, ListChecks, Quote, SquareCode,
  Table, ImagePlus, Minus, Undo2, Redo2, Heading1, Heading2, Heading3, Pilcrow,
  BetweenHorizontalStart, BetweenVerticalStart, Trash2, Rows3, Columns3,
} from 'lucide-react';
import { insertImages, imageFiles } from './uploads';

function Btn(p: { label: string; active?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode; shortcut?: string }) {
  return (
    <button
      type="button"
      className={`tb-btn${p.active ? ' is-active' : ''}`}
      disabled={p.disabled}
      title={p.shortcut ? `${p.label} (${p.shortcut})` : p.label}
      aria-label={p.label}
      aria-pressed={p.active}
      onMouseDown={(e) => e.preventDefault() /* keep editor selection */}
      onClick={p.onClick}
    >
      {p.children}
    </button>
  );
}

const mod = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';

export function Toolbar({ editor }: { editor: Editor }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkValue, setLinkValue] = useState('');
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive('heading', { level: 1 }),
      h2: e.isActive('heading', { level: 2 }),
      h3: e.isActive('heading', { level: 3 }),
      p: e.isActive('paragraph'),
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      link: e.isActive('link'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const c = () => editor.chain().focus();

  const openLink = () => {
    setLinkValue(editor.getAttributes('link').href ?? '');
    setLinkOpen(true);
  };
  const applyLink = () => {
    const href = linkValue.trim();
    if (!href) c().extendMarkRange('link').unsetLink().run();
    else c().extendMarkRange('link').setLink({ href: /^[a-z]+:|^\/|^#/i.test(href) ? href : `https://${href}` }).run();
    setLinkOpen(false);
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      <div className="tb-group">
        <Btn label="Undo" shortcut={`${mod}Z`} disabled={!s.canUndo} onClick={() => c().undo().run()}><Undo2 size={16} /></Btn>
        <Btn label="Redo" shortcut={`${mod}⇧Z`} disabled={!s.canRedo} onClick={() => c().redo().run()}><Redo2 size={16} /></Btn>
      </div>
      <div className="tb-group">
        <Btn label="Text" active={s.p} onClick={() => c().setParagraph().run()}><Pilcrow size={16} /></Btn>
        <Btn label="Heading 1" shortcut="# " active={s.h1} onClick={() => c().toggleHeading({ level: 1 }).run()}><Heading1 size={16} /></Btn>
        <Btn label="Heading 2" shortcut="## " active={s.h2} onClick={() => c().toggleHeading({ level: 2 }).run()}><Heading2 size={16} /></Btn>
        <Btn label="Heading 3" shortcut="### " active={s.h3} onClick={() => c().toggleHeading({ level: 3 }).run()}><Heading3 size={16} /></Btn>
      </div>
      <div className="tb-group">
        <Btn label="Bold" shortcut={`${mod}B`} active={s.bold} onClick={() => c().toggleBold().run()}><Bold size={16} /></Btn>
        <Btn label="Italic" shortcut={`${mod}I`} active={s.italic} onClick={() => c().toggleItalic().run()}><Italic size={16} /></Btn>
        <Btn label="Strikethrough" active={s.strike} onClick={() => c().toggleStrike().run()}><Strikethrough size={16} /></Btn>
        <Btn label="Inline code" shortcut="`code`" active={s.code} onClick={() => c().toggleCode().run()}><Code size={16} /></Btn>
        <span className="tb-pop-anchor">
          <Btn label="Link" active={s.link} onClick={openLink}><Link2 size={16} /></Btn>
          {linkOpen && (
            <form className="popover link-pop" onSubmit={(e) => (e.preventDefault(), applyLink())}>
              <input
                autoFocus
                placeholder="Paste or type a link…"
                value={linkValue}
                onChange={(e) => setLinkValue(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setLinkOpen(false)}
                onBlur={() => setTimeout(() => setLinkOpen(false), 150)}
              />
              <button className="btn btn-sm btn-primary" type="submit">Apply</button>
            </form>
          )}
        </span>
      </div>
      <div className="tb-group">
        <Btn label="Bulleted list" shortcut="- " active={s.bullet} onClick={() => c().toggleBulletList().run()}><List size={16} /></Btn>
        <Btn label="Numbered list" shortcut="1. " active={s.ordered} onClick={() => c().toggleOrderedList().run()}><ListOrdered size={16} /></Btn>
        <Btn label="Checklist" shortcut="[ ] " active={s.task} onClick={() => c().toggleTaskList().run()}><ListChecks size={16} /></Btn>
        <Btn label="Quote" shortcut="> " active={s.quote} onClick={() => c().toggleBlockquote().run()}><Quote size={16} /></Btn>
        <Btn label="Code block" shortcut="``` " active={s.codeBlock} onClick={() => c().toggleCodeBlock().run()}><SquareCode size={16} /></Btn>
        <Btn label="Divider" shortcut="---" onClick={() => c().setHorizontalRule().run()}><Minus size={16} /></Btn>
      </div>
      <div className="tb-group">
        <Btn label="Insert table" onClick={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}><Table size={16} /></Btn>
        <Btn label="Insert image (or paste / drop)" onClick={() => fileRef.current?.click()}><ImagePlus size={16} /></Btn>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={(e) => {
            insertImages(editor, imageFiles(e.target.files));
            e.target.value = '';
          }}
        />
      </div>
      {s.table && (
        <div className="tb-group tb-contextual">
          <Btn label="Add row below" onClick={() => c().addRowAfter().run()}><BetweenHorizontalStart size={16} /></Btn>
          <Btn label="Add column right" onClick={() => c().addColumnAfter().run()}><BetweenVerticalStart size={16} /></Btn>
          <Btn label="Delete row" onClick={() => c().deleteRow().run()}><Rows3 size={16} /></Btn>
          <Btn label="Delete column" onClick={() => c().deleteColumn().run()}><Columns3 size={16} /></Btn>
          <Btn label="Delete table" onClick={() => c().deleteTable().run()}><Trash2 size={16} /></Btn>
        </div>
      )}
    </div>
  );
}
