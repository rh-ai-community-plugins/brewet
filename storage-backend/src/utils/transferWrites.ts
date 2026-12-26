/**
 * What transfers and imports write, and what their cleanup may delete.
 *
 * Guarantees, for everything that goes through this storage backend:
 *
 * 1. Cleanup deletes a file only if this job added it (nothing had that name before), the job was
 *    the last to write it, it has not changed since, and the source was not, nor possibly, removed
 *    by the job. When in doubt the file stays, and cleanup reports it as remaining. That includes
 *    every object of an S3 service that gives no ETags.
 * 2. On a PVC a file appears complete or not at all: it is written under a temporary name in the
 *    same folder. A cancel or failure leaves what had the name before.
 * 3. Only "overwrite" and imports replace a file, never "skip" or "rename". On S3 a completed copy
 *    replaces the object at once, and the earlier version cannot be restored.
 * 4. A source is removed only after its copy is complete, if it is still the file that was there
 *    before it was read. The request is sent only once. Until its outcome is clear, or for a few
 *    seconds without an answer, nobody writes to that path.
 * 5. Two files of one job never replace each other, also on a volume that ignores case.
 *
 * All of this runs while the path is held (see transferPaths). Uploads and other programs do not
 * take part in that: one that writes the same file between our check and our write or delete is not
 * noticed, except that S3 services with conditional deletes refuse ours then. The same goes for an
 * S3 write that was not answered but lands later.
 */
import { promises as fs } from 'fs';
import path from 'path';
import pLimit from 'p-limit';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getS3Config } from './config';
import { publishNewFile, uploadTempPath, validateEntryPath, validatePath } from './localStorage';
import { createProgressTransform } from './streamHelpers';
import { StoragePath, UnansweredDelete } from './transferPaths';
import type { TransferFileJob } from './transferQueue';

export interface StorageFailure {
  name?: string;
  message?: string;
  code?: string;
  path?: string;
  syscall?: string;
  $metadata?: { httpStatusCode?: number };
}

export interface StoredFile {
  size: number;
  /**
   * Changes with the content: the ETag of an object, undefined if the S3 service gives none; inode,
   * size and time of a local file
   */
  version?: string;
  /** When an object was written, to the second */
  modified?: number;
  /** Of a local source: also shows a change that keeps the time of the file, unless links changed */
  inode?: { changed: bigint; links: bigint };
}

/** What has a name before it is written: a file, nothing (undefined), or it could not be found out */
export type Existing = StoredFile | undefined | 'unknown';

function isNotFound(err: unknown): boolean {
  const { name = '', code, $metadata } = err as StorageFailure;
  return code === 'ENOENT' || $metadata?.httpStatusCode === 404 || ['NotFound', 'NoSuchKey'].includes(name);
}

