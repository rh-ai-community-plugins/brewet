import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'fs';
import { promises as fs } from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { PassThrough, Readable } from 'stream';
import { getS3Config } from '../../../utils/config';
import {
  isUploadTempFile,
  validateEntryPath,
  validatePath as resolveLocalPath,
} from '../../../utils/localStorage';
import { joinS3Key } from '../../../utils/s3Key';
import { setupSSE, sendSSEEvent, setupKeepAlive } from '../../../utils/sse';
import {
  createProgressTransform,
  multipartSettings,
  S3_MAX_PARTS,
  uploadWithCleanup,
} from '../../../utils/streamHelpers';
import {
  transferQueue,
  TransferExecutor,
  TransferFileJob,
  TransferJobDestination,
  TransferProgress,
} from '../../../utils/transferQueue';
import {
  destinationKey,
  entryKey,
  pathKey,
  PathsBusy,
  StoragePath,
  UnansweredDelete,
  whenPathFree,
  withPaths,
} from '../../../utils/transferPaths';
import { MovedFolders, removeEmptyFolder } from '../../../utils/movedFolders';
import {
  Existing,
  findExisting,
  findFile,
  findSource,
  forgetPath,
  JobWrites,
  removeUnchangedSource,
  removeWritten,
  saveStream,
  StorageFailure,
  StoredFile,
  writeDestination,
} from '../../../utils/transferWrites';
import { validateBucketName } from '../../../utils/validation';

const LARGE_FOLDER_FILE_THRESHOLD = 1000;
const LARGE_FOLDER_SIZE_THRESHOLD = 10 * 1024 * 1024 * 1024; // 10 GB
const MAX_EXPANDED_FILES = 100_000;
const MAX_ITEMS_PER_REQUEST = 1000;

// AWS S3 single-part copy is limited to 5 GB per object
const S3_COPY_SIZE_LIMIT = 5 * 1024 * 1024 * 1024; // 5 GB
// Each part in a multipart copy must be at least 5 MB (except the last); 500 MB is a reasonable default
const MULTIPART_COPY_PART_SIZE = 500 * 1024 * 1024; // 500 MB

interface TransferItem {
  path: string;
  type: 'file' | 'directory';
}

interface TransferRequest {
  source: string;
  destination: string;
  items: TransferItem[];
  conflictResolution?: 'overwrite' | 'skip' | 'rename';
  deleteSource?: boolean;
}

interface ConflictCheckRequest {
  source: string;
  destination: string;
  items: TransferItem[];
}

interface ConflictEntry {
  path: string;
  /** null when the size of the source file could not be read */
  sourceSize: number | null;
  destinationSize: number;
}

function parseTransferPath(transferPath: string): [string, string, string] {
  const colonIdx = transferPath.indexOf(':');
  if (colonIdx === -1) throw new Error(`Invalid transfer path format: ${transferPath}`);

  const type = transferPath.substring(0, colonIdx);
  const rest = transferPath.substring(colonIdx + 1);

  if (type !== 's3' && type !== 'local') {
    throw new Error(`Invalid storage type: ${type}`);
  }

  const slashIdx = rest.indexOf('/');
  if (slashIdx === -1) {
    return [type, rest, ''];
  }
  return [type, rest.substring(0, slashIdx), rest.substring(slashIdx + 1)];
}

type SizeLookup = { size: number; etag?: string } | { error: string; code?: string };

const isMissing = ({ code, $metadata }: StorageFailure) =>
  code === 'ENOENT' || $metadata?.httpStatusCode === 404;

/** A cause worth naming to the user, or undefined when there is nothing plain to say. */
function plainReason(failure: StorageFailure): string | undefined {
  const { name, code, $metadata } = failure;
  const httpStatus = $metadata?.httpStatusCode;
  if (name === 'NoSuchBucket') return 'the bucket was not found';
  if (isMissing(failure)) return 'the file was not found';
  if (code === 'EISDIR') return 'it is a folder, or a link to one';
  if (code === 'EACCES' || name === 'PermissionError' || httpStatus === 403) return 'access was denied';
  if (code === 'ENOTEMPTY') return 'the folder is not empty';
  if (code === 'ECONNRESET') return 'the connection was interrupted';
  if (name === 'ProtectedPathError') return 'it is, or contains, a storage location';
  return undefined;
}

/** A folder that cannot be listed enters the job as one failed file, so that the others go through. */
function unreadableFolder(sourcePath: string, destinationPath: string, err: unknown): TransferFileJob {
  const failure = err as StorageFailure;
  const cause = failure.code ?? failure.$metadata?.httpStatusCode ?? failure.name;
  console.warn(`Listing failed for ${JSON.stringify(sourcePath)}: ${cause}`);

  const reason = isMissing(failure) ? 'it was not found' : plainReason(failure) ?? 'it could not be read';
  return {
    sourcePath,
    destinationPath,
    size: 0,
    status: 'failed',
    loaded: 0,
    error: `Folder "${sourcePath}" was not transferred: ${reason}`,
    isFolderMarker: true,
  };
}

