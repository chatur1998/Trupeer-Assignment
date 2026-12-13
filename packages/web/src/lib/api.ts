import type {
  AssetDTO,
  DocumentDTO,
  DocumentSummary,
  ExportJobDTO,
  ImageEdits,
  VersionDTO,
  VersionSummary,
} from '@studio/shared';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public body?: Record<string, unknown>,
  ) {
    super(message);
  }
  get isConflict() {
    return this.status === 409;
  }
  /** Network failure / server down – worth retrying. */
  get isTransient() {
    return this.status === 0 || this.status >= 500 || this.status === 429;
  }
}

async function request<T>(method: string, url: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body instanceof FormData || body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
      ...init,
    });
  } catch {
    throw new ApiError(0, 'You appear to be offline.');
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, data.code, data);
  return data as T;
}

export const api = {
  listDocuments: () => request<DocumentSummary[]>('GET', '/api/documents'),
  getDocument: (id: string) => request<DocumentDTO>('GET', `/api/documents/${id}`),
  createDocument: (markdown = '') => request<DocumentDTO>('POST', '/api/documents', { markdown }),
  saveDocument: (id: string, markdown: string, baseRevision: number, force = false) =>
    request<DocumentDTO>('PUT', `/api/documents/${id}`, { markdown, baseRevision, force }),
  deleteDocument: (id: string) => request<void>('DELETE', `/api/documents/${id}`),
  duplicateDocument: (id: string) => request<DocumentDTO>('POST', `/api/documents/${id}/duplicate`),

  uploadImage: (file: Blob, name = 'image') => {
    const fd = new FormData();
    fd.append('file', file, name);
    return request<AssetDTO>('POST', '/api/assets', fd);
  },
  cloneAsset: (id: string) => request<AssetDTO>('POST', `/api/assets/${id}/clone`),
  getAsset: (id: string) => request<AssetDTO>('GET', `/api/assets/${id}`),
  saveEdits: (id: string, edits: ImageEdits, baseRevision: number, documentId: string, force = false) =>
    request<AssetDTO>('PUT', `/api/assets/${id}/edits`, { edits, baseRevision, documentId, force }),

  listVersions: (docId: string) => request<VersionSummary[]>('GET', `/api/documents/${docId}/versions`),
  getVersion: (docId: string, vid: string) =>
    request<VersionDTO & { assets: AssetDTO[] }>('GET', `/api/documents/${docId}/versions/${vid}`),
  restoreVersion: (docId: string, vid: string) =>
    request<DocumentDTO>('POST', `/api/documents/${docId}/versions/${vid}/restore`),

  startExport: (docId: string) => request<ExportJobDTO>('POST', `/api/documents/${docId}/exports`),
  getExport: (id: string) => request<ExportJobDTO>('GET', `/api/exports/${id}`),
  listExports: (docId: string) => request<ExportJobDTO[]>('GET', `/api/documents/${docId}/exports`),
};
