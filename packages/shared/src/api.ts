/** Wire types shared by server and web client. */
import type { ImageEdits } from './edits.js';

export interface DocumentSummary {
  id: string;
  title: string;
  updatedAt: string;
  revision: number;
}

export interface DocumentDTO extends DocumentSummary {
  markdown: string;
  createdAt: string;
}

export interface AssetDTO {
  id: string;
  width: number;
  height: number;
  mime: string;
  url: string;
  edits: ImageEdits;
  editsRevision: number;
}

export interface VersionSummary {
  id: string;
  documentId: string;
  createdAt: string;
  reason: VersionReason;
  title: string;
  /** Short description of what changed, e.g. "+120 / −8 chars · 1 image edited". */
  summary: string;
}

export type VersionReason = 'autosave' | 'image-edit' | 'restore' | 'import' | 'manual';

export interface VersionDTO extends VersionSummary {
  markdown: string;
  assetEdits: Record<string, ImageEdits>;
}

export type ExportStatus = 'queued' | 'running' | 'done' | 'failed';

export interface ExportJobDTO {
  id: string;
  documentId: string;
  status: ExportStatus;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  pages: number | null;
  bytes: number | null;
  downloadUrl: string | null;
  /** Position in queue when queued (0 = next). */
  queuePosition: number | null;
  title: string;
}

export interface SaveDocumentRequest {
  markdown: string;
  /** Revision the client based its edit on (optimistic concurrency). */
  baseRevision: number;
}

export interface ApiError {
  error: string;
  code?: string;
  current?: DocumentDTO;
}
