import { useCallback, useEffect, useRef, useState } from 'react';
import { storageService } from '~/app/services/storageService';
import type { StorageLocation } from '~/app/types/storage';

/** `cancelling`: waiting to hear what became of it. `unknown`: cancelled, but maybe stored. */
export type UploadStatus =
  | 'pending'
  | 'uploading'
  | 'cancelling'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'unknown';

export interface UploadItem {
  readonly id: number;
  readonly file: File;
  readonly relativePath: string;
  /** Kept with the file: the user can go to another folder during the upload. */
  readonly target: UploadTarget;
  readonly status: UploadStatus;
  /** Why the file failed, or more about its status. */
  readonly message?: string;
}

interface UploadTarget {
  namespace: string;
  location: StorageLocation;
  path: string;
}

export interface NewUpload {
  file: File;
  relativePath: string;
  target: UploadTarget;
}

interface UploadQueue {
  items: UploadItem[];
  /** The server refuses uploads at the moment. */
  isWaiting: boolean;
  add: (uploads: NewUpload[]) => void;
  cancelAll: () => void;
  /** Takes a file off the list. If it is being uploaded, this is cancelled and the file stays listed. */
  remove: (id: number) => void;
}

export const isActive = ({ status }: UploadItem): boolean =>
  status === 'pending' || status === 'uploading' || status === 'cancelling';

/** Longer than the storage backend waits for the storage. */
const CANCEL_TIMEOUT_MS = 15_000;

const PUBLISH_INTERVAL_MS = 200;

const targetKey = ({ namespace, location, path }: UploadTarget): string =>
  JSON.stringify([namespace, location.id, path]);

const isAbortError = (err: unknown): boolean => err instanceof DOMException && err.name === 'AbortError';

const createUploadId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Whether the file is stored, or `null` if no answer comes, for example from an older storage backend. */
async function cancelAtBackend(namespace: string, uploadId: string): Promise<boolean | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    return await storageService.cancelUpload(namespace, uploadId, controller.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Uploads files one after the other. Files added meanwhile are put at the end of the queue.
 *
 * @param onIdle - Called when no upload is left
 */
export function useUploadQueue(onIdle: () => void): UploadQueue {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [isWaiting, setIsWaiting] = useState(false);

  // The queue does not depend on renders. Finding or changing a file takes the same time however
  // many there are.
  const itemsRef = useRef(new Map<number, UploadItem>());
  const pendingRef = useRef<number[]>([]);
  const nextIdRef = useRef(1);
  const currentRef = useRef<{ id: number; controller: AbortController } | null>(null);
  const isRunningRef = useRef(false);
  const onIdleRef = useRef(onIdle);
  onIdleRef.current = onIdle;

  const publishTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const publishedAtRef = useRef(0);
  const publish = useCallback(() => {
    clearTimeout(publishTimerRef.current);
    publishTimerRef.current = undefined;
    publishedAtRef.current = Date.now();
    setItems([...itemsRef.current.values()]);
  }, []);

  /** Drawing the list can take longer than uploading a small file. */
  const publishSoon = useCallback(() => {
    if (publishTimerRef.current) return;
    const waitMs = publishedAtRef.current + PUBLISH_INTERVAL_MS - Date.now();
    if (waitMs <= 0) publish();
    else publishTimerRef.current = setTimeout(publish, waitMs);
  }, [publish]);

  const update = useCallback(
    (id: number, status: UploadStatus, message?: string) => {
      const item = itemsRef.current.get(id);
      if (!item) return;
      itemsRef.current.set(id, { ...item, status, message });
      publishSoon();
    },
    [publishSoon],
  );

  const upload = useCallback(
    async ({ id, file, target: { namespace, location, path } }: UploadItem) => {
      const controller = new AbortController();
      const { signal } = controller;
      const uploadId = createUploadId();
      let isRefused = false;
      currentRef.current = { id, controller };
      update(id, 'uploading');
      try {
        await storageService.uploadFile(
          namespace,
          location,
          path,
          file,
          signal,
          (waiting) => {
            setIsWaiting(waiting);
            // Cancelling ends the wait too
            if (!signal.aborted) isRefused = waiting;
          },
          uploadId,
        );
        update(id, 'done', signal.aborted ? 'Stored before the upload was cancelled' : undefined);
      } catch (err) {
        if (!isAbortError(err)) {
          update(id, 'error', err instanceof Error ? err.message : 'Upload failed');
          return;
        }
        // All of the data may have been sent already: only the storage backend knows
        const isStored = isRefused ? false : await cancelAtBackend(namespace, uploadId);
        if (isStored) update(id, 'done', 'Stored before the upload was cancelled');
        else if (isStored === false) update(id, 'cancelled', 'Cancelled, not stored');
        else update(id, 'unknown', 'Cancelled, but it may have been stored: check the file list');
      } finally {
        currentRef.current = null;
      }
    },
    [update],
  );

  const run = useCallback(async () => {
    if (isRunningRef.current) return;
    isRunningRef.current = true;
    for (let id = pendingRef.current.shift(); id !== undefined; id = pendingRef.current.shift()) {
      const item = itemsRef.current.get(id);
      if (item) await upload(item);
    }
    isRunningRef.current = false;
    publish();
    onIdleRef.current();
  }, [upload, publish]);

  const add = useCallback(
    (uploads: NewUpload[]) => {
      const active = new Set<string>();
      for (const item of itemsRef.current.values()) {
        if (isActive(item)) active.add(targetKey(item.target));
      }

      const retried = new Set<string>();
      const added: UploadItem[] = uploads.map((newUpload) => {
        const id = nextIdRef.current++;
        const key = targetKey(newUpload.target);
        if (active.has(key)) {
          return {
            ...newUpload,
            id,
            status: 'error',
            message: 'Not uploaded: another file in this list has the same name and folder',
          };
        }
        active.add(key);
        retried.add(key);
        pendingRef.current.push(id);
        return { ...newUpload, id, status: 'pending' };
      });

      // A new attempt takes the place of one that did not work
      for (const item of itemsRef.current.values()) {
        if (!isActive(item) && item.status !== 'done' && retried.has(targetKey(item.target))) {
          itemsRef.current.delete(item.id);
        }
      }
      added.forEach((item) => itemsRef.current.set(item.id, item));
      publish();
      void run();
    },
    [publish, run],
  );

  const cancelCurrent = useCallback(() => {
    const current = currentRef.current;
    if (!current || current.controller.signal.aborted) return;
    update(current.id, 'cancelling', 'Cancelling…');
    publish();
    current.controller.abort();
  }, [update, publish]);

  const cancelAll = useCallback(() => {
    for (const id of pendingRef.current.splice(0)) {
      const item = itemsRef.current.get(id);
      if (item) itemsRef.current.set(id, { ...item, status: 'cancelled', message: 'Cancelled, not stored' });
    }
    publish();
    cancelCurrent();
  }, [publish, cancelCurrent]);

  const remove = useCallback(
    (id: number) => {
      if (currentRef.current?.id === id) {
        cancelCurrent();
        return;
      }
      itemsRef.current.delete(id);
      publish();
    },
    [publish, cancelCurrent],
  );

  useEffect(
    () => () => {
      cancelAll();
      clearTimeout(publishTimerRef.current);
    },
    [cancelAll],
  );

  return { items, isWaiting, add, cancelAll, remove };
}
