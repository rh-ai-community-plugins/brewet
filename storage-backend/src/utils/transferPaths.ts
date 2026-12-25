/**
 * Which transfer is using which path.
 *
 * A path is identified by a key (see pathKey) that is the same for every job and every location
 * through which the file can be reached.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { validatePath } from './localStorage';

/** Thrown when another transfer uses a path. `free` resolves when it is worth trying again. */
export class PathsBusy extends Error {
  constructor(readonly free: Promise<unknown>) {
    super('Waiting for another transfer of the same file');
  }
}

/** Thrown when S3 did not say whether it carried out a delete. It may still do so. */
export class UnansweredDelete extends Error {}

/** How long nobody may write to a path after an unanswered delete */
const UNANSWERED_DELETE_HOLD_MS = 5000;

const locks = new Map<string, Promise<void>>();

/**
 * Takes all paths at once, or none of them and throws PathsBusy. It never waits, so nobody waits
 * while holding a path and there are no deadlocks.
 *
 * @returns Releases the paths
 */
function lockPaths(keys: string[]): () => void {
  const busy = keys.map((key) => locks.get(key)).filter((lock) => lock !== undefined);
  if (busy.length > 0) throw new PathsBusy(Promise.all(busy));

  let free!: () => void;
  const lock = new Promise<void>((resolve) => {
    free = resolve;
  });
  keys.forEach((key) => locks.set(key, lock));
  return () => {
    keys.forEach((key) => locks.delete(key));
    free();
  };
}

/**
 * Runs `fn` while holding the paths; throws PathsBusy if they are in use. `fn` can take another path
 * with `alsoLock`. The paths stay locked for a while after an unanswered delete.
 */
export async function withPaths<T>(
  keys: string[],
  fn: (alsoLock: (key: string) => void) => Promise<T>,
): Promise<T> {
  const releases = [lockPaths(keys)];
  const release = () => releases.forEach((r) => r());
  let hold = false;
  try {
    return await fn((key) => releases.push(lockPaths([key])));
  } catch (err: unknown) {
    hold = err instanceof UnansweredDelete;
    throw err;
  } finally {
    if (hold) setTimeout(release, UNANSWERED_DELETE_HOLD_MS).unref();
    else release();
  }
}

/** Like withPaths, but waits for the path. */
export async function whenPathFree<T>(key: string, fn: () => Promise<T>): Promise<T> {
  while (locks.has(key)) await locks.get(key);
  return withPaths([key], fn);
}

export interface StoragePath {
  type: 's3' | 'local';
  locationId: string;
  path: string;
}

/**
 * Local files are identified by the folder (device and inode) and their name, because one volume can
 * be reached through several locations. The folder must exist.
 */
export async function pathKey(file: StoragePath): Promise<string> {
  if (file.type === 's3') return `s3:${file.locationId}/${file.path}`;

  const absolutePath = await validatePath(file.locationId, file.path);
  const folder = await fs.stat(path.dirname(absolutePath), { bigint: true });
  return `local:${folder.dev}:${folder.ino}/${path.basename(absolutePath)}`;
}

/** The key of a file that is about to be written; creates its folder. */
export async function destinationKey(file: StoragePath): Promise<string> {
  if (file.type === 'local') {
    const absolutePath = await validatePath(file.locationId, file.path);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  }
  return pathKey(file);
}
