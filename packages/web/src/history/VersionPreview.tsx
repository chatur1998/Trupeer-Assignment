import { useEffect, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { Loader2, RotateCcw, ArrowLeft } from 'lucide-react';
import type { AssetDTO, VersionDTO, VersionSummary } from '@studio/shared';
import { api } from '../lib/api';
import { assetStore, EditsOverrideContext } from '../lib/assetStore';
import { buildExtensions } from '../editor/extensions';
import { formatDay, formatTime } from '../lib/format';

interface Props {
  documentId: string;
  version: VersionSummary;
  onRestore: (v: VersionSummary) => Promise<void>;
  onExit: () => void;
}

/** Read-only rendering of an old version, including that version's image edits. */
export function VersionPreview({ documentId, version, onRestore, onExit }: Props) {
  const [data, setData] = useState<(VersionDTO & { assets: AssetDTO[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    setData(null);
    setError(null);
    let live = true;
    api
      .getVersion(documentId, version.id)
      .then((v) => {
        if (!live) return;
        v.assets.forEach((a) => assetStore.get(a.id) ?? assetStore.put(a));
        setData(v);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [documentId, version.id]);

  return (
    <div className="editor-shell preview-shell">
      <div className="preview-banner">
        <button className="btn btn-sm" onClick={onExit}><ArrowLeft size={14} /> Back to editing</button>
        <span>
          Viewing version from <strong>{formatDay(version.createdAt)}, {formatTime(version.createdAt)}</strong> · {version.summary}
        </span>
        <button
          className="btn btn-sm btn-primary"
          disabled={!data || restoring}
          onClick={async () => {
            setRestoring(true);
            try {
              await onRestore(version);
            } finally {
              setRestoring(false);
            }
          }}
        >
          {restoring ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />} Restore this version
        </button>
      </div>
      <div className="page">
        {error && <p className="history-error">{error}</p>}
        {!data && !error && <div className="ms-doc"><div className="skeleton" style={{ height: 32, width: '60%' }} /><div className="skeleton" /><div className="skeleton" /></div>}
        {data && (
          <EditsOverrideContext.Provider value={data.assetEdits}>
            <ReadOnlyDoc key={data.id} markdown={data.markdown} />
          </EditsOverrideContext.Provider>
        )}
      </div>
    </div>
  );
}

function ReadOnlyDoc({ markdown }: { markdown: string }) {
  const editor = useEditor({
    editable: false,
    extensions: buildExtensions(),
    content: markdown,
    contentType: 'markdown',
    editorProps: { attributes: { class: 'ms-doc ms-editor is-readonly' } },
  });
  return editor ? <EditorContent editor={editor} /> : null;
}
