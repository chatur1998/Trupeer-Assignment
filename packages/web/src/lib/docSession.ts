import type { DocumentDTO } from '@studio/shared';
import { ApiError, api } from './api';

export type SaveStatus = 'saved' | 'unsaved' | 'saving' | 'offline' | 'conflict' | 'error';

export interface SessionState {
  status: SaveStatus;
  revision: number;
  lastSavedAt: string | null;
  error: string | null;
  /** Server copy when a conflict was detected. */
  conflict: DocumentDTO | null;
}

interface Draft {
  markdown: string;
  baseRevision: number;
  at: number;
}

const DEBOUNCE_MS = 600;
const MAX_WAIT_MS = 4000;
const draftKey = (id: string) => `ms:draft:${id}`;

/**
 * Owns persistence for one open document.
 *
 * Guarantees: (1) every change is written to localStorage synchronously, so even a
 * crash or a dead server loses nothing; (2) saves are debounced, serialized (never
 * two PUTs in flight) and retried with backoff when offline; (3) optimistic
 * concurrency via revision numbers turns "two tabs" into an explicit choice
 * instead of silent data loss; (4) on tab close, pending work is flushed with a
 * keepalive request.
 */
export class DocSession {
  private pending: string | null = null;
  private lastSaved: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstDirtyAt = 0;
  private inflight: Promise<void> | null = null;
  private retryDelay = 1000;
  private listeners = new Set<(s: SessionState) => void>();
  private disposed = false;
  state: SessionState;

  constructor(
    readonly docId: string,
    initial: DocumentDTO,
    private onSaved?: (doc: DocumentDTO) => void,
  ) {
    this.lastSaved = initial.markdown;
    this.state = { status: 'saved', revision: initial.revision, lastSavedAt: initial.updatedAt, error: null, conflict: null };
  }

  /** Attach window listeners. Paired with dispose(); safe to call again (React StrictMode). */
  start() {
    this.disposed = false;
    window.addEventListener('beforeunload', this.onUnload);
    window.addEventListener('online', this.onOnline);
  }

  /** Recover unsaved local work from a previous session (crash, offline close). */
  static recoverDraft(doc: DocumentDTO): { markdown: string; safe: boolean } | null {
    try {
      const raw = localStorage.getItem(draftKey(doc.id));
      if (!raw) return null;
      const d = JSON.parse(raw) as Draft;
      if (d.markdown === doc.markdown) {
        localStorage.removeItem(draftKey(doc.id));
        return null;
      }
      // safe = the draft was based on exactly what the server has now.
      return { markdown: d.markdown, safe: d.baseRevision === doc.revision };
    } catch {
      return null;
    }
  }

  subscribe(fn: (s: SessionState) => void) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  /** Call on every user edit. Cheap: writes a local draft and schedules a save. */
  change(markdown: string) {
    if (this.disposed) return;
    this.pending = markdown;
    this.writeDraft(markdown);
    if (this.state.status === 'conflict') return; // wait for the user's decision
    if (markdown === this.lastSaved) {
      this.pending = null;
      if (!this.inflight) this.set({ status: 'saved' });
      return;
    }
    if (!this.firstDirtyAt) this.firstDirtyAt = Date.now();
    if (this.state.status !== 'offline' && this.state.status !== 'saving') this.set({ status: 'unsaved' });
    this.schedule(Date.now() - this.firstDirtyAt > MAX_WAIT_MS ? 0 : DEBOUNCE_MS);
  }

  /** Persist now and resolve when the server has everything (used before export). */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.inflight || (this.pending !== null && this.pending !== this.lastSaved)) {
      if (this.state.status === 'conflict') throw new Error('Resolve the editing conflict first.');
      if (this.inflight) await this.inflight.catch(() => {});
      else await this.saveNow();
      if (this.state.status === 'offline' || this.state.status === 'error') throw new Error(this.state.error ?? 'Could not save.');
    }
  }

  /** Conflict resolution: overwrite the server copy with ours. */
  async keepMine() {
    this.set({ status: 'unsaved', conflict: null });
    await this.saveNow(true);
  }

  /** Conflict resolution: adopt the server copy. Returns the markdown to load. */
  takeTheirs(): DocumentDTO | null {
    const doc = this.state.conflict;
    if (!doc) return null;
    this.adopt(doc);
    return doc;
  }

  /** Replace local state with a server document (after restore / reload). */
  adopt(doc: DocumentDTO) {
    this.pending = null;
    this.lastSaved = doc.markdown;
    this.clearDraft();
    this.set({ status: 'saved', revision: doc.revision, lastSavedAt: doc.updatedAt, conflict: null, error: null });
  }

  dispose() {
    // Flush whatever is pending before the editor goes away (document switch).
    if (this.pending !== null && this.pending !== this.lastSaved) this.beacon();
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    window.removeEventListener('beforeunload', this.onUnload);
    window.removeEventListener('online', this.onOnline);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.saveNow();
    }, ms);
  }

  private async saveNow(force = false): Promise<void> {
    if (this.inflight) return this.inflight; // serialized: the follow-up save happens after
    const markdown = this.pending;
    if (markdown === null || (markdown === this.lastSaved && !force)) return;
    this.set({ status: 'saving', error: null });
    this.inflight = (async () => {
      try {
        const doc = await api.saveDocument(this.docId, markdown, this.state.revision, force);
        this.lastSaved = markdown;
        if (this.pending === markdown) {
          this.pending = null;
          this.clearDraft();
        }
        this.firstDirtyAt = 0;
        this.retryDelay = 1000;
        this.set({ status: this.pending ? 'unsaved' : 'saved', revision: doc.revision, lastSavedAt: doc.updatedAt });
        this.onSaved?.(doc);
      } catch (e) {
        const err = e as ApiError;
        if (err.isConflict) {
          this.set({ status: 'conflict', conflict: (err.body?.current as DocumentDTO) ?? null, error: err.message });
        } else if (err.isTransient) {
          this.set({ status: 'offline', error: err.message });
          this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
          this.schedule(this.retryDelay);
        } else {
          this.set({ status: 'error', error: err.message });
        }
      }
    })();
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
    if (!this.disposed && this.pending !== null && this.pending !== this.lastSaved && this.state.status === 'unsaved') {
      this.schedule(DEBOUNCE_MS);
    }
  }

  private beacon() {
    const markdown = this.pending;
    if (markdown === null) return;
    // keepalive lets the request outlive the page. The local draft is the safety net.
    void fetch(`/api/documents/${this.docId}`, {
      method: 'PUT',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown, baseRevision: this.state.revision }),
    }).catch(() => {});
  }

  private onUnload = (e: BeforeUnloadEvent) => {
    if (this.pending !== null && this.pending !== this.lastSaved) {
      this.beacon();
      e.preventDefault();
    }
  };

  private onOnline = () => {
    if (this.state.status === 'offline') void this.saveNow();
  };

  private writeDraft(markdown: string) {
    try {
      const d: Draft = { markdown, baseRevision: this.state.revision, at: Date.now() };
      localStorage.setItem(draftKey(this.docId), JSON.stringify(d));
    } catch {
      /* storage full / private mode: server save still happens */
    }
  }

  private clearDraft() {
    try {
      localStorage.removeItem(draftKey(this.docId));
    } catch {
      /* ignore */
    }
  }

  private set(patch: Partial<SessionState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn(this.state));
  }
}
