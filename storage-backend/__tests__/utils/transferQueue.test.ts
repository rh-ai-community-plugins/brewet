import { promises as fsPromises } from 'fs';
import os from 'os';
import path from 'path';
import {
  TransferQueue,
  TransferFileJob,
  TransferJobDestination,
  TransferProgress,
  TransferExecutor,
} from '../../src/utils/transferQueue';

jest.mock('../../src/utils/config', () => ({
  getMaxConcurrentTransfers: () => 2,
}));

function makeFiles(count: number, size = 100): TransferFileJob[] {
  return Array.from({ length: count }, (_, i) => ({
    sourcePath: `source/file-${i}.txt`,
    destinationPath: `dest/file-${i}.txt`,
    size,
    status: 'pending' as const,
    loaded: 0,
  }));
}

function makeDestination(overrides?: Partial<TransferJobDestination>): TransferJobDestination {
  return { type: 's3', locationId: 'test-bucket', basePath: '', ...overrides };
}

function immediateExecutor(): TransferExecutor {
  return async (file, _signal, onProgress) => {
    onProgress(file.size);
  };
}

function delayedExecutor(ms: number): TransferExecutor {
  return async (file, signal, onProgress) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onProgress(file.size);
        resolve();
      }, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('Cancelled'));
      }, { once: true });
    });
  };
}

function failingExecutor(message = 'test error'): TransferExecutor {
  return async () => {
    throw new Error(message);
  };
}

