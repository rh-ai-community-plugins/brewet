import { EventEmitter } from 'events';
import pLimit from 'p-limit';
import { getMaxConcurrentTransfers } from './config';
import { PathsBusy } from './transferPaths';
import { forgetWrites } from './transferWrites';

export type TransferStatus = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled';
export type TransferFileStatus = 'pending' | 'active' | 'completed' | 'failed' | 'cancelled';
export type TransferType = 's3-upload' | 's3-download' | 'local-upload' | 'cross-storage' | 'huggingface';

export interface TransferFileJob {
  sourcePath: string;
  destinationPath: string;
  size: number;
  status: TransferFileStatus;
  loaded: number;
  uploadLoaded?: number;
  error?: string;
  /** Stands for an empty folder: there is no source object, an empty marker is written instead */
  isFolderMarker?: boolean;
  /**
   * Moves only. Set before the source delete is sent. From then on the destination may be the only
   * copy, also when the outcome of the delete is an error or unknown.
   */
  sourceRemoval?: 'started' | 'done' | 'failed';
  /**
   * What this file did at the destination: 'skipped' because the name was taken, 'replaced' the
   * file that was there, or 'added' one (also when that is uncertain). Unset if it left nothing
   * there, or cleanup removed it.
   */
  result?: 'skipped' | 'replaced' | 'added';
}

export interface TransferProgress {
  jobId: string;
  status: TransferStatus;
  type: TransferType;
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  cancelledFiles: number;
  totalBytes: number;
  loadedBytes: number;
  currentFile?: string;
  error?: string;
  files: TransferFileJob[];
  /**
   * Tells the dialog that cleanup deletes neither a moved file nor one that was there before. Older
   * versions do not send it.
   */
  cleanupKeepsMovedFiles: true;
}

export interface TransferJobDestination {
  type: 's3' | 'local';
  locationId: string;
  basePath: string;
}

export interface TransferJob {
  id: string;
  type: TransferType;
  status: TransferStatus;
  files: TransferFileJob[];
  abortController: AbortController;
  createdAt: number;
  completedAt?: number;
  destination?: TransferJobDestination;
}

export type TransferExecutor = (
  file: TransferFileJob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
) => Promise<void>;

let jobCounter = 0;

const MAX_LISTED_ERRORS = 5;

/** The first few reasons, each once with a count; every file has its own in `files`. */
function summarizeErrors(failedFiles: TransferFileJob[]): string {
  const reasons = new Map<string, { first: string; count: number }>();
  for (const { sourcePath, error } of failedFiles) {
    if (!error) continue;
    const reason = error.replace(`"${sourcePath}"`, '');
    const known = reasons.get(reason);
    if (known) known.count++;
    else reasons.set(reason, { first: error, count: 1 });
  }

  const files = (n: number) => `${n} more file${n === 1 ? '' : 's'}`;
  const all = [...reasons.values()];
  const listed = all
    .slice(0, MAX_LISTED_ERRORS)
    .map(({ first, count }) => (count > 1 ? `${first} (and ${files(count - 1)})` : first));
  const others = all.slice(MAX_LISTED_ERRORS).reduce((sum, { count }) => sum + count, 0);
  if (others > 0) listed.push(`and ${files(others)}`);
  return listed.join('; ') || 'Transfer failed';
}

const JOB_TTL_MS = 60 * 60 * 1000; // 1 hour

export class TransferQueue extends EventEmitter {
  private jobs = new Map<string, TransferJob>();
  private limiter: ReturnType<typeof pLimit>;
  private metadataLimiter: ReturnType<typeof pLimit>;
  private lastEmitTime = new Map<string, number>();

  constructor(concurrency: number) {
    super();
    // One for each open progress stream
    this.setMaxListeners(0);
    this.limiter = pLimit(concurrency);
    this.metadataLimiter = pLimit(20);
  }

  private evictExpiredJobs(): void {
    const now = Date.now();
    const forgotten = new Set<TransferFileJob>();
    for (const [id, job] of this.jobs) {
      if (job.completedAt && now - job.completedAt > JOB_TTL_MS) {
        this.jobs.delete(id);
        this.lastEmitTime.delete(id);
        job.files.forEach((file) => forgotten.add(file));
      }
    }
    if (forgotten.size > 0) forgetWrites(forgotten);
  }

  getLimiter(): ReturnType<typeof pLimit> {
    return this.limiter;
  }

  getMetadataLimiter(): ReturnType<typeof pLimit> {
    return this.metadataLimiter;
  }

  updateConcurrency(concurrency: number): void {
    this.limiter = pLimit(concurrency);
  }