/** Turns a failed size lookup into a message that is safe to show; the cause is only logged. */
function failedLookup(filePath: string, err?: unknown): SizeLookup {
  const failure = (err ?? {}) as StorageFailure;
  const { name, code, $metadata } = failure;
  const cause =
    err === undefined ? 'no size in the response' : code ?? $metadata?.httpStatusCode ?? name;
  console.warn(`Size lookup failed for ${JSON.stringify(filePath)}: ${cause}`);

  const reason = plainReason(failure) ?? 'its size could not be read';
  return { error: `"${filePath}" was not transferred: ${reason}`, code };
}

const LOCAL_PATH_ERRORS = ['PermissionError', 'StorageError', 'SecurityError', 'NotFoundError', 'ProtectedPathError'];

/**
 * Gives every error the name of the file. Local storage errors hold absolute paths: they are only
 * logged, and the user gets a plain message instead.
 */
export function withPlainErrors(executor: TransferExecutor): TransferExecutor {
  return async (file, signal, onProgress) => {
    try {
      await executor(file, signal, onProgress);
    } catch (err: unknown) {
      const failure = err as StorageFailure;
      const isLocal = failure.path !== undefined || LOCAL_PATH_ERRORS.includes(failure.name ?? '');
      const isNamed = !isLocal && failure.message?.startsWith(`"${file.sourcePath}" `);
      if ((signal.aborted && !file.sourceRemoval) || err instanceof PathsBusy || isNamed) throw err;

      console.warn(`Transfer failed for ${JSON.stringify(file.sourcePath)}: ${JSON.stringify(failure.message)}`);
      const reason =
        plainReason(failure) ??
        // The SDK's text for an answer without one
        ((!isLocal && failure.message !== 'UnknownError' && failure.message) ||
          `storage error (${failure.code ?? failure.name})`);
      // Only the removal of the source, after the copy, uses these
      const outcome =
        failure.syscall === 'unlink' || failure.syscall === 'rmdir' || failure.name === 'ProtectedPathError'
          ? 'was copied, but its source could not be removed'
          : 'was not transferred';
      throw new Error(`"${file.sourcePath}" ${outcome}: ${reason}`);
    }
  };
}

async function lookupS3Size(bucketName: string, key: string): Promise<SizeLookup> {
  try {
    const { s3Client } = getS3Config();
    const head = await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return head.ContentLength === undefined
      ? failedLookup(key)
      : { size: head.ContentLength, etag: head.ETag };
  } catch (err: unknown) {
    return failedLookup(key, err);
  }
}

async function lookupLocalSize(locationId: string, relativePath: string): Promise<SizeLookup> {
  try {
    const stats = await fs.stat(await resolveLocalPath(locationId, relativePath));
    // The listing shows a link to a folder like a file
    if (stats.isDirectory()) return failedLookup(relativePath, { code: 'EISDIR' });
    return { size: stats.size };
  } catch (err: unknown) {
    return failedLookup(relativePath, err);
  }
}

/** A file whose size is unknown enters the job as already failed, so the queue never runs it. */
function createFileJob(
  sourcePath: string,
  destinationPath: string,
  lookup: SizeLookup,
): TransferFileJob {
  const job: TransferFileJob = { sourcePath, destinationPath, size: 0, status: 'pending', loaded: 0 };
  return 'error' in lookup
    ? { ...job, status: 'failed', error: lookup.error }
    : { ...job, size: lookup.size };
}

/** A transfer that is refused as a whole, with a message for the user */
class RefusedTransfer extends Error {}

/** Refuses a transfer that gets too big, before all of it is listed. */
function limitFiles(count: number): void {
  if (count > MAX_EXPANDED_FILES) {
    throw new RefusedTransfer(
      `One transfer can hold up to ${MAX_EXPANDED_FILES.toLocaleString('en-US')} files. Select fewer files or folders.`,
    );
  }
}

/** Lists what is under a prefix in pages, so that what was listed before a failure is not lost. */
async function* listS3DirectoryRecursive(
  bucketName: string,
  prefix: string,
): AsyncGenerator<{ key: string; lookup: SizeLookup }> {
  const { s3Client } = getS3Config();
  let token: string | undefined;

  do {
    const response = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: prefix,
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const obj of response.Contents ?? []) {
      if (!obj.Key) continue;
      yield {
        key: obj.Key,
        lookup: obj.Size === undefined ? failedLookup(obj.Key) : { size: obj.Size },
      };
    }
    token = response.NextContinuationToken;
  } while (token);
}

/** Stands for an empty folder. The marker of an S3 folder is an empty object, that of a local one is the folder. */
function folderMarker(sourcePath: string, folder: string, destType: string): TransferFileJob {
  return {
    sourcePath,
    destinationPath: destType === 's3' ? joinS3Key(folder, '.s3keep') : folder,
    size: 0,
    status: 'pending',
    loaded: 0,
    isFolderMarker: true,
  };
}

/** What a selected folder holds */
interface ExpandedFolder {
  files: TransferFileJob[];
  /** Empty S3 objects that stand for a folder with other content. They are not transferred. */
  extraMarkers?: string[];
}

