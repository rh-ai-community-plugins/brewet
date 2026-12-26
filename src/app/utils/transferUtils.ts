import { storageService } from '~/app/services/storageService';
import type { StorageLocation, TransferJob, TransferProgress } from '~/app/types/storage';

export function buildTransferPath(location: StorageLocation, path: string): string {
  const typeStr = location.type === 's3' ? 's3' : 'local';
  const cleanPath = path.replace(/\/$/, '');
  return cleanPath ? `${typeStr}:${location.id}/${cleanPath}` : `${typeStr}:${location.id}`;
}

const POLL_INTERVAL_MS = 3000;
/** About 10 minutes. After a restart the storage backend no longer knows the job. */
const MAX_FAILED_POLLS = 200;

const isFinished = ({ status }: TransferProgress) =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

/**
 * Reports the progress of a transfer or import until it ends. If the event stream breaks, it asks for
 * the progress every few seconds instead. The end is reported once.
 */
export function watchTransfer(
  namespace: string,
  { jobId, sseUrl }: Pick<TransferJob, 'jobId' | 'sseUrl'>,
  { onProgress, onConnectionLost }: { onProgress: (progress: TransferProgress) => void; onConnectionLost: () => void },
): void {
  const poll = async (failedPolls: number) => {
    let progress: TransferProgress;
    try {
      progress = await storageService.getTransferProgress(namespace, jobId);
    } catch {
      if (failedPolls + 1 < MAX_FAILED_POLLS) setTimeout(() => poll(failedPolls + 1), POLL_INTERVAL_MS);
      return;
    }
    onProgress(progress);
    if (!isFinished(progress)) setTimeout(() => poll(0), POLL_INTERVAL_MS);
  };

  const events = new EventSource(storageService.getTransferSseUrl(namespace, sseUrl));
  events.addEventListener('progress', (event) => {
    let progress: TransferProgress;
    try {
      progress = JSON.parse(event.data);
    } catch {
      return;
    }
    if (isFinished(progress)) events.close();
    onProgress(progress);
  });
  events.onerror = () => {
    events.close();
    onConnectionLost();
    setTimeout(() => poll(0), POLL_INTERVAL_MS);
  };
}
