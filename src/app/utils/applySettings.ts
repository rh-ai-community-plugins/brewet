import { storageService } from '~/app/services/storageService';
import type { ContainerSettings } from '~/app/types/k8s';

const toList = (value = '') => value.split(',').map((entry) => entry.trim()).filter(Boolean);

/**
 * Sends the saved settings to the running storage backend. Settings that were never saved are
 * left out, because the backend may have them from elsewhere, such as its Deployment.
 */
export async function applySettings(project: string, settings: ContainerSettings): Promise<void> {
  const { hfToken, httpProxy, httpsProxy, noProxy, maxConcurrentTransfers, maxFilesPerPage } = settings;
  const requests: Promise<unknown>[] = [];
  if (httpProxy !== undefined || httpsProxy !== undefined || noProxy !== undefined) {
    requests.push(storageService.updateProxySettings(project, {
      httpProxy: httpProxy ?? '',
      httpsProxy: httpsProxy ?? '',
      noProxy,
    }));
  }
  if (hfToken !== undefined) {
    requests.push(storageService.updateHuggingFaceSettings(project, { hfToken }));
  }
  if (maxConcurrentTransfers !== undefined) {
    requests.push(storageService.updateMaxConcurrentTransfers(project, maxConcurrentTransfers));
  }
  if (maxFilesPerPage !== undefined) {
    requests.push(storageService.updateMaxFilesPerPage(project, maxFilesPerPage));
  }
  const allowedExtensions = toList(settings.allowedFileExtensions);
  const blockedExtensions = toList(settings.blockedFileExtensions);
  if (allowedExtensions.length > 0 || blockedExtensions.length > 0) {
    requests.push(storageService.updateFileExtensions(project, { allowedExtensions, blockedExtensions }));
  }

  const errors = (await Promise.allSettled(requests))
    .flatMap((result) => (result.status === 'rejected' ? [(result.reason as Error).message] : []));
  if (errors.length > 0) throw new Error([...new Set(errors)].join('; '));
}
