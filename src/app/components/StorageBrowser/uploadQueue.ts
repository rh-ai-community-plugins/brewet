import { useEffect, useSyncExternalStore } from 'react';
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
  /** Kept with the file: Back in the browser can open another folder during the upload. */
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

interface Snapshot {
  items: UploadItem[];
  /** The server refuses uploads at the moment. */
  isWaiting: boolean;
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
 * Whether it is worth asking the storage backend if a file was stored after all: not when it was
 * refused. A 409 can be the answer to a request that the browser sent twice.
 */
const isOutcomeUnclear = (err: unknown): boolean => {
  const { status } = err as { status?: number };
  // fetch throws a TypeError when the connection fails
  return status === undefined ? err instanceof TypeError : status >= 500 || status === 409;
};

/** Throws if the storage backend cannot be reached. Other answers, such as 429, are left to the upload. */
async function checkIsReachable(namespace: string, signal: AbortSignal): Promise<void> {
  try {
    await storageService.getMaxFilesPerPage(namespace, signal);
  } catch (err) {
    if (isAbortError(err) || isOutcomeUnclear(err)) throw err;
  }
}

/** The browser then asks before it closes or reloads the page. */
const warnBeforeUnload = (event: BeforeUnloadEvent): void => {
  event.preventDefault();
  event.returnValue = '';
};

const NOT_STORED = 'Cancelled, not stored';
const STORED_BEFORE_CANCEL = 'Stored before the upload was cancelled';

/**
 * Uploads files one after the other. Files added meanwhile are put at the end of the queue.
 *
 * The queue lives outside of the components, so that it survives when Back in the browser opens
 * another folder or page. It does not depend on renders either: finding or changing a file takes
 * the same time however many there are.
 */
export class UploadQueue {
  private items = new Map<number, UploadItem>();
  private pending: number[] = [];
  private nextId = 1;
  private current: { id: number; controller: AbortController } | null = null;
  private isRunning = false;
  private isWaiting = false;
  /** Where the storage backend is known to answer. It is asked elsewhere: else it is not certain that a file was not sent. */
  private reachableNamespace: string | null = null;

  private snapshot: Snapshot = { items: [], isWaiting: false };
  private readonly listeners = new Set<() => void>();
  private readonly idleListeners = new Set<() => void>();
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private publishedAt = 0;

  readonly getSnapshot = (): Snapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The listener is called when no upload is left. */
  readonly onIdle = (listener: () => void): (() => void) => {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  };

  readonly add = (uploads: NewUpload[]): void => {
    const active = new Set<string>();
    for (const item of this.items.values()) {
      if (isActive(item)) active.add(targetKey(item.target));
    }

    const retried = new Set<string>();
    const added: UploadItem[] = uploads.map((newUpload) => {
      const id = this.nextId++;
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
      this.pending.push(id);
      return { ...newUpload, id, status: 'pending' };
    });

    // A new attempt takes the place of one that did not work
    for (const item of this.items.values()) {
      if (!isActive(item) && item.status !== 'done' && retried.has(targetKey(item.target))) {
        this.items.delete(item.id);
      }
    }
    added.forEach((item) => this.items.set(item.id, item));
    this.publish();
    void this.run();
  };

  readonly cancelAll = (): void => {
    for (const id of this.pending.splice(0)) this.set(id, 'cancelled', NOT_STORED);
    this.cancelCurrent();
    this.publish();
  };

  /** Takes a file off the list. If it is being uploaded, this is cancelled and the file stays listed. */
  readonly remove = (id: number): void => {
    if (this.current?.id === id) this.cancelCurrent();
    else this.items.delete(id);
    this.publish();
  };

  /** Empties the list, unless files are being uploaded. */
  readonly clear = (): void => {
    if (this.isRunning) return;
    this.items.clear();
    this.publish();
  };