/** @param others - Number of files that the transfer has already */
async function expandS3Folder(
  bucketName: string,
  prefix: string,
  destination: string,
  destType: string,
  others: number,
): Promise<ExpandedFolder> {
  const files: TransferFileJob[] = [];
  const markers: TransferFileJob[] = [];
  /** Folders that have more than a marker */
  const used = new Set<string>();
  const folderOf = (key: string) => key.slice(0, key.lastIndexOf('/'));

  try {
    for await (const { key, lookup } of listS3DirectoryRecursive(bucketName, prefix)) {
      const relPath = key.substring(prefix.length);
      const target = joinS3Key(destination, relPath);
      const isEmpty = 'size' in lookup && lookup.size === 0;

      if (isEmpty && path.posix.basename(key) === '.s3keep' && !key.endsWith('/')) {
        markers.push(folderMarker(key, path.posix.dirname(target), destType));
      } else if (isEmpty && !relPath) {
        markers.push(folderMarker(key, destination, destType));
      } else if (relPath) {
        if (destType === 'local' && key.endsWith('/')) {
          files.push(
            isEmpty
              ? folderMarker(key, target.replace(/\/$/, ''), destType)
              : createFileJob(key, target, { error: `"${key}" was not transferred: a PVC cannot hold a file with this name` }),
          );
        } else {
          files.push(createFileJob(key, target, lookup));
        }
        for (let folder = folderOf(key); folder.length >= prefix.length - 1 && !used.has(folder); folder = folderOf(folder)) {
          used.add(folder);
        }
      }
      limitFiles(others + files.length + markers.length);
    }
    // A folder of S3 exists only as long as there is something in it
    if (files.length + markers.length === 0) throw Object.assign(new Error('Nothing listed'), { code: 'ENOENT' });
  } catch (err: unknown) {
    if (err instanceof RefusedTransfer) throw err;
    return { files: [...files, unreadableFolder(prefix, destination, err)] };
  }

  const isExtra = (marker: TransferFileJob) => used.has(folderOf(marker.sourcePath));
  return {
    files: [...files, ...markers.filter((marker) => !isExtra(marker))],
    extraMarkers: markers.filter(isExtra).map((marker) => marker.sourcePath),
  };
}

/** @param others - Number of files that the transfer has already */
async function expandLocalFolder(
  locationId: string,
  folder: string,
  destination: string,
  destType: string,
  others: number,
): Promise<ExpandedFolder> {
  const files: TransferFileJob[] = [];

  async function recurse(current: string, currentDestination: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(await resolveLocalPath(locationId, current || '.'), { withFileTypes: true });
    } catch (err: unknown) {
      files.push(unreadableFolder(`${current}/`, currentDestination, err));
      return;
    }
    if (entries.length === 0) files.push(folderMarker(`${current}/`, currentDestination, destType));

    for (const entry of entries) {
      const child = path.join(current, entry.name);
      const childDestination = path.posix.join(currentDestination, entry.name);

      if (entry.isDirectory()) {
        await recurse(child, childDestination);
      } else if (entry.isFile() && !isUploadTempFile(entry.name)) {
        files.push(createFileJob(child, childDestination, await lookupLocalSize(locationId, child)));
      }
      limitFiles(others + files.length);
    }
  }

  await recurse(folder, destination);
  return { files: files.length > 0 ? files : [folderMarker(`${folder}/`, destination, destType)] };
}

/** A folder without a slash at the end; empty for the root. On S3, `//` and `.` are part of the name. */
const folderPath = (type: string, p: string) =>
  type === 's3' ? p.replace(/\/$/, '') : path.posix.normalize(p).replace(/^\.?\/?$|\/$/, '');