describe('TransferQueue', () => {
  let queue: TransferQueue;

  beforeEach(() => {
    queue = new TransferQueue(2);
  });

  describe('queueJob', () => {
    it('returns a job ID', () => {
      const files = makeFiles(1);
      const jobId = queue.queueJob('cross-storage', files, immediateExecutor(), makeDestination());
      expect(jobId).toMatch(/^transfer-\d+-\d+$/);
    });

    it('completes all files', async () => {
      const files = makeFiles(3);
      const jobId = queue.queueJob('cross-storage', files, immediateExecutor(), makeDestination());

      await new Promise<void>((resolve) => {
        queue.on('progress', (progress: TransferProgress) => {
          if (progress.jobId === jobId && progress.status === 'completed') {
            resolve();
          }
        });
      });

      const progress = queue.getProgress(jobId);
      expect(progress?.status).toBe('completed');
      expect(progress?.completedFiles).toBe(3);
      expect(progress?.failedFiles).toBe(0);
    });

    it('stores destination info on the job', () => {
      const files = makeFiles(1);
      const destination = makeDestination({ type: 'local', locationId: 'local-0', basePath: 'uploads' });
      const jobId = queue.queueJob('local-upload', files, immediateExecutor(), destination);
      const job = queue.getJob(jobId);
      expect(job?.destination).toEqual(destination);
    });
  });

  it('summarizes the errors: five reasons, and how many files have others', async () => {
    const files = makeFiles(9);
    const reasonOf = (i: number) => Math.max(0, i - 2); // The first three are the same
    const jobId = queue.queueJob('cross-storage', files, async (file) => {
      throw new Error(`"${file.sourcePath}" failed: ${reasonOf(files.indexOf(file))}`);
    }, makeDestination());
    while (queue.getProgress(jobId)?.status !== 'failed') await new Promise((resolve) => setTimeout(resolve, 5));

    expect(queue.getProgress(jobId)?.error).toBe(
      '"source/file-0.txt" failed: 0 (and 2 more files); "source/file-3.txt" failed: 1; "source/file-4.txt" failed: 2; ' +
        '"source/file-5.txt" failed: 3; "source/file-6.txt" failed: 4; and 2 more files',
    );
  });

  describe('cancelJob', () => {
    it('cancels a running job', async () => {
      const files = makeFiles(5);
      const jobId = queue.queueJob('cross-storage', files, delayedExecutor(5000), makeDestination());

      await new Promise((resolve) => setTimeout(resolve, 50));

      const cancelled = queue.cancelJob(jobId);
      expect(cancelled).toBe(true);

      const progress = queue.getProgress(jobId);
      expect(progress?.status).toBe('cancelled');
    });

    it('returns false for nonexistent job', () => {
      expect(queue.cancelJob('nonexistent')).toBe(false);
    });

    it('cleans up partial files when executor handles abort', async () => {
      const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brewet-abort-test-'));
      const tmpFile = path.join(tmpDir, 'partial.tmp');
      let written = () => {};
      let cleaned = () => {};
      const isWritten = new Promise<void>((resolve) => { written = resolve; });
      const isCleaned = new Promise<void>((resolve) => { cleaned = resolve; });

      const jobId = queue.queueJob('s3-download', makeFiles(1), async (_file, signal) => {
        await fsPromises.writeFile(tmpFile, 'partial content');
        const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        written();
        await aborted;
        await fsPromises.unlink(tmpFile);
        cleaned();
        throw new Error('Cancelled');
      }, makeDestination());

      await isWritten;
      await fsPromises.access(tmpFile);
      queue.cancelJob(jobId);
      await isCleaned;

      await expect(fsPromises.access(tmpFile)).rejects.toThrow();
      await fsPromises.rm(tmpDir, { recursive: true });
    });

    it('returns false for already completed job', async () => {
      const files = makeFiles(1);
      const jobId = queue.queueJob('cross-storage', files, immediateExecutor(), makeDestination());

      await new Promise<void>((resolve) => {
        queue.on('progress', (progress: TransferProgress) => {
          if (progress.jobId === jobId && progress.status === 'completed') resolve();
        });
      });

      expect(queue.cancelJob(jobId)).toBe(false);
    });
  });

  describe('getProgress', () => {
    it('returns undefined for nonexistent job', () => {
      expect(queue.getProgress('nonexistent')).toBeUndefined();
    });

    it('tracks bytes loaded', async () => {
      const files = makeFiles(2, 500);
      const jobId = queue.queueJob('s3-upload', files, immediateExecutor(), makeDestination());

      await new Promise<void>((resolve) => {
        queue.on('progress', (progress: TransferProgress) => {
          if (progress.jobId === jobId && progress.status === 'completed') resolve();
        });
      });

      const progress = queue.getProgress(jobId);
      expect(progress?.totalBytes).toBe(1000);
      expect(progress?.loadedBytes).toBe(1000);
    });
  });

  describe('failed transfers', () => {
    it('marks job as failed when files fail', async () => {
      const files = makeFiles(2);
      const jobId = queue.queueJob('cross-storage', files, failingExecutor('disk full'), makeDestination());

      await new Promise<void>((resolve) => {
        queue.on('progress', (progress: TransferProgress) => {
          if (progress.jobId === jobId && (progress.status === 'failed' || progress.status === 'completed')) {
            resolve();
          }
        });
      });

      const progress = queue.getProgress(jobId);
      expect(progress?.status).toBe('failed');
      expect(progress?.failedFiles).toBe(2);
    });
  });

  describe('throttled progress emission', () => {
    it('throttles progress events to 1/second', async () => {
      const progressEvents: TransferProgress[] = [];

      const files = makeFiles(1, 1000);
      const jobId = queue.queueJob('cross-storage', files, async (file, _signal, onProgress) => {
        for (let i = 0; i < 10; i++) {
          onProgress(i * 100);
        }
      }, makeDestination());

      queue.on('progress', (p: TransferProgress) => {
        if (p.jobId === jobId) progressEvents.push(p);
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Status change events (active, completed) always emit; intermediate progress is throttled
      const intermediateEvents = progressEvents.filter(
        (e) => e.status === 'active' && e.completedFiles === 0,
      );
      expect(intermediateEvents.length).toBeLessThanOrEqual(3);
    });
  });

  describe('updateConcurrency', () => {
    it('changes the concurrency limiter', () => {
      queue.updateConcurrency(10);
      expect(queue.getLimiter()).toBeDefined();
    });
  });

  describe('getJob', () => {
    it('returns the job object', () => {
      const files = makeFiles(1);
      const jobId = queue.queueJob('cross-storage', files, immediateExecutor(), makeDestination());
      const job = queue.getJob(jobId);
      expect(job).toBeDefined();
      expect(job?.id).toBe(jobId);
      expect(job?.type).toBe('cross-storage');
    });

    it('works without destination info', () => {
      const files = makeFiles(1);
      const jobId = queue.queueJob('cross-storage', files, immediateExecutor());
      const job = queue.getJob(jobId);
      expect(job).toBeDefined();
      expect(job?.destination).toBeUndefined();
    });

    it('returns undefined for nonexistent job', () => {
      expect(queue.getJob('nonexistent')).toBeUndefined();
    });
  });

  it('forgets finished jobs also while another job never ends', async () => {
    let time = 1_000_000;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      queue.queueJob('cross-storage', makeFiles(1), () => new Promise(() => {}), makeDestination());
      for (let i = 0; i < 20; i++) {
        queue.queueJob('cross-storage', makeFiles(1), immediateExecutor(), makeDestination());
        await new Promise((resolve) => setImmediate(resolve));
        time += 30 * 60 * 1000;
      }
      expect((queue as unknown as { jobs: Map<string, unknown> }).jobs.size).toBeLessThan(6);
    } finally {
      now.mockRestore();
    }
  });
});
