import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExportJobDTO } from '@studio/shared';
import { api } from './api';
import { toast } from '../components/Toasts';

const active = (j: ExportJobDTO) => j.status === 'queued' || j.status === 'running';

/**
 * Tracks PDF exports for a document. Starting an export never blocks the editor:
 * the job is created server-side, then polled (with backoff) until it finishes,
 * and a toast offers the download. Jobs started before a reload are picked up again.
 */
export function useExports(documentId: string, beforeExport: () => Promise<void>) {
  const [jobs, setJobs] = useState<ExportJobDTO[]>([]);
  const [starting, setStarting] = useState(false);
  const notified = useRef(new Set<string>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    api.listExports(documentId).then((list) => {
      if (!mounted.current) return;
      list.filter((j) => !active(j)).forEach((j) => notified.current.add(j.id));
      setJobs(list);
    }).catch(() => {});
    return () => {
      mounted.current = false;
    };
  }, [documentId]);

  // Poll only while something is in flight.
  const hasActive = jobs.some(active);
  useEffect(() => {
    if (!hasActive) return;
    let delay = 700;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const ids = jobs.filter(active).map((j) => j.id);
      const updated = await Promise.all(ids.map((id) => api.getExport(id).catch(() => null)));
      if (!mounted.current) return;
      setJobs((prev) => prev.map((j) => updated.find((u) => u?.id === j.id) ?? j));
      for (const u of updated) {
        if (!u || active(u) || notified.current.has(u.id)) continue;
        notified.current.add(u.id);
        if (u.status === 'done') {
          toast.success(`PDF ready · ${u.pages} page${u.pages === 1 ? '' : 's'}`, {
            sticky: true,
            action: { label: 'Download', href: u.downloadUrl!, onClick: () => {} },
          });
        } else toast.error(u.error ?? 'Export failed.');
      }
      delay = Math.min(delay * 1.4, 3000);
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActive, jobs.map((j) => j.id + j.status).join()]);

  const start = useCallback(async () => {
    setStarting(true);
    try {
      await beforeExport(); // the PDF must include the last keystroke
      const job = await api.startExport(documentId);
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)].slice(0, 20));
      if (job.status === 'done' && !notified.current.has(job.id)) {
        notified.current.add(job.id);
        toast.success(`PDF ready · ${job.pages} pages (unchanged since last export)`, {
          sticky: true,
          action: { label: 'Download', href: job.downloadUrl!, onClick: () => {} },
        });
      } else {
        toast.info('Exporting PDF in the background — keep working.');
      }
    } catch (e) {
      toast.error(`Couldn't start export: ${(e as Error).message}`);
    } finally {
      setStarting(false);
    }
  }, [documentId, beforeExport]);

  return { jobs, start, starting, busy: hasActive };
}