/** Whether a folder would end up below itself, also through a link or another storage location. */
async function isInsideItself(folder: StoragePath, result: StoragePath): Promise<boolean> {
  if (folder.type !== result.type) return false;
  if (folder.type === 's3') {
    const prefix = folder.path && `${folder.path}/`;
    return (
      folder.locationId === result.locationId &&
      result.path !== folder.path &&
      result.path.startsWith(prefix)
    );
  }

  const stat = (p: string) =>
    fs.stat(p, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
  const source = await stat(await resolveLocalPath(folder.locationId, folder.path));
  let current = await resolveLocalPath(result.locationId, result.path);
  while (source && current !== path.dirname(current)) {
    current = path.dirname(current);
    const parent = await stat(current);
    if (parent?.dev === source.dev && parent.ino === source.ino) return true;
  }
  return false;
}

/** Moving a folder removes the files in it. In a folder reached through a link, those are the originals. */
async function findLinkedFolder(
  locationId: string,
  sourcePath: string,
  items: TransferItem[],
): Promise<string | undefined> {
  for (const item of items) {
    if (item.type !== 'directory') continue;
    const entryPath = await validateEntryPath(locationId, path.posix.join(sourcePath, item.path));
    const stats = await fs.lstat(entryPath).catch(() => undefined);
    if (stats?.isSymbolicLink()) return item.path;
  }
  return undefined;
}

async function expandItemsToFiles(
  source: StoragePath,
  destination: StoragePath,
  items: TransferItem[],
  movedFolders?: MovedFolders,
): Promise<TransferFileJob[]> {
  if (items.length > MAX_ITEMS_PER_REQUEST) {
    throw new Error(`Too many items: ${items.length} exceeds limit of ${MAX_ITEMS_PER_REQUEST}`);
  }

  const files: TransferFileJob[] = [];

  for (const item of items) {
    const joinSource = source.type === 's3' ? joinS3Key : path.posix.join;
    const itemPath = source.path ? joinSource(source.path, item.path) : item.path;

    if (item.type === 'directory') {
      const folder = folderPath(source.type, itemPath);
      const joinResult = destination.type === 's3' ? joinS3Key : path.posix.join;
      const result = folderPath(destination.type, joinResult(destination.path, item.path));
      try {
        if (await isInsideItself({ ...source, path: folder }, { ...destination, path: result })) {
          throw new RefusedTransfer(`"${item.path}" cannot be moved or copied into itself or one of its subfolders`);
        }
      } catch (err: unknown) {
        if (err instanceof RefusedTransfer) throw err;
        files.push(unreadableFolder(`${folder}/`, item.path, err));
        continue;
      }

      const expanded =
        source.type === 's3'
          ? await expandS3Folder(
              source.locationId,
              itemPath.endsWith('/') ? itemPath : `${itemPath}/`,
              item.path,
              destination.type,
              files.length,
            )
          : await expandLocalFolder(source.locationId, folder, item.path, destination.type, files.length);
      for (const file of expanded.files) files.push(file);
      movedFolders?.add(folder, expanded.files.map((file) => file.sourcePath), expanded.extraMarkers);
    } else {
      const lookup =
        source.type === 's3'
          ? await lookupS3Size(source.locationId, itemPath)
          : await lookupLocalSize(source.locationId, itemPath);
      files.push(createFileJob(itemPath, item.path, lookup));
      limitFiles(files.length);
    }
  }

  if (destination.type === 'local') {
    // An S3 key may hold "..", which on a PVC would lead to another folder
    for (const file of files) {
      if (file.status === 'failed' || !file.destinationPath.split('/').includes('..')) continue;
      file.status = 'failed';
      file.error = `"${file.sourcePath}" was not transferred: a name with ".." cannot be used on a PVC`;
    }
  }

  return files;
}

async function retryNetworkOperation<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  maxRetries = 3,
): Promise<T> {
  const retryableCodes = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      if (signal.aborted) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !retryableCodes.includes(code) || attempt === maxRetries) {
        throw err;
      }
      const delay = Math.pow(2, attempt) * 1000;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('Cancelled'));
        }, { once: true });
      });
    }
  }
  throw new Error('Retries exhausted');
}

function sourceChangedMessage(file: TransferFileJob): string {
  return `"${file.sourcePath}" was not transferred: the file changed during the transfer`;
}

async function transferS3ToS3(
  file: TransferFileJob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
  sourceBucket: string,
  destBucket: string,
  destKey: string,
): Promise<string | undefined> {
  const { s3Client } = getS3Config();

  return retryNetworkOperation(async () => {
    if (signal.aborted) throw new Error('Cancelled');

    if (file.size <= S3_COPY_SIZE_LIMIT) {
      // Zero-byte objects are copied too: one that got content since the size lookup keeps it
      const copied = await s3Client.send(
        new CopyObjectCommand({
          Bucket: destBucket,
          Key: destKey,
          CopySource: `${sourceBucket}/${encodeURIComponent(file.sourcePath).replace(/%2F/g, '/')}`,
        }),
      );
      onProgress(file.size);
      return copied?.CopyObjectResult?.ETag;
    } else {
      // Multipart copy for objects > 5 GB (AWS single-part copy limit).
      // The byte ranges come from the size lookup, so the source must not change until the last part.
      const lookupSource = async () => {
        const lookup = await lookupS3Size(sourceBucket, file.sourcePath);
        // The code lets retryNetworkOperation recognize network errors
        if ('error' in lookup) throw Object.assign(new Error(lookup.error), { code: lookup.code });
        return lookup;
      };
      const before = await lookupSource();
      if (before.size !== file.size) throw new Error(sourceChangedMessage(file));

      const createResponse = await s3Client.send(
        new CreateMultipartUploadCommand({
          Bucket: destBucket,
          Key: destKey,
        }),
      );
      const uploadId = createResponse.UploadId!;

      const partSize = Math.max(MULTIPART_COPY_PART_SIZE, Math.ceil(file.size / S3_MAX_PARTS));
      const parts: { PartNumber: number; ETag: string }[] = [];
      let offset = 0;
      let partNumber = 1;

      try {
        while (offset < file.size) {
          if (signal.aborted) throw new Error('Cancelled');

          const end = Math.min(offset + partSize - 1, file.size - 1);

          const partResponse = await s3Client.send(
            new UploadPartCopyCommand({
              Bucket: destBucket,
              Key: destKey,
              CopySource: `${sourceBucket}/${encodeURIComponent(file.sourcePath).replace(/%2F/g, '/')}`,
              CopySourceRange: `bytes=${offset}-${end}`,
              UploadId: uploadId,
              PartNumber: partNumber,
            }),
          );

          parts.push({
            PartNumber: partNumber,
            ETag: partResponse.CopyPartResult!.ETag!,
          });

          onProgress(end - offset + 1);

          offset = end + 1;
          partNumber++;
        }

        const after = await lookupSource();
        if (after.size !== file.size || after.etag !== before.etag) {
          throw new Error(sourceChangedMessage(file));
        }

        const completed = await s3Client.send(
          new CompleteMultipartUploadCommand({
            Bucket: destBucket,
            Key: destKey,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
          }),
        );
        return completed?.ETag;
      } catch (err: unknown) {
        // Best-effort abort to clean up the incomplete multipart upload on S3
        await s3Client
          .send(new AbortMultipartUploadCommand({ Bucket: destBucket, Key: destKey, UploadId: uploadId }))
          .catch(() => {});
        throw err;
      }
    }
  }, signal);
}