// Some servers leave out the quotes in some answers
const etagVersion = (etag?: string) => etag?.replace(/"/g, '') || undefined;

async function localFile(absolutePath: string): Promise<StoredFile & { version: string }> {
  const { ino, size, mtimeNs } = await fs.lstat(absolutePath, { bigint: true });
  return { size: Number(size), version: `${ino}:${size}:${mtimeNs}` };
}

/**
 * @returns undefined only if there is really nothing with this name
 * @throws If that cannot be told
 */
export async function findFile(place: StoragePath): Promise<StoredFile | undefined> {
  try {
    if (place.type === 'local') return await localFile(await validatePath(place.locationId, place.path));
    const head = await getS3Config().s3Client.send(
      new HeadObjectCommand({ Bucket: place.locationId, Key: place.path }),
    );
    return {
      size: head.ContentLength || 0,
      version: etagVersion(head.ETag),
      modified: head.LastModified?.getTime(),
    };
  } catch (err: unknown) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

/** Like findFile, but finds what a move removes: a symbolic link itself, not the file it points to */
export async function findSource(place: StoragePath): Promise<StoredFile | undefined> {
  if (place.type === 's3') return findFile(place);
  try {
    const absolutePath = await validateEntryPath(place.locationId, place.path);
    const { ctimeNs, nlink } = await fs.lstat(absolutePath, { bigint: true });
    return { ...(await localFile(absolutePath)), inode: { changed: ctimeNs, links: nlink } };
  } catch (err: unknown) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

/** Whether a file is certainly still the same. Two files without any known version are not. */
function isUnchanged(before: StoredFile, now: StoredFile): boolean {
  if (before.size !== now.size) return false;
  if (before.version === undefined && now.version === undefined) {
    return before.modified !== undefined && before.modified === now.modified;
  }
  // Removing another hard link of the file changes its inode too
  const isInodeChanged =
    before.inode?.changed !== now.inode?.changed && before.inode?.links === now.inode?.links;
  return before.version === now.version && !isInodeChanged;
}

/** Like findFile, for callers that replace whatever is there */
export const findExisting = (place: StoragePath): Promise<Existing> =>
  findFile(place).catch(() => 'unknown' as const);

/**
 * Path key to the file entry that added the file there, with the version it wrote. A path without
 * an entry is never cleaned up. Entries go away with their job.
 */
const added = new Map<string, { file: TransferFileJob; version?: string }>();

/** Call while holding the path, when the file there has been moved away. */
export function forgetPath(key: string): void {
  added.delete(key);
}

/** Forgets files whose job can not, or no longer, be cleaned up. */
export function forgetWrites(files: Iterable<TransferFileJob>): void {
  const forgotten = new Set(files);
  for (const [key, { file }] of added) {
    if (forgotten.has(file)) added.delete(key);
  }
}

/**
 * What one job has written, because two of its names can lead to the same file: through a link, or
 * on a volume that ignores case.
 */
export class JobWrites {
  private readonly keys = new Set<string>();
  private readonly versions = new Set<string>();
  /** Such names have different locks, so local files get their names one after the other */
  readonly oneByOne = pLimit(1);

  add(key: string, localVersion?: string): void {
    this.keys.add(key);
    if (localVersion) this.versions.add(localVersion);
  }

  has(key: string, existing: Existing): boolean {
    const version = typeof existing === 'object' ? existing.version : undefined;
    return this.keys.has(key) || (version !== undefined && this.versions.has(version));
  }
}

const isMissing = (folder: string): Promise<boolean> =>
  fs.stat(folder).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');

/** Gives a complete temporary file its name. */
async function publish(
  tempPath: string,
  absolutePath: string,
  mayReplace: boolean,
  isOwn: (existing: StoredFile) => boolean,
): Promise<'added' | 'skipped' | 'own' | 'replaced'> {
  if (await publishNewFile(tempPath, absolutePath)) return 'added';
  if (!mayReplace) return 'skipped';
  if (isOwn(await localFile(absolutePath))) return 'own';

  const earlier = await fs.lstat(absolutePath);
  // Links are resolved in this path, so one that is still here leads nowhere, and is replaced itself
  if (!earlier.isSymbolicLink()) {
    // As when writing into the file: read-only files are refused, and the permissions stay
    await fs.access(absolutePath, fs.constants.W_OK);
    await fs.chmod(tempPath, earlier.mode & 0o777);
  }
  await fs.rename(tempPath, absolutePath);
  return 'replaced';
}

/**
 * Writes one file of a job, and notes in `file.result` what that did. Call while holding the path.
 *
 * @param existing - What had the name when the path was taken
 * @param writes - What the job has written so far
 * @param mayReplace - Otherwise a local file that appeared meanwhile stays, and the result is 'skipped'
 * @param write - Writes the whole content to the temporary path, or to S3 and then returns the ETag
 */
export async function writeDestination(
  file: TransferFileJob,
  place: StoragePath,
  key: string,
  signal: AbortSignal,
  { existing, mayReplace, writes }: { existing: Existing; mayReplace: boolean; writes: JobWrites },
  write: (tempPath: string) => Promise<string | undefined | void>,
): Promise<void> {
  // Not all writers notice by themselves that the job was cancelled before they start
  if (signal.aborted) throw new Error('Cancelled');

  const replacesOwn = () =>
    new Error(`"${file.sourcePath}" was not transferred: it would replace another file of this transfer`);
  if (mayReplace && writes.has(key, existing)) throw replacesOwn();

  let version: string | undefined;
  if (place.type === 'local') {
    const absolutePath = await validatePath(place.locationId, place.path);
    const tempPath = uploadTempPath(absolutePath);
    try {
      await write(tempPath);
      const complete = await localFile(tempPath);
      version = complete.version;
      await writes.oneByOne(async () => {
        if (signal.aborted) throw new Error('Cancelled');
        const result = await publish(tempPath, absolutePath, mayReplace, (found) => writes.has('', found));
        if (result === 'own') throw replacesOwn();
        file.result = result;
        if (result !== 'skipped') writes.add(key, complete.version);
      });
    } catch (err: unknown) {
      if ((err as StorageFailure).code === 'ENOENT' && (await isMissing(path.dirname(absolutePath)))) {
        throw new Error(`"${file.sourcePath}" was not transferred: the destination folder was removed meanwhile`);
      }
      throw err;
    } finally {
      await fs.rm(tempPath, { force: true }).catch((err: NodeJS.ErrnoException) => {
        console.warn(`Temporary file was not removed: ${err.code}`);
      });
    }
    if (file.result === 'skipped') return;
  } else {
    try {
      version = etagVersion((await write('')) ?? undefined);
    } catch (err: unknown) {
      // S3 may have stored it all the same. It is then not known to be ours, so cleanup reports it.
      const found = await findExisting(place);
      const isAsBefore =
        found === undefined ||
        (found !== 'unknown' &&
          typeof existing === 'object' &&
          found.version !== undefined &&
          found.version === existing.version);
      if (!isAsBefore) file.result = 'added';
      throw err;
    }
    file.result = existing === undefined || existing === 'unknown' ? 'added' : 'replaced';
    if (!file.isFolderMarker) writes.add(key);
  }

  const isNew = place.type === 'local' ? file.result === 'added' : existing === undefined;
  if (isNew) added.set(key, { file, version });
  else added.delete(key);
}

/**
 * Removes what a file of a job left at the destination. Call while holding the path.
 *
 * @returns 'remaining' if something is there that may not be, or no longer, what this file wrote
 */
export async function removeWritten(
  file: TransferFileJob,
  place: StoragePath,
  key: string,
): Promise<'deleted' | 'gone' | 'remaining'> {
  const found = await findFile(place);
  if (found) {
    const own = added.get(key);
    if (own?.file !== file || !own.version || own.version !== found.version) return 'remaining';
    if (place.type === 's3') {
      if (!(await deleteUnchangedObject(place, found))) return 'remaining';
    } else await fs.unlink(await validatePath(place.locationId, place.path));
    added.delete(key);
  }
  file.result = undefined;
  return found ? 'deleted' : 'gone';
}

/**
 * Removes the source of a moved file, unless it has changed since `before` was found.
 *
 * @param before - What was there before the file was read, or undefined if that is not known
 * @param onStart - Called right before the delete, which must not start after it throws
 * @returns 'changed' or 'unchecked' if the source was kept
 */
export async function removeUnchangedSource(
  place: StoragePath,
  before: StoredFile | undefined,
  onStart: () => void,
): Promise<'removed' | 'changed' | 'unchecked'> {
  let now: StoredFile | undefined;
  try {
    now = await findSource(place);
  } catch {
    return 'unchecked';
  }
  if (!now) return 'removed'; // By somebody else
  if (!before || (now.version === undefined && now.modified === undefined)) return 'unchecked';
  if (!isUnchanged(before, now)) return 'changed';
  const absolutePath = place.type === 'local' ? await validateEntryPath(place.locationId, place.path) : '';

  onStart();
  if (place.type === 's3') return (await deleteUnchangedObject(place, now)) ? 'removed' : 'changed';
  await fs.unlink(absolutePath);
  return 'removed';
}

/** Deletes an object unless it has content. */
export async function removeEmptyObject(place: StoragePath): Promise<void> {
  const found = await findFile(place);
  if (found?.size === 0) await deleteUnchangedObject(place, found);
}

/** @returns false if the object is no longer the one that was found */
async function deleteUnchangedObject(place: StoragePath, found: StoredFile): Promise<boolean> {
  if (found.version !== undefined) {
    try {
      await deleteObjectOnce(place.locationId, place.path, found.version);
      return true;
    } catch (err: unknown) {
      const status = (err as StorageFailure).$metadata?.httpStatusCode;
      if (status !== 412 && status !== 400 && status !== 501) throw err;
    }
    // Refused, so nothing was deleted: the object has changed, or this S3 service has no such condition
    const now = await findFile(place);
    if (!now) return true;
    if (!isUnchanged(found, now)) return false;
  }
  await deleteObjectOnce(place.locationId, place.path);
  return true;
}

/**
 * Deletes an object. The request is sent only once: if its answer is lost, sending it again could
 * delete a file that has been written there since.
 *
 * @param version - Delete only this version. S3 services without conditional deletes ignore or refuse that.
 * @throws UnansweredDelete if S3 may still carry it out. A gateway answers 5xx while S3 goes on.
 */
async function deleteObjectOnce(bucketName: string, key: string, version?: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: bucketName,
    Key: key,
    IfMatch: version && `"${version}"`,
  });
  command.middlewareStack.add((next) => (args) => next(args), {
    name: 'retryMiddleware', // Replaces that of the client
    step: 'finalizeRequest',
    priority: 'high',
    override: true,
  });

  try {
    await getS3Config().s3Client.send(command);
  } catch (err: unknown) {
    const { name, code, $metadata } = err as StorageFailure;
    const status = $metadata?.httpStatusCode;
    console.warn(`Delete failed for ${JSON.stringify(key)}: ${status ?? code ?? name}`);
    if (status !== undefined && (status < 500 || status === 501)) throw err;
    throw new UnansweredDelete(`It is not known whether "${key}" was removed`);
  }
}

/**
 * Streams into a file. It is opened before the source is requested: a source that fails while
 * nobody listens yet ends the process, and a file that opens late would outlive its removal.
 */
export async function saveStream(
  filePath: string,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
  getSource: () => Promise<Readable>,
): Promise<void> {
  const handle = await fs.open(filePath, 'w');
  try {
    const source = await getSource();
    await pipeline(source, createProgressTransform(onProgress), handle.createWriteStream(), { signal });
    await handle.close(); // Some file systems report a full disk only now
  } catch (err: unknown) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}
