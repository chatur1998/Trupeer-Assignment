import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { History, FileDown, Loader2, AlertTriangle, CloudOff, Check, Download, ChevronDown } from 'lucide-react';
import type { DocumentDTO, VersionSummary } from '@studio/shared';
import { DocSession, type SessionState } from '../lib/docSession';
import { MarkdownEditor } from '../editor/Editor';
import { ScreenshotEditor } from '../screenshot/ScreenshotEditor';
import { VersionPanel } from '../history/VersionPanel';
import { VersionPreview } from '../history/VersionPreview';
import { assetStore } from '../lib/assetStore';
import { api } from '../lib/api';
import { useExports } from '../lib/exports';
import { formatBytes, relativeTime } from '../lib/format';
import { toast } from './Toasts';

interface Props {
  doc: DocumentDTO;
  onSaved: (doc: DocumentDTO) => void;
}

export function DocumentView({ doc: initial, onSaved }: Props) {
  const session = useMemo(() => new DocSession(initial.id, initial, onSaved), [initial.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);
  const state = useSyncExternalStore(
    useCallback((fn: () => void) => session.subscribe(fn), [session]),
    () => session.state,
  );

  const [content, setContent] = useState(() => ({ key: `${initial.id}:${initial.revision}`, markdown: initial.markdown }));
  const [recovery, setRecovery] = useState<string | null>(null);
  const [editingAsset, setEditingAsset] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preview, setPreview] = useState<VersionSummary | null>(null);
  const [historyTick, setHistoryTick] = useState(0);

  // Crash/offline recovery from the local draft.
  useEffect(() => {
    const draft = DocSession.recoverDraft(initial);
    if (!draft) return;
    if (draft.safe) {
      setContent({ key: `${initial.id}:draft`, markdown: draft.markdown });
      session.change(draft.markdown);
      toast.info('Recovered changes that had not been saved yet.');
    } else setRecovery(draft.markdown);
  }, [initial, session]);

  useEffect(() => {
    if (state.status === 'saved') setHistoryTick((t) => t + 1);
  }, [state.revision, state.status]);

  const flush = useCallback(() => session.flush(), [session]);
  const exportsApi = useExports(initial.id, flush);

  const restore = async (v: VersionSummary) => {
    try {
      await session.flush().catch(() => {});
      const doc = await api.restoreVersion(initial.id, v.id);
      session.adopt(doc);
      assetStore.invalidateAll();
      setContent({ key: `${doc.id}:${doc.revision}:restore`, markdown: doc.markdown });
      setPreview(null);
      setHistoryTick((t) => t + 1);
      onSaved(doc);
      toast.success('Version restored. The previous state is still in history.');
    } catch (e) {
      toast.error(`Restore failed: ${(e as Error).message}`);
    }
  };

  const editingEntry = editingAsset ? assetStore.get(editingAsset) : undefined;

  return (
    <div className="doc-layout">
      <div className="doc-main">
        <header className="topbar">
          <div className="topbar-title" title={initial.title}>{initial.title}</div>
          <SaveIndicator state={state} />
          <div className="topbar-spacer" />
          <button className={`btn${historyOpen ? ' is-active' : ''}`} onClick={() => { setHistoryOpen((o) => !o); if (historyOpen) setPreview(null); }}>
            <History size={15} /> History
          </button>
          <ExportControl {...exportsApi} />
        </header>

        {state.status === 'conflict' && (
          <div className="banner banner-warn">
            <AlertTriangle size={16} />
            <span>This document was changed in another tab or window.</span>
            <button className="btn btn-sm" onClick={() => {
              const theirs = session.takeTheirs();
              if (theirs) setContent({ key: `${theirs.id}:${theirs.revision}:theirs`, markdown: theirs.markdown });
            }}>Load their version</button>
            <button className="btn btn-sm btn-primary" onClick={() => void session.keepMine()}>Keep mine</button>
          </div>
        )}
        {recovery !== null && (
          <div className="banner banner-info">
            <AlertTriangle size={16} />
            <span>Unsaved changes from an earlier session were found, but the document has changed since.</span>
            <button className="btn btn-sm" onClick={() => setRecovery(null)}>Discard them</button>
            <button className="btn btn-sm btn-primary" onClick={() => {
              setContent({ key: `${initial.id}:recovered`, markdown: recovery });
              session.change(recovery);
              setRecovery(null);
            }}>Restore them</button>
          </div>
        )}

        <div className="doc-scroll">
          {preview ? (
            <VersionPreview documentId={initial.id} version={preview} onRestore={restore} onExit={() => setPreview(null)} />
          ) : (
            <MarkdownEditor
              contentKey={content.key}
              markdown={content.markdown}
              onChange={(md) => session.change(md)}
              onEditImage={setEditingAsset}
            />
          )}
        </div>
      </div>

      {historyOpen && (
        <VersionPanel
          documentId={initial.id}
          refreshKey={historyTick}
          previewingId={preview?.id ?? null}
          onPreview={setPreview}
          onClose={() => { setHistoryOpen(false); setPreview(null); }}
        />
      )}

      {editingAsset && editingEntry?.status === 'ready' && (
        <ScreenshotEditor
          key={editingAsset}
          asset={editingEntry.asset}
          documentId={initial.id}
          onClose={() => { setEditingAsset(null); setHistoryTick((t) => t + 1); }}
        />
      )}
    </div>
  );
}