  private set(id: number, status: UploadStatus, message?: string): void {
    const item = this.items.get(id);
    if (item) this.items.set(id, { ...item, status, message });
  }

  private update(id: number, status: UploadStatus, message?: string): void {
    this.set(id, status, message);
    this.publishSoon();
  }

  private readonly publish = (): void => {
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.publishedAt = Date.now();
    this.snapshot = { items: [...this.items.values()], isWaiting: this.isWaiting };
    this.listeners.forEach((listener) => listener());
  };

  /** Drawing the list can take longer than uploading a small file. */
  private publishSoon(): void {
    if (this.publishTimer) return;
    const waitMs = this.publishedAt + PUBLISH_INTERVAL_MS - Date.now();
    if (waitMs <= 0) this.publish();
    else this.publishTimer = setTimeout(this.publish, waitMs);
  }

  private cancelCurrent(): void {
    if (!this.current || this.current.controller.signal.aborted) return;
    this.set(this.current.id, 'cancelling', 'Cancelling…');
    this.current.controller.abort();
  }

  private async run(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.reachableNamespace = null;
    window.addEventListener('beforeunload', warnBeforeUnload);
    for (let id = this.pending.shift(); id !== undefined; id = this.pending.shift()) {
      const item = this.items.get(id);
      if (item) await this.upload(item);
    }
    window.removeEventListener('beforeunload', warnBeforeUnload);
    this.isRunning = false;
    this.publish();
    this.idleListeners.forEach((listener) => listener());
  }

  private async upload({ id, file, target: { namespace, location, path } }: UploadItem): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    const uploadId = createUploadId();
    // True as long as the storage backend certainly has not received the file
    let isNotSent = true;
    this.current = { id, controller };
    this.update(id, 'uploading');
    try {
      if (this.reachableNamespace !== namespace) {
        await checkIsReachable(namespace, signal);
        this.reachableNamespace = namespace;
      }
      isNotSent = false;
      await storageService.uploadFile(
        namespace,
        location,
        path,
        file,
        signal,
        (waiting) => {
          this.isWaiting = waiting;
          this.publish();
          // Cancelling ends the wait too
          if (!signal.aborted) isNotSent = waiting;
        },
        uploadId,
      );
      this.update(id, 'done', signal.aborted ? STORED_BEFORE_CANCEL : undefined);
    } catch (err) {
      if (isAbortError(err)) {
        // All of the data may have been sent already: only the storage backend knows
        const isStored = isNotSent ? false : await cancelAtBackend(namespace, uploadId);
        if (isStored) this.update(id, 'done', STORED_BEFORE_CANCEL);
        else if (isStored === false) this.update(id, 'cancelled', NOT_STORED);
        else this.update(id, 'unknown', 'Cancelled, but it may have been stored: check the file list');
        return;
      }
      const isUnclear = !isNotSent && isOutcomeUnclear(err);
      if (isUnclear) this.reachableNamespace = null;
      const isStored = isUnclear ? await cancelAtBackend(namespace, uploadId) : false;
      const reason = err instanceof Error ? err.message : 'Upload failed';
      if (isStored) this.update(id, 'done', 'Stored, although the upload ended with an error');
      else if (isStored === false) this.update(id, 'error', reason);
      else this.update(id, 'error', `${reason.replace(/\.$/, '')}. It may have been stored: check the file list`);
    } finally {
      this.current = null;
    }
  }
}

export const uploadQueue = new UploadQueue();

/** The uploads of the application. The list stays, also when the component goes away, until it is cleared. */
export function useUploadQueue(onIdle: () => void): Snapshot & Pick<UploadQueue, 'add' | 'cancelAll' | 'remove' | 'clear'> {
  const { items, isWaiting } = useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getSnapshot);
  useEffect(() => uploadQueue.onIdle(onIdle), [onIdle]);
  const { add, cancelAll, remove, clear } = uploadQueue;
  return { items, isWaiting, add, cancelAll, remove, clear };
}
