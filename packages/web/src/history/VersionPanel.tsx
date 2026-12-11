import { useEffect, useState } from 'react';
import { History, X, FileText, Image as ImageIcon, RotateCcw, Upload } from 'lucide-react';
import type { VersionSummary } from '@studio/shared';
import { api } from '../lib/api';
import { formatTime, formatDay } from '../lib/format';

interface Props {
  documentId: string;
  refreshKey: number;
  previewingId: string | null;
  onPreview: (v: VersionSummary | null) => void;
  onClose: () => void;
}

const reasonIcon = { autosave: FileText, 'image-edit': ImageIcon, restore: RotateCcw, import: Upload, manual: FileText };

export function VersionPanel({ documentId, refreshKey, previewingId, onPreview, onClose }: Props) {
  const [versions, setVersions] = useState<VersionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.listVersions(documentId).then((v) => live && setVersions(v)).catch((e: Error) => live && setError(e.message));
    }, versions ? 400 : 0); // light debounce while typing
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId, refreshKey]);

  let lastDay = '';
  return (
    <aside className="history-panel" aria-label="Version history">
      <header>
        <History size={16} />
        <h3>Version history</h3>
        <button className="tb-btn" aria-label="Close history" onClick={onClose}><X size={16} /></button>
      </header>
      <p className="history-hint">Saved automatically as you work — text and image edits together. Select a version to preview it.</p>
      {error && <p className="history-error">{error}</p>}
      {!versions && !error && <div className="skeleton-list">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton" />)}</div>}
      <ol className="history-list">
        {versions?.map((v, i) => {
          const day = formatDay(v.createdAt);
          const showDay = day !== lastDay;
          lastDay = day;
          const Icon = reasonIcon[v.reason] ?? FileText;
          const isCurrent = i === 0;
          return (
            <li key={v.id}>
              {showDay && <div className="history-day">{day}</div>}
              <button
                className={`history-item${previewingId === v.id ? ' is-active' : ''}`}
                onClick={() => onPreview(isCurrent ? null : v)}
              >
                <Icon size={14} className="history-icon" />
                <span className="history-main">
                  <span className="history-time">
                    {formatTime(v.createdAt)}
                    {isCurrent && <span className="pill pill-accent">Current</span>}
                  </span>
                  <span className="history-summary">{v.summary}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