  queueJob(type: TransferType, files: TransferFileJob[], executor: TransferExecutor, destination?: TransferJobDestination): string {
    this.evictExpiredJobs();
    const jobId = `transfer-${++jobCounter}-${Date.now()}`;
    const abortController = new AbortController();

    const job: TransferJob = {
      id: jobId,
      type,
      status: 'queued',
      files,
      abortController,
      createdAt: Date.now(),
      destination,
    };

    this.jobs.set(jobId, job);
    this.processFiles(job, executor).catch((err) => {
      console.error('Transfer processing failed:', err);
      job.status = 'failed';
      job.completedAt = Date.now();
      this.emitProgress(job.id, true);
    });
    return jobId;
  }

  cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
      return false;
    }

    job.abortController.abort();
    job.status = 'cancelled';
    job.completedAt = Date.now();

    for (const file of job.files) {
      // A source delete that was already sent cannot be cancelled; processFiles records its outcome
      if (file.sourceRemoval) continue;
      if (file.status === 'pending' || file.status === 'active') {
        file.status = 'cancelled';
        file.error = 'Cancelled by user';
      }
    }

    this.emitProgress(jobId, true);
    this.lastEmitTime.delete(jobId);
    return true;
  }

  getJob(jobId: string): TransferJob | undefined {
    return this.jobs.get(jobId);
  }

  getProgress(jobId: string): TransferProgress | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    return this.buildProgress(job);
  }

  private async processFiles(job: TransferJob, executor: TransferExecutor): Promise<void> {
    job.status = 'active';
    this.emitProgress(job.id, true);

    const { signal } = job.abortController;
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });

    const promises = job.files.map(async (file) => {
      for (;;) {
        // A file whose path is in use gives its place in the queue to others while it waits
        const busy = await this.limiter(() => this.processFile(job, file, executor));
        if (!busy) return;
        await Promise.race([busy.free, aborted]);
      }
    });

    await Promise.allSettled(promises);

    if (job.abortController.signal.aborted) return;

    const hasFailures = job.files.some((f) => f.status === 'failed');
    job.status = hasFailures ? 'failed' : 'completed';
    job.completedAt = Date.now();
    if (!hasFailures) forgetWrites(job.files); // Never cleaned up

    this.emitProgress(job.id, true);
    this.lastEmitTime.delete(job.id);
  }

  /** @returns When to try again, if another transfer is using the file */
  private async processFile(
    job: TransferJob,
    file: TransferFileJob,
    executor: TransferExecutor,
  ): Promise<{ free: Promise<unknown> } | undefined> {
    const { signal } = job.abortController;

    // Already failed before queueing (its size could not be read): never run it
    if (file.status === 'failed') return undefined;

    if (signal.aborted) {
      if (file.status === 'pending') {
        file.status = 'cancelled';
        file.error = 'Cancelled by user';
      }
      return undefined;
    }

    file.status = 'active';
    this.emitProgress(job.id);

    try {
      await executor(file, signal, (loaded: number) => {
        file.loaded = loaded;
        this.emitProgress(job.id);
      });

      if (signal.aborted && !file.sourceRemoval) {
        file.status = 'cancelled';
        file.error = 'Cancelled by user';
      } else {
        file.status = 'completed';
        file.loaded = file.size;
      }
    } catch (err: unknown) {
      if (signal.aborted && !file.sourceRemoval) {
        file.status = 'cancelled';
        file.error = 'Cancelled by user';
      } else if (err instanceof PathsBusy) {
        file.status = 'pending';
        return { free: err.free };
      } else {
        file.status = 'failed';
        file.error = err instanceof Error ? err.message : 'Unknown error';
      }
    }

    this.emitProgress(job.id);
    return undefined;
  }

  private emitProgress(jobId: string, force = false): void {
    if (!force) {
      const now = Date.now();
      const last = this.lastEmitTime.get(jobId) || 0;
      if (now - last < 1000) return;
      this.lastEmitTime.set(jobId, now);
    } else {
      this.lastEmitTime.set(jobId, Date.now());
    }

    const job = this.jobs.get(jobId);
    if (!job) return;

    this.emit('progress', this.buildProgress(job));
  }

  private buildProgress(job: TransferJob): TransferProgress {
    const activeFile = job.files.find((f) => f.status === 'active');
    const failedFiles = job.files.filter((f) => f.status === 'failed');
    const error = job.status === 'failed' ? summarizeErrors(failedFiles) : undefined;
    return {
      jobId: job.id,
      status: job.status,
      type: job.type,
      totalFiles: job.files.length,
      completedFiles: job.files.filter((f) => f.status === 'completed').length,
      failedFiles: failedFiles.length,
      cancelledFiles: job.files.filter((f) => f.status === 'cancelled').length,
      totalBytes: job.files.reduce((sum, f) => sum + f.size, 0),
      loadedBytes: job.files.reduce((sum, f) => sum + f.loaded, 0),
      currentFile: activeFile?.sourcePath,
      error,
      files: job.files,
      cleanupKeepsMovedFiles: true,
    };
  }
}

export const transferQueue = new TransferQueue(getMaxConcurrentTransfers());

export function updateTransferQueueConcurrency(concurrency: number): void {
  transferQueue.updateConcurrency(concurrency);
}
