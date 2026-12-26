import { promises as fs } from 'fs';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getS3Config } from './config';
import { refuseStorageLocation, validateEntryPath } from './localStorage';
import { pathKey, StoragePath, withPaths } from './transferPaths';
import { removeEmptyObject } from './transferWrites';

/** The folder of a path, without a slash at the end; undefined at the top. */
const folderOf = (p: string): string | undefined => {
  const slash = p.lastIndexOf('/');
  return slash < 0 ? undefined : p.slice(0, slash);
};

/**
 * Removes the folders that a move has emptied: those it has read, once everything it found in them
 * is moved, and only if nothing else is in them by then. On S3 that means the empty objects that
 * stand for the folder. A folder that cannot be removed is no error, since its files were moved.
 */
export class MovedFolders {
  private readonly folders = new Map<string, { left: number; markers: string[] }>();

  constructor(
    private readonly type: 's3' | 'local',
    private readonly locationId: string,
  ) {}

  /**
   * @param root - The folder to move, without a slash at the end
   * @param paths - Everything that will be moved out of it
   * @param markers - Keys of empty S3 objects that stand for a folder which also has other content
   */
  add(root: string, paths: string[], markers: string[] = []): void {
    const isInside = (folder?: string) => folder === root || folder?.startsWith(`${root}/`);

    for (const p of paths) {
      let folder = folderOf(p);
      while (folder && isInside(folder)) {
        const known = this.folders.get(folder);
        if (known) {
          known.left++;
          break;
        }
        this.folders.set(folder, { left: 1, markers: [] });
        folder = folderOf(folder);
      }
    }
    for (const marker of markers) this.folders.get(folderOf(marker) ?? '')?.markers.push(marker);
  }

  /** Call when the source of a file is gone. After a cancel, a slow storage does not hold up the file. */
  async moved(sourcePath: string, signal: AbortSignal): Promise<void> {
    let stopWaiting: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => (stopWaiting = resolve));
    signal.addEventListener('abort', stopWaiting);
    await Promise.race([this.removeEmptied(sourcePath, signal), cancelled]);
    signal.removeEventListener('abort', stopWaiting);
  }

  /** Never fails */
  private async removeEmptied(sourcePath: string, signal: AbortSignal): Promise<void> {
    for (let folder = folderOf(sourcePath); folder; folder = folderOf(folder)) {
      const known = this.folders.get(folder);
      if (!known || --known.left > 0 || signal.aborted) return;
      try {
        if (this.type === 'local') await removeEmptyFolder(this.locationId, folder);
        else await this.removeMarkers(folder, known.markers);
      } catch (err: unknown) {
        const { code, name } = err as NodeJS.ErrnoException;
        if (code === 'ENOENT') continue; // It stood for an empty folder, and was moved as such
        if (code !== 'ENOTEMPTY') console.warn(`Emptied folder was not removed: ${code ?? name}`);
        return;
      }
    }
  }

  private async removeMarkers(folder: string, markers: string[]): Promise<void> {
    if (markers.length === 0) return;
    const { Contents = [] } = await getS3Config().s3Client.send(
      new ListObjectsV2Command({
        Bucket: this.locationId,
        Prefix: `${folder}/`,
        MaxKeys: markers.length + 1,
      }),
    );
    if (Contents.some(({ Key }) => !markers.includes(Key!))) return;

    for (const key of markers) {
      const place: StoragePath = { type: 's3', locationId: this.locationId, path: key };
      await withPaths([await pathKey(place)], () => removeEmptyObject(place));
    }
  }
}

/** Fails if there is something in the folder. */
export async function removeEmptyFolder(
  locationId: string,
  folder: string,
  onStart: () => void = () => undefined,
): Promise<void> {
  const absolutePath = await validateEntryPath(locationId, folder);
  await refuseStorageLocation(absolutePath);
  onStart();
  await fs.rmdir(absolutePath);
}