async function transferS3ToLocal(
  file: TransferFileJob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
  sourceBucket: string,
  destAbsolute: string,
): Promise<void> {
  const { s3Client } = getS3Config();

  await retryNetworkOperation(async () => {
    if (signal.aborted) throw new Error('Cancelled');

    await saveStream(destAbsolute, signal, onProgress, async () => {
      const response = await s3Client.send(
        new GetObjectCommand({ Bucket: sourceBucket, Key: file.sourcePath }),
      );
      return response.Body as Readable;
    });
  }, signal);
}

async function transferLocalToS3(
  file: TransferFileJob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
  sourceLocationId: string,
  destBucket: string,
  destKey: string,
): Promise<string | undefined> {
  const { s3Client } = getS3Config();
  const sourceAbsolute = await resolveLocalPath(sourceLocationId, file.sourcePath);

  return retryNetworkOperation(async () => {
    if (signal.aborted) throw new Error('Cancelled');

    const readStream = createReadStream(sourceAbsolute);
    const progressTransform = createProgressTransform(onProgress);
    const passThrough = new PassThrough();

    const pipelinePromise = pipeline(readStream, progressTransform, passThrough, { signal });

    const upload = new Upload({
      client: s3Client,
      ...multipartSettings(file.size),
      leavePartsOnError: false,
      params: { Bucket: destBucket, Key: destKey, Body: passThrough },
    });

    const [, etag] = await Promise.all([pipelinePromise, uploadWithCleanup(upload)]);
    return etag;
  }, signal);
}

async function transferLocalToLocal(
  file: TransferFileJob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
  sourceLocationId: string,
  destAbsolute: string,
): Promise<void> {
  const sourceAbsolute = await resolveLocalPath(sourceLocationId, file.sourcePath);
  await saveStream(destAbsolute, signal, onProgress, async () => createReadStream(sourceAbsolute));
}

function destinationOf(dest: TransferJobDestination, file: TransferFileJob): StoragePath {
  const join = dest.type === 's3' ? joinS3Key : path.join;
  return {
    type: dest.type,
    locationId: dest.locationId,
    path: dest.basePath ? join(dest.basePath, file.destinationPath) : file.destinationPath,
  };
}

