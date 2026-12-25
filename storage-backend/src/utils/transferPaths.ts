/**
 * Which transfer is using which path, and which one wrote it.
 *
 * A path is identified by a key (see pathKey) that is the same for every job and every location
 * through which the file can be reached.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { validateEntryPath, validatePath } from './localStorage';
import type { TransferFileJob } from './transferQueue';

/** Thrown when another transfer uses a path. `free` resolves when it is worth trying again. */
export class PathsBusy extends Error {
  constructor(readonly free: Promise<unknown>) {
    super('Waiting for another transfer of the same file');
  }
}

const locks = new Map<string, Promise<void>>();

/**
 * Takes all paths at once, or none of them and throws PathsBusy. It never waits, so nobody waits
 * while holding a path and there are no deadlocks.
 *
 * @returns Releases the paths
 */
export function lockPaths(keys: string[]): () => void {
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

/** Runs `fn` while holding the paths; throws PathsBusy if they are in use. */
export async function withPaths<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const release = lockPaths(keys);
  try {
    return await fn();
  } finally {
    release();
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
 * be reached through several locations. A symbolic link has the key of the file it points to, which is
 * the one that is read and written, also if that file does not exist yet. The folder must exist.
 */
export const pathKey = (file: StoragePath): Promise<string> => keyOf(file, validatePath, true);

/** The key of the name itself, for removing it: differs from pathKey only for a symbolic link. */
export const entryKey = (file: StoragePath): Promise<string> => keyOf(file, validateEntryPath);

async function keyOf(
  file: StoragePath,
  resolve: typeof validateEntryPath,
  followMissing = false,
): Promise<string> {
  if (file.type === 's3') return `s3:${file.locationId}/${file.path}`;

  const nameKey = async (name: string) => {
    const folder = await fs.stat(path.dirname(name), { bigint: true });
    return `local:${folder.dev}:${folder.ino}/${path.basename(name)}`;
  };

  let name = await resolve(file.locationId, file.path);
  let key = await nameKey(name);
  // What is still a link here leads to a missing file, or in a circle
  for (let links = 0; followMissing && links < 40; links++) {
    const target = await fs.readlink(name).catch(() => undefined);
    if (target === undefined) break;
    // Not normalized: ".." after a linked folder is relative to where that folder really is
    name = path.isAbsolute(target) ? target : `${path.dirname(name)}/${target}`;
    key = await nameKey(name).catch(() => key);
  }
  return key;
}

/** The key of a file that is about to be written; creates its folder. */
export async function destinationKey(file: StoragePath): Promise<string> {
  if (file.type === 'local') {
    const absolutePath = await validatePath(file.locationId, file.path);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  }
  return pathKey(file);
}

/** The files that were written to a path, by jobs that the queue still knows */
const writers = new Map<string, Set<TransferFileJob>>();

/** Call while holding the path, before writing to it. */
export function noteWrite(key: string, file: TransferFileJob): void {
  const files = writers.get(key) ?? new Set();
  // This write may fail and leave the moved file in place, so cleanup must not delete it
  if ([...files].some((other) => other !== file && other.sourceRemoval)) file.cleanup = 'keep';
  writers.set(key, files.add(file));
}

/** Call while holding the path, before removing the source: the file at `key` may now be the only copy. */
export function noteMove(key: string, file: TransferFileJob): void {
  file.sourceRemoval = 'started';
  for (const other of writers.get(key) ?? []) {
    if (other !== file) other.cleanup = 'keep';
  }
}

/** Call while holding the path, after removing the file with this entryKey: earlier jobs have nothing left to delete there. */
export function noteRemoved(key: string): void {
  writers.get(key)?.forEach((file) => {
    file.cleanup = 'done';
  });
  writers.delete(key);
}

/** Forgets files whose job can no longer be cleaned up. */
export function forgetWrites(files: Set<TransferFileJob>): void {
  for (const [key, known] of writers) {
    known.forEach((file) => files.has(file) && known.delete(file));
    if (known.size === 0) writers.delete(key);
  }
}
