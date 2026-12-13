import { useMemo, useState } from 'react';
import Image from '@tiptap/extension-image';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import { Loader2, PencilRuler, ImageOff, Captions } from 'lucide-react';
import { assetIdFromUrl, renderAnnotatedSvg, viewRect } from '@studio/shared';
import { useAsset, useEditsOverride } from '../lib/assetStore';

export interface ImageNodeOptions {
  onEditImage: (assetId: string) => void;
}

let instance = 0;

/**
 * Block image node. Markdown stays standard (`![alt](/api/assets/<id>)`); the view
 * renders the image through the shared SVG renderer so edits show inline exactly as
 * they will in the PDF. `uploadId` marks an image whose upload is still running:
 * it shows a local preview and is skipped when serializing to markdown, so a
 * temporary blob URL can never be persisted.
 */
export const ImageNode = Image.extend<ImageNodeOptions & Record<string, unknown>>({
  inline: false,
  group: 'block',
  draggable: true,

  addOptions() {
    return { ...this.parent?.(), onEditImage: () => {} } as ImageNodeOptions & Record<string, unknown>;
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      uploadId: { default: null, rendered: false },
      previewUrl: { default: null, rendered: false },
    };
  },

  renderMarkdown(node) {
    const a = node.attrs ?? {};
    if (a.uploadId || !a.src) return '';
    const alt = String(a.alt ?? '').replace(/[[\]]/g, '');
    return a.title ? `![${alt}](${a.src} "${String(a.title).replace(/"/g, '')}")` : `![${alt}](${a.src})`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageView);
  },
});

function ImageView({ node, selected, extension, editor, updateAttributes }: ReactNodeViewProps) {
  const { src, alt, uploadId, previewUrl } = node.attrs as {
    src: string;
    alt: string | null;
    uploadId: string | null;
    previewUrl: string | null;
  };
  const assetId = assetIdFromUrl(src);
  const entry = useAsset(assetId);
  const override = useEditsOverride();
  const prefix = useMemo(() => `im${++instance}`, []);
  const onEdit = (extension.options as ImageNodeOptions).onEditImage;
  const [altDraft, setAltDraft] = useState<string | null>(null);
  const saveAlt = () => {
    if (altDraft !== null) updateAttributes({ alt: altDraft.trim() });
    setAltDraft(null);
  };

  let body: React.ReactNode;
  if (uploadId) {
    body = (
      <div className="ms-figure ms-uploading">
        {previewUrl ? <img src={previewUrl} alt="" /> : <div className="ms-figure-loading" />}
        <span className="ms-upload-badge">
          <Loader2 className="spin" size={14} /> {previewUrl ? 'Uploading…' : 'Copying image…'}
        </span>
      </div>
    );
  } else if (assetId && entry?.status === 'ready') {
    const asset = entry.asset;
    const edits = override?.[asset.id] ?? asset.edits;
    const v = viewRect(asset, edits);
    const svg = renderAnnotatedSvg(asset, edits, { idPrefix: prefix, imageHref: asset.url, title: alt ?? '' });
    body = (
      <div
        className="ms-figure"
        style={{ ['--w' as string]: v.w, ['--h' as string]: v.h }}
        dangerouslySetInnerHTML={{ __html: svg }}
        onDoubleClick={() => editor.isEditable && onEdit(asset.id)}
      />
    );
  } else if (assetId && entry?.status === 'error') {
    body = (
      <div className="ms-figure">
        <span className="ms-figure-missing">
          <ImageOff size={16} /> &nbsp;Image unavailable ({entry.message})
        </span>
      </div>
    );
  } else if (assetId) {
    body = <div className="ms-figure ms-figure-loading" />;
  } else {
    body = (
      <div className="ms-figure">
        <img src={src} alt={alt ?? ''} style={{ ['--w' as string]: 2000, ['--h' as string]: 1000 }} />
      </div>
    );
  }

  return (
    <NodeViewWrapper className={`ms-image-node${selected ? ' is-selected' : ''}`} data-drag-handle>
      {body}
      {assetId && entry?.status === 'ready' && editor.isEditable && !uploadId && (
        <div className="ms-image-actions" contentEditable={false}>
          <button
            type="button"
            className={`btn btn-sm btn-floating${alt ? '' : ' btn-attention'}`}
            title={alt ? `Alt text: ${alt}` : 'Add alt text (describes the image for screen readers and the PDF)'}
            onClick={() => setAltDraft(alt ?? '')}
          >
            <Captions size={14} /> Alt
          </button>
          <button type="button" className="btn btn-sm btn-floating" onClick={() => onEdit(assetId)}>
            <PencilRuler size={14} /> Edit image
          </button>
        </div>
      )}
      {altDraft !== null && (
        <form
          className="popover alt-pop"
          contentEditable={false}
          onSubmit={(e) => {
            e.preventDefault();
            saveAlt();
          }}
        >
          <label htmlFor={`${prefix}-alt`}>Alt text</label>
          <textarea
            id={`${prefix}-alt`}
            autoFocus
            rows={2}
            value={altDraft}
            placeholder="Describe what the screenshot shows"
            onChange={(e) => setAltDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setAltDraft(null);
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                saveAlt();
              }
            }}
          />
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => setAltDraft(null)}>Cancel</button>
            <button type="submit" className="btn btn-sm btn-primary">Save</button>
          </div>
        </form>
      )}
    </NodeViewWrapper>
  );
}
