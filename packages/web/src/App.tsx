import { useCallback, useEffect, useState } from 'react';
import { Plus, FileText, MoreHorizontal, Copy, Trash2, Loader2 } from 'lucide-react';
import type { DocumentDTO, DocumentSummary } from '@studio/shared';
import { api } from './lib/api';
import { relativeTime } from './lib/format';
import { DocumentView } from './components/DocumentView';
import { Toaster, toast } from './components/Toasts';
import { pendingImageWork, waitForImageWork } from './editor/uploads';

/** Don't leave a document while an image upload/copy into it is still running. */
async function afterImageWork() {
  if (!pendingImageWork()) return;
  toast.info('Finishing image upload…');
  await waitForImageWork();
  await new Promise((r) => setTimeout(r, 50)); // let the editor apply the final swap
}

const docIdFromHash = () => /^#\/doc\/([\w-]+)/.exec(location.hash)?.[1] ?? null;

export function App() {
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(docIdFromHash);
  const [doc, setDoc] = useState<DocumentDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);

  const refreshList = useCallback(() => api.listDocuments().then(setDocs).catch((e) => setLoadError(e.message)), []);
  useEffect(() => void refreshList(), [refreshList]);

  useEffect(() => {
    const onHash = () => setActiveId(docIdFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Default to the most recent document.
  useEffect(() => {
    if (!activeId && docs?.length) location.hash = `#/doc/${docs[0].id}`;
  }, [activeId, docs]);

  useEffect(() => {
    if (!activeId) return;
    let live = true;
    setDoc(null);
    api
      .getDocument(activeId)
      .then((d) => live && setDoc(d))
      .catch((e) => {
        if (!live) return;
        toast.error(`Couldn't open document: ${e.message}`);
        location.hash = '';
      });
    return () => {
      live = false;
    };
  }, [activeId]);

  const onSaved = useCallback((d: DocumentDTO) => {
    setDocs((list) =>
      list
        ? [{ id: d.id, title: d.title, revision: d.revision, updatedAt: d.updatedAt }, ...list.filter((x) => x.id !== d.id)]
        : list,
    );
    setDoc((cur) => (cur && cur.id === d.id ? { ...cur, title: d.title } : cur));
  }, []);

  const openDoc = async (e: React.MouseEvent, id: string) => {
    if (!pendingImageWork()) return; // normal navigation via href
    e.preventDefault();
    await afterImageWork();
    location.hash = `#/doc/${id}`;
  };

  const createDoc = async () => {
    await afterImageWork();
    const d = await api.createDocument('# Untitled\n\n');
    await refreshList();
    location.hash = `#/doc/${d.id}`;
  };

  const duplicate = async (id: string) => {
    setMenuFor(null);
    await afterImageWork();
    const d = await api.duplicateDocument(id);
    await refreshList();
    location.hash = `#/doc/${d.id}`;
    toast.success('Document duplicated.');
  };

  const remove = async (id: string) => {
    setMenuFor(null);
    if (!confirm('Delete this document?')) return;
    await api.deleteDocument(id);
    const rest = (docs ?? []).filter((d) => d.id !== id);
    setDocs(rest);
    if (id === activeId) location.hash = rest[0] ? `#/doc/${rest[0].id}` : '';
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <svg viewBox="0 0 32 32" width="22" height="22"><rect width="32" height="32" rx="8" fill="currentColor" /><path d="M9 22V10l7 7 7-7v12" stroke="#fff" strokeWidth="3" fill="none" strokeLinejoin="round" strokeLinecap="round" /></svg>
          </span>
          <span className="brand-name">Markdown Studio</span>
        </div>
        <button className="btn btn-primary btn-block" onClick={() => void createDoc()}>
          <Plus size={16} /> New document
        </button>
        <div className="side-label">Documents</div>
        <nav className="doc-list">
          {!docs && !loadError && [0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 38 }} />)}
          {loadError && <p className="history-error">Server unreachable: {loadError}</p>}
          {docs?.map((d) => (
            <div key={d.id} className={`doc-item${d.id === activeId ? ' is-active' : ''}`}>
              <a href={`#/doc/${d.id}`} className="doc-link" onClick={(e) => void openDoc(e, d.id)}>
                <FileText size={15} />
                <span className="doc-text">
                  <span className="doc-title">{d.title}</span>
                  <span className="doc-time">{relativeTime(d.updatedAt)}</span>
                </span>
              </a>
              <button className="doc-more" aria-label="Document actions" onClick={() => setMenuFor(menuFor === d.id ? null : d.id)}>
                <MoreHorizontal size={15} />
              </button>
              {menuFor === d.id && (
                <div className="popover doc-menu" onMouseLeave={() => setMenuFor(null)}>
                  <button onClick={() => void duplicate(d.id)}><Copy size={14} /> Duplicate</button>
                  <button className="danger" onClick={() => void remove(d.id)}><Trash2 size={14} /> Delete</button>
                </div>
              )}
            </div>
          ))}
        </nav>
      </aside>

      <main className="workspace">
        {doc ? (
          <DocumentView key={doc.id} doc={doc} onSaved={onSaved} />
        ) : docs && docs.length === 0 ? (
          <div className="empty">
            <h2>No documents yet</h2>
            <p>Create one to start writing.</p>
            <button className="btn btn-primary" onClick={() => void createDoc()}><Plus size={16} /> New document</button>
          </div>
        ) : (
          <div className="empty"><Loader2 className="spin" /></div>
        )}
      </main>
      <Toaster />
    </div>
  );
}