/** Whether two names lead to the same local file: a hard link, or a file system that ignores case. */
async function isSameLocalFile(a: StoragePath, b: StoragePath): Promise<boolean> {
  const [first, second] = await Promise.all(
    [a, b].map(async (file) => {
      try {
        return await fs.stat(await resolveLocalPath(file.locationId, file.path), { bigint: true });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    }),
  );
  return !!first && !!second && first.dev === second.dev && first.ino === second.ino;
}

/** Says that a file was copied, but that the delete of its source did not work, or that this is not known. */
function describeDeleteFailure(key: string, err: unknown): unknown {
  if (err instanceof UnansweredDelete) {
    return new UnansweredDelete(`"${key}" was copied, but it is not known whether its source was removed`);
  }
  const failure = err as StorageFailure;
  if (!failure.$metadata) return err;
  const reason = plainReason(failure) ?? `storage error (${failure.name ?? failure.$metadata.httpStatusCode})`;
  return new Error(`"${key}" was copied, but its source could not be removed: ${reason}`);
}

export default async (fastify: FastifyInstance): Promise<void> => {
  // Initiate a transfer
  fastify.post('/', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as TransferRequest;

    if (!body?.source || !body?.destination || !body?.items?.length) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'source, destination, and items are required',
      });
    }

    let sourceType: string, sourceLocationId: string, sourcePath: string;
    let destType: string, destLocationId: string, destPath: string;

    try {
      [sourceType, sourceLocationId, sourcePath] = parseTransferPath(body.source);
      [destType, destLocationId, destPath] = parseTransferPath(body.destination);
    } catch (err: unknown) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: err instanceof Error ? err.message : 'Invalid transfer path',
      });
    }

    if (sourceType === 's3') {
      const err = validateBucketName(sourceLocationId);
      if (err) return reply.code(400).send({ error: 'InvalidBucketName', message: err });
    }
    if (destType === 's3') {
      const err = validateBucketName(destLocationId);
      if (err) return reply.code(400).send({ error: 'InvalidBucketName', message: err });
    }

    const movedFolders = new MovedFolders(sourceType as 's3' | 'local', sourceLocationId);
    let files: TransferFileJob[];
    try {
      if (body.deleteSource && sourceType === 'local') {
        const linkedFolder = await findLinkedFolder(sourceLocationId, sourcePath, body.items);
        if (linkedFolder !== undefined) {
          throw new RefusedTransfer(`"${linkedFolder}" is a link to a folder: it can be copied, but not moved`);
        }
      }
      files = await expandItemsToFiles(
        { type: sourceType as 's3' | 'local', locationId: sourceLocationId, path: sourcePath },
        { type: destType as 's3' | 'local', locationId: destLocationId, path: destPath },
        body.items,
        movedFolders,
      );
    } catch (err: unknown) {
      if (err instanceof RefusedTransfer) {
        return reply.code(400).send({ error: 'Bad Request', message: err.message });
      }
      return reply.code(500).send({
        error: 'Expansion Error',
        message: err instanceof Error ? err.message : 'Failed to expand transfer items',
      });
    }

    if (files.length === 0) {
      return reply.code(400).send({
        error: 'Empty Transfer',
        message: 'No files to transfer',
      });
    }

    const conflictResolution = body.conflictResolution || 'overwrite';

    const destination: TransferJobDestination = {
      type: destType as 's3' | 'local',
      locationId: destLocationId,
      basePath: destPath,
    };

    const sourceOf = (file: TransferFileJob): StoragePath => ({
      type: sourceType as 's3' | 'local',
      locationId: sourceLocationId,
      path: file.sourcePath,
    });

    /** The keys of all files that this job reads. Only computed if a file has to be replaced. */
    let sourceKeys: Promise<Set<string | undefined>> | undefined;
    const getSourceKeys = () =>
      (sourceKeys ??= Promise.all(
        files.map((file) =>
          transferQueue.getMetadataLimiter()(() => pathKey(sourceOf(file)).catch(() => undefined)),
        ),
      ).then((keys) => new Set(keys)));

    const writes = new JobWrites();

    const executor: TransferExecutor = async (file, signal, onProgress) => {
      const originalDestination = file.destinationPath;
      const target = await destinationKey(destinationOf(destination, file));
      const sourceKey = await pathKey(sourceOf(file));

      try {
        await withPaths(body.deleteSource ? [sourceKey, target] : [target], async (alsoLock) => {
          // Another transfer may have removed a link just before the paths were taken
          if (
            (await pathKey(destinationOf(destination, file))) !== target ||
            (await pathKey(sourceOf(file))) !== sourceKey
          ) {
            throw new PathsBusy(Promise.resolve());
          }
          await transferFile(file, signal, onProgress, sourceKey, target, alsoLock);
        });
      } catch (err: unknown) {
        if (err instanceof PathsBusy) file.destinationPath = originalDestination;
        throw err;
      }
    };

    const transferFile = async (
      file: TransferFileJob,
      signal: AbortSignal,
      onProgress: (loaded: number) => void,
      sourceKey: string,
      target: string,
      alsoLock: (key: string) => void,
    ): Promise<void> => {
      let place = destinationOf(destination, file);
      let key = target;
      const notTransferred = (reason: string) =>
        new Error(`"${file.sourcePath}" was not transferred: ${reason}`);

      const ontoItself =
        sourceKey === key ||
        (sourceType === 'local' && destType === 'local' && (await isSameLocalFile(sourceOf(file), place)));

      const mayReplace = conflictResolution === 'overwrite' && !file.isFolderMarker;
      const lookUp = async (): Promise<Existing> => {
        if (mayReplace) return findExisting(place);
        try {
          return await findFile(place);
        } catch (err: unknown) {
          const reason = plainReason(err as StorageFailure);
          throw notTransferred(
            `Brewet could not check whether it already exists at the destination${reason ? ` (${reason})` : ''}`,
          );
        }
      };
      let existing = await lookUp();
      const source = body.deleteSource
        ? await retryNetworkOperation(() => findSource(sourceOf(file)), signal).catch(() => undefined)
        : undefined;

      if (file.isFolderMarker) {
        if (ontoItself) {
          file.result = 'skipped';
          return;
        }
      } else if (ontoItself && conflictResolution === 'overwrite') {
        throw notTransferred('source and destination are the same file');
      } else if ((ontoItself || existing) && conflictResolution === 'skip') {
        file.result = 'skipped';
        onProgress(file.size);
        return;
      } else if ((ontoItself || existing) && conflictResolution === 'rename') {
        const ext = path.extname(file.destinationPath);
        const base = file.destinationPath.substring(0, file.destinationPath.length - ext.length);
        for (let suffix = Date.now(); existing || key === target; suffix++) {
          file.destinationPath = `${base}_${suffix}${ext}`;
          place = destinationOf(destination, file);
          key = await destinationKey(place);
          alsoLock(key);
          existing = await lookUp();
        }
      } else if (existing && sourceType === destType && (await getSourceKeys()).has(key)) {
        throw notTransferred(`it would replace "${file.destinationPath}", which is part of the same transfer`);
      }

      if (file.isFolderMarker && destType === 'local') {
        if (signal.aborted) throw new Error('Cancelled');
        // Not noted as a result: cleanup leaves empty folders alone
        await fs.mkdir(await resolveLocalPath(destLocationId, place.path), { recursive: true });
      } else if (!file.isFolderMarker || !existing) {
        await writeDestination(file, place, key, signal, { existing, mayReplace, writes }, async (tempPath) => {
          if (file.isFolderMarker) {
            const { s3Client } = getS3Config();
            const command = new PutObjectCommand({ Bucket: destLocationId, Key: place.path, Body: Buffer.alloc(0) });
            return (await s3Client.send(command))?.ETag;
          }
          if (sourceType === 's3') {
            return destType === 's3'
              ? transferS3ToS3(file, signal, onProgress, sourceLocationId, destLocationId, place.path)
              : transferS3ToLocal(file, signal, onProgress, sourceLocationId, tempPath);
          }
          return destType === 's3'
            ? transferLocalToS3(file, signal, onProgress, sourceLocationId, destLocationId, place.path)
            : transferLocalToLocal(file, signal, onProgress, sourceLocationId, tempPath);
        });
        // The name was taken during the transfer
        if (file.result === 'skipped') {
          if (conflictResolution === 'skip') return;
          file.result = undefined;
          throw notTransferred(`"${file.destinationPath}" has appeared at the destination`);
        }
      }

      if (body.deleteSource) {
        const removedKey = await entryKey(sourceOf(file));
        await removeSource(file, source, signal);
        forgetPath(removedKey);
        await movedFolders.moved(file.sourcePath, signal);
      }
    };

    const removeSource = async (
      file: TransferFileJob,
      before: StoredFile | undefined,
      signal: AbortSignal,
    ): Promise<void> => {
      // Runs right before the delete: a cancelled job must not start to remove another source, since
      // its cleanup may already have run
      const start = () => {
        if (signal.aborted) throw new Error('Cancelled');
        file.sourceRemoval = 'started'; // From now on the destination may be the only copy
      };

      try {
        if (file.isFolderMarker && sourceType === 'local') {
          await removeEmptyFolder(sourceLocationId, file.sourcePath, start);
        } else {
          const outcome = await removeUnchangedSource(sourceOf(file), before, start);
          if (outcome !== 'removed') {
            file.sourceRemoval = 'failed'; // Keeps the copy too, which may be the only one of that version
            throw new Error(
              outcome === 'changed'
                ? `"${file.sourcePath}" was copied, but the source changed meanwhile and was kept`
                : `"${file.sourcePath}" was copied, but its source was kept, because Brewet could not check whether it changed meanwhile`,
            );
          }
        }
        file.sourceRemoval = 'done';
      } catch (err: unknown) {
        if (file.sourceRemoval) file.sourceRemoval = 'failed';
        throw sourceType === 's3' && file.sourceRemoval ? describeDeleteFailure(file.sourcePath, err) : err;
      }
    };

    const transferType =
      sourceType === 's3' && destType === 's3' ? 'cross-storage' as const :
      sourceType === 's3' && destType === 'local' ? 's3-download' as const :
      sourceType === 'local' && destType === 's3' ? 's3-upload' as const :
      'local-upload' as const;

    const jobId = transferQueue.queueJob(
      transferType,
      files,
      withPlainErrors(executor),
      destination,
    );

    return reply.send({
      jobId,
      sseUrl: `/api/transfer/progress/${jobId}`,
      fileCount: files.length,
      totalSize: files.reduce((sum, f) => sum + f.size, 0),
    });
  });

  // SSE progress endpoint
  fastify.get('/progress/:jobId', async (req: FastifyRequest, reply: FastifyReply) => {
    const { jobId } = req.params as { jobId: string };
    const job = transferQueue.getJob(jobId);

    if (!job) {
      return reply.code(404).send({ error: 'Not Found', message: 'Transfer job not found' });
    }

    setupSSE(reply);
    const stopKeepAlive = setupKeepAlive(reply.raw);

    const isTerminal = (status: string) =>
      status === 'completed' || status === 'failed' || status === 'cancelled';

    let ended = false;
    const endResponse = () => {
      if (ended) return;
      ended = true;
      cleanup();
      reply.raw.end();
    };

    const onProgress = (data: TransferProgress) => {
      if (data.jobId !== jobId) return;
      sendSSEEvent(reply.raw, 'progress', data);

      if (isTerminal(data.status)) {
        endResponse();
      }
    };

    const cleanup = () => {
      transferQueue.removeListener('progress', onProgress);
      stopKeepAlive();
    };

    // Attach listener BEFORE checking status to avoid missing terminal events
    transferQueue.on('progress', onProgress);
    req.raw.on('close', () => {
      cleanup();
      ended = true;
    });

    const progress = transferQueue.getProgress(jobId);
    if (progress) {
      sendSSEEvent(reply.raw, 'progress', progress);
      if (isTerminal(progress.status)) {
        endResponse();
        return;
      }
    }

    // Prevent Fastify from ending the response
    await new Promise<void>((resolve) => {
      req.raw.on('close', resolve);
    });
  });

  // Get job details
  fastify.get('/:jobId', async (req: FastifyRequest, reply: FastifyReply) => {
    const { jobId } = req.params as { jobId: string };
    const progress = transferQueue.getProgress(jobId);

    if (!progress) {
      return reply.code(404).send({ error: 'Not Found', message: 'Transfer job not found' });
    }

    return progress;
  });

  // Cancel a transfer
  fastify.delete('/:jobId', async (req: FastifyRequest, reply: FastifyReply) => {
    const { jobId } = req.params as { jobId: string };
    const cancelled = transferQueue.cancelJob(jobId);

    if (!cancelled) {
      return reply.code(404).send({
        error: 'Not Found',
        message: 'Transfer job not found or already completed',
      });
    }

    return { cancelled: true, jobId };
  });

  // Cleanup destination files for a cancelled or failed job.
  fastify.post('/:jobId/cleanup', async (req: FastifyRequest, reply: FastifyReply) => {
    const { jobId } = req.params as { jobId: string };
    const job = transferQueue.getJob(jobId);

    if (!job) {
      return reply.code(404).send({ error: 'Not Found', message: 'Transfer job not found' });
    }

    if (job.status !== 'cancelled' && job.status !== 'failed') {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Cleanup is only available for cancelled or failed jobs',
      });
    }

    if (!job.destination) {
      return reply.code(501).send({
        error: 'Not Implemented',
        message: 'This job was created without destination tracking; cleanup is unavailable',
      });
    }

    const destination = job.destination;

    let deleted = 0;
    let errors = 0;
    /** Moved files, whose destination may be the only copy */
    let kept = 0;
    /** Files that have replaced an earlier version */
    let replaced = 0;
    /** Files that were not moved, but may still have a copy at the destination */
    let remaining = 0;

    const cleanFile = async (file: TransferFileJob, target: StoragePath, key: string): Promise<void> => {
      if (file.sourceRemoval) kept++;
      else if (file.result === 'replaced') replaced++;
      else if (file.result === 'added') {
        const outcome = await removeWritten(file, target, key);
        if (outcome === 'deleted') deleted++;
        if (outcome === 'remaining') remaining++;
      }
    };

    /**
     * Waits for a copy or a source delete that is still settling. After a cancel, a file may still get
     * another name, but nothing is written there.
     */
    const cleanWhenSettled = async (file: TransferFileJob): Promise<void> => {
      const target = destinationOf(destination, file);
      const key = await limit(() => pathKey(target));
      await whenPathFree(key, () => limit(() => cleanFile(file, target, key)));
    };

    // Side by side, so that a slow file does not hold up the others
    const limit = transferQueue.getMetadataLimiter();
    await Promise.all(
      job.files.map(async (file) => {
        // Nothing left to wait for, not even the pause after an unanswered delete
        if (file.sourceRemoval === 'done' || file.sourceRemoval === 'failed') {
          kept++;
          return;
        }
        try {
          await cleanWhenSettled(file);
        } catch (err: unknown) {
          if (file.result !== 'added') return;
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            file.result = undefined;
            return;
          }
          fastify.log.warn({ err, path: file.destinationPath }, 'Failed to clean up a destination file');
          errors++;
          remaining++;
        }
      }),
    );

    return { cleaned: deleted, errors, kept, replaced, remaining, jobId };
  });

  // Check for conflicts before transfer
  fastify.post('/check-conflicts', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as ConflictCheckRequest;

    if (!body?.source || !body?.destination || !body?.items?.length) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'source, destination, and items are required',
      });
    }

    let sourceType: string, sourceLocationId: string, sourcePath: string;
    let destType: string, destLocationId: string, destPath: string;

    try {
      [sourceType, sourceLocationId, sourcePath] = parseTransferPath(body.source);
      [destType, destLocationId, destPath] = parseTransferPath(body.destination);
    } catch (err: unknown) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: err instanceof Error ? err.message : 'Invalid transfer path',
      });
    }

    let files: TransferFileJob[];
    try {
      files = await expandItemsToFiles(
        { type: sourceType as 's3' | 'local', locationId: sourceLocationId, path: sourcePath },
        { type: destType as 's3' | 'local', locationId: destLocationId, path: destPath },
        body.items,
      );
    } catch (err: unknown) {
      if (err instanceof RefusedTransfer) {
        return reply.code(400).send({ error: 'Bad Request', message: err.message });
      }
      return reply.code(500).send({
        error: 'Expansion Error',
        message: err instanceof Error ? err.message : 'Failed to expand items',
      });
    }

    const conflicts: ConflictEntry[] = [];
    const nonConflicting: string[] = [];
    /** Files for which the destination did not say whether they exist */
    const unchecked: string[] = [];
    let warning: string | undefined;

    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    if (files.length > LARGE_FOLDER_FILE_THRESHOLD) {
      warning = `Transfer contains ${files.length} files (>${LARGE_FOLDER_FILE_THRESHOLD}). This may take a while.`;
    } else if (totalSize > LARGE_FOLDER_SIZE_THRESHOLD) {
      const sizeGB = (totalSize / (1024 * 1024 * 1024)).toFixed(1);
      warning = `Transfer size is ${sizeGB} GB (>10 GB). This may take a while.`;
    }

    const destination: TransferJobDestination = {
      type: destType as 's3' | 'local',
      locationId: destLocationId,
      basePath: destPath,
    };
    for (const file of files) {
      // Markers never replace anything
      if (file.isFolderMarker) continue;

      const existing = await findExisting(destinationOf(destination, file));
      if (existing === 'unknown') {
        unchecked.push(file.destinationPath);
      } else if (existing) {
        conflicts.push({
          path: file.destinationPath,
          sourceSize: file.status === 'failed' ? null : file.size,
          destinationSize: existing.size,
        });
      } else {
        nonConflicting.push(file.destinationPath);
      }
    }

    return { conflicts, nonConflicting, unchecked: unchecked.length > 0 ? unchecked : undefined, warning };
  });
};