function SaveIndicator({ state }: { state: SessionState }) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const map = {
    saved: { cls: 'ok', icon: <Check size={13} />, text: state.lastSavedAt ? `Saved ${relativeTime(state.lastSavedAt)}` : 'Saved' },
    unsaved: { cls: 'muted', icon: <span className="dot" />, text: 'Editing…' },
    saving: { cls: 'muted', icon: <Loader2 size={13} className="spin" />, text: 'Saving…' },
    offline: { cls: 'warn', icon: <CloudOff size={13} />, text: 'Offline — saved on this device, retrying' },
    conflict: { cls: 'warn', icon: <AlertTriangle size={13} />, text: 'Conflict' },
    error: { cls: 'err', icon: <AlertTriangle size={13} />, text: state.error ?? 'Save failed' },
  }[state.status];
  return (
    <span className={`save-indicator save-${map.cls}`} role="status" aria-live="polite">
      {map.icon} {map.text}
    </span>
  );
}

function ExportControl({ jobs, start, starting, busy }: ReturnType<typeof useExports>) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !(e.target as Element).closest('.export-control') && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <div className="export-control">
      <div className="split-btn">
        <button className="btn btn-primary" onClick={() => void start()} disabled={starting}>
          {starting || busy ? <Loader2 size={15} className="spin" /> : <FileDown size={15} />}
          {busy ? 'Exporting…' : 'Export PDF'}
        </button>
        <button className="btn btn-primary split-caret" aria-label="Recent exports" onClick={() => setOpen((o) => !o)}>
          <ChevronDown size={15} />
        </button>
      </div>
      {open && (
        <div className="popover export-pop">
          <div className="pop-title">Recent exports</div>
          {jobs.length === 0 && <div className="pop-empty">No exports yet.</div>}
          {jobs.slice(0, 8).map((j) => (
            <div key={j.id} className="export-row">
              <span className={`status-dot s-${j.status}`} />
              <span className="export-meta">
                <span>{relativeTime(j.createdAt)}</span>
                <span className="muted">
                  {j.status === 'done' && `${j.pages} pages · ${formatBytes(j.bytes ?? 0)}`}
                  {j.status === 'queued' && `Queued${j.queuePosition ? ` · ${j.queuePosition} ahead` : ''}`}
                  {j.status === 'running' && 'Rendering…'}
                  {j.status === 'failed' && (j.error ?? 'Failed')}
                </span>
              </span>
              {j.downloadUrl && (
                <a className="btn btn-sm" href={j.downloadUrl}><Download size={13} /> PDF</a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
