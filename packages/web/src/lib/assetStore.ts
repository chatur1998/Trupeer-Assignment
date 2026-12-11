import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import type { AssetDTO, ImageEdits } from '@studio/shared';
import { api } from './api';

type Entry = { status: 'loading' } | { status: 'ready'; asset: AssetDTO } | { status: 'error'; message: string };

/**
 * Client cache of image assets (metadata + current edits).
 *
 * Image node views subscribe per id, so saving edits in the screenshot editor
 * re-renders exactly the figures showing that image – no document re-parse.
 */
class AssetStore {
  private entries = new Map<string, Entry>();
  private listeners = new Map<string, Set<() => void>>();
  private inflight = new Map<string, Promise<void>>();

  get(id: string): Entry | undefined {
    return this.entries.get(id);
  }

  ensure(id: string): void {
    if (this.entries.has(id) || this.inflight.has(id)) return;
    this.entries.set(id, { status: 'loading' });
    const p = api
      .getAsset(id)
      .then((asset) => this.put(asset))
      .catch((e: Error) => {
        this.entries.set(id, { status: 'error', message: e.message });
        this.emit(id);
      })
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
  }

  put(asset: AssetDTO) {
    this.entries.set(asset.id, { status: 'ready', asset });
    this.emit(asset.id);
  }

  /** Force re-fetch (after a version restore changed edits server-side). */
  invalidateAll() {
    const ids = [...this.entries.keys()];
    this.entries.clear();
    for (const id of ids) {
      this.ensure(id);
      this.emit(id);
    }
  }

  subscribe(id: string, fn: () => void) {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  private emit(id: string) {
    this.listeners.get(id)?.forEach((fn) => fn());
  }
}

export const assetStore = new AssetStore();

export function useAsset(id: string | null): Entry | undefined {
  useEffect(() => {
    if (id) assetStore.ensure(id);
  }, [id]);
  return useSyncExternalStore(
    (fn) => (id ? assetStore.subscribe(id, fn) : () => {}),
    () => (id ? assetStore.get(id) : undefined),
  );
}

/**
 * When previewing an old version, figures must show that version's edits rather
 * than the live ones. The preview wraps its read-only editor in this context.
 */
export const EditsOverrideContext = createContext<Record<string, ImageEdits> | null>(null);
export const useEditsOverride = () => useContext(EditsOverrideContext);
