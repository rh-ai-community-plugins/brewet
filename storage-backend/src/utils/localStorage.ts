import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { getLocalStoragePaths, getMaxFileSizeBytes } from './config';

const READ_CHUNK_BYTES = 64 * 1024;
const NOT_REGULAR = 'This is not a regular file.';

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size?: number;
  modified?: string;
  target?: string;
}

export interface StorageLocation {
  id: string;
  name: string;
  path: string;
  type: 'local';
  available: boolean;
}

export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityError';
  }
}

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

const UPLOAD_TEMP_NAME = /^\.brewet-upload-[0-9a-f-]{36}\.tmp$/;
const UPLOAD_STALE_MS = 60 * 60 * 1000;

/**
 * A unique temporary path next to the destination, so that the file can get its name without being
 * copied. Its length does not depend on the name, which may be as long as the filesystem allows.
 */
export const uploadTempPath = (filePath: string): string =>
  path.join(path.dirname(filePath), `.brewet-upload-${randomUUID()}.tmp`);

/** Whether a name is that of an upload in progress, or of one that a crash left behind */
export const isUploadTempFile = (name: string): boolean => UPLOAD_TEMP_NAME.test(name);

/**
 * Whether a file is an upload in progress, which listings leave out. One that nothing has written
 * to for an hour was left behind by a crash: it is listed, so that the user can delete it.
 */
const isUploadInProgress = (name: string, modified: Date): boolean =>
  isUploadTempFile(name) && Date.now() - modified.getTime() < UPLOAD_STALE_MS;

/**
 * Gives a completely written temporary file its final name, never replacing what is there.
 * The caller removes the temporary path afterwards.
 *
 * @returns false if something already has that name
 */
export async function publishNewFile(tempPath: string, filePath: string): Promise<boolean> {
  const unlessTaken = async (create: () => Promise<void>): Promise<boolean> => {
    try {
      await create();
      return true;
    } catch (error: any) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  };

  try {
    // Unlike rename, link fails if the destination exists
    return await unlessTaken(() => fs.link(tempPath, filePath));
  } catch {
    // Not every filesystem has hard links. Take the name with an exclusive create, which only one
    // of two uploads can do, then rename onto the empty file
    if (!(await unlessTaken(() => fs.writeFile(filePath, '', { flag: 'wx' })))) return false;
    try {
      await fs.rename(tempPath, filePath);
      return true;
    } catch (renameError) {
      await fs.rm(filePath, { force: true });
      throw renameError;
    }
  }
}

export class ProtectedPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtectedPathError';
  }
}

/** A folder where a file is needed, or the other way round */
export class WrongTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WrongTypeError';
  }
}

export async function validatePath(locationId: string, relativePath = ''): Promise<string> {
  // 1. Parse location index from ID
  const match = locationId.match(/^local-(\d+)$/);
  if (!match) {
    throw new NotFoundError(`Invalid location ID: ${locationId}`);
  }

  const index = parseInt(match[1], 10);
  const allowedPaths = getLocalStoragePaths();

  // 2. Check if index is valid
  if (index < 0 || index >= allowedPaths.length) {
    throw new NotFoundError(`Location index out of bounds: ${index}`);
  }

  const basePath = allowedPaths[index];

  // 3. Decode URL-encoded characters to prevent encoded traversal attacks
  let decodedPath = relativePath;
  try {
    decodedPath = decodeURIComponent(relativePath);
  } catch {
    decodedPath = relativePath;
  }

  // 4. Normalize Unicode to prevent normalization attacks
  const normalizedUnicode = decodedPath.normalize('NFC');

  // 5. Reject backslashes (Windows-style paths on Linux)
  if (normalizedUnicode.includes('\\')) {
    throw new SecurityError('Backslash characters not allowed in paths');
  }

  // 6. Reject null bytes
  if (normalizedUnicode.includes('\0')) {
    throw new SecurityError('Null bytes not allowed in paths');
  }

  // 7. Normalize and join paths
  const normalizedBase = path.normalize(basePath);
  const normalizedRelative = path.normalize(normalizedUnicode || '.');

  // 8. Reject absolute paths in relativePath
  if (path.isAbsolute(normalizedRelative)) {
    throw new SecurityError(`Absolute paths not allowed: ${relativePath}`);
  }

  // 9. Join and normalize
  const joinedPath = path.join(normalizedBase, normalizedRelative);

  // 10. Pre-flight check — detect obvious traversal attempts before filesystem access
  if (!joinedPath.startsWith(normalizedBase + path.sep) && joinedPath !== normalizedBase) {
    throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
  }

  // 11. Resolve symlinks and verify final path
  let resolvedPath: string;
  try {
    resolvedPath = await fs.realpath(joinedPath);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      // Walk up the directory tree to find the nearest existing ancestor
      let current = joinedPath;
      const pendingSegments: string[] = [];
      let resolvedAncestor: string | null = null;

      while (current !== normalizedBase) {
        pendingSegments.unshift(path.basename(current));
        current = path.dirname(current);
        try {
          resolvedAncestor = await fs.realpath(current);
          break;
        } catch (ancestorError: any) {
          if (ancestorError.code !== 'ENOENT') {
            if (ancestorError.code === 'EACCES') {
              throw new PermissionError(`Permission denied: ${relativePath}`);
            }
            throw new StorageError(`Failed to resolve path: ${ancestorError.message}`);
          }
        }
      }

      if (!resolvedAncestor) {
        resolvedAncestor = normalizedBase;
        try {
          resolvedAncestor = await fs.realpath(normalizedBase);
        } catch {
          throw new NotFoundError('Storage location not found');
        }
      }

      if (
        !resolvedAncestor.startsWith(normalizedBase + path.sep) &&
        resolvedAncestor !== normalizedBase
      ) {
        throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
      }

      return path.join(resolvedAncestor, ...pendingSegments);
    }
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${relativePath}`);
    }
    throw new StorageError(`Failed to resolve path: ${error.message}`);
  }

  if (!resolvedPath.startsWith(normalizedBase + path.sep) && resolvedPath !== normalizedBase) {
    throw new SecurityError(`Path escapes allowed directory: ${relativePath}`);
  }

  return resolvedPath;
}

/**
 * Resolve a symlink target, redacting it if it points outside the allowed base directory.
 * Returns the raw readlink value when the resolved target is within basePath,
 * or undefined when it escapes (preventing information disclosure of external paths).
 */
async function resolveSymlinkTarget(
  entryPath: string,
  basePath?: string,
): Promise<string | undefined> {
  if (!basePath) {
    return fs.readlink(entryPath);
  }

  try {
    const resolvedTarget = await fs.realpath(entryPath);
    if (
      resolvedTarget.startsWith(basePath + path.sep) ||
      resolvedTarget === basePath
    ) {
      return fs.readlink(entryPath);
    }
  } catch {
    // Cannot resolve symlink target (e.g. dangling symlink) — redact
  }

  return undefined;
}

export async function getStorageLocations(logger?: any): Promise<StorageLocation[]> {
  const paths = getLocalStoragePaths();
  const locations: StorageLocation[] = [];

  for (let i = 0; i < paths.length; i++) {
    const dirPath = paths[i];
    let available = false;

    try {
      const stats = await fs.stat(dirPath);
      available = stats.isDirectory();
      if (!available && logger) {
        logger.warn({ path: dirPath }, `Path exists but is not a directory: ${dirPath}`);
      }
    } catch (error: any) {
      if (logger) {
        logger.warn(
          { path: dirPath, locationId: `local-${i}`, errorCode: error.code },
          `Local storage path not accessible: ${dirPath}`,
        );
      }
    }

    locations.push({
      id: `local-${i}`,
      name: path.basename(dirPath) || dirPath,
      path: dirPath,
      type: 'local',
      available,
    });
  }

  return locations;
}

export async function listDirectory(
  absolutePath: string,
  limit?: number,
  offset = 0,
  basePath?: string,
): Promise<{ files: FileEntry[]; totalCount: number }> {
  try {
    const entries = await fs.readdir(absolutePath, { withFileTypes: true });
    const files: FileEntry[] = [];

    for (const entry of entries) {
      const entryPath = path.join(absolutePath, entry.name);

      const fileEntry: FileEntry = {
        name: entry.name,
        path: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file',
      };

      if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const stats = await fs.stat(entryPath);
          if (isUploadInProgress(entry.name, stats.mtime)) continue;
          fileEntry.size = stats.size;
          fileEntry.modified = stats.mtime.toISOString();
          if (entry.isSymbolicLink()) {
            fileEntry.target = await resolveSymlinkTarget(entryPath, basePath);
          }
        } catch {
          continue;
        }
      }

      files.push(fileEntry);
    }

    files.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1;
      if (a.type !== 'directory' && b.type === 'directory') return 1;
      return a.name.localeCompare(b.name);
    });

    const totalCount = files.length;

    if (limit !== undefined) {
      return { files: files.slice(offset, offset + limit), totalCount };
    }

    return { files, totalCount };
  } catch (error: any) {
    if (error.code === 'EACCES') {
      throw new PermissionError('Permission denied');
    }
    if (error.code === 'ENOENT') {
      throw new NotFoundError('Folder not found');
    }
    if (error.code === 'ENOTDIR') {
      throw new WrongTypeError('This is a file, not a folder.');
    }
    throw new StorageError(`Failed to list directory: ${error.message}`);
  }
}

export async function createDirectory(absolutePath: string): Promise<void> {
  try {
    await fs.mkdir(absolutePath, { recursive: true });
  } catch (error: any) {
    if (error.code === 'EACCES') {
      throw new PermissionError(`Permission denied: ${absolutePath}`);
    }
    if (error.code === 'ENOSPC') {
      throw new StorageError('Disk full');
    }
    throw new StorageError(`Failed to create directory: ${error.message}`);
  }
}

/** Refuses a path that is a storage location, or a directory that holds one */
async function refuseStorageLocation(absolutePath: string): Promise<void> {
  const target = path.resolve(absolutePath);
  for (const location of getLocalStoragePaths()) {
    const root = await fs.realpath(location).catch(() => path.resolve(location));
    if (root === target) {
      throw new ProtectedPathError('A storage location cannot be deleted.');
    }
    if (root.startsWith(target + path.sep)) {
      throw new ProtectedPathError('This folder contains a storage location and cannot be deleted.');
    }
  }
}

/** @param absolutePath - Path returned by `validatePath`, so with its symlinks resolved */
export async function deleteFileOrDirectory(absolutePath: string): Promise<number> {
  await refuseStorageLocation(absolutePath);

  try {
    const stats = await fs.stat(absolutePath);

    if (stats.isDirectory()) {
      const entries = await fs.readdir(absolutePath, { recursive: true });
      const count = entries.length + 1;
      await fs.rm(absolutePath, { recursive: true, force: true });
      return count;
    } else {
      await fs.unlink(absolutePath);
      return 1;
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new NotFoundError('File not found');
    }
    if (error.code === 'EACCES') {
      throw new PermissionError('Permission denied');
    }
    throw new StorageError(`Failed to delete: ${error.message}`);
  }
}

export async function getFileMetadata(absolutePath: string, basePath?: string): Promise<FileEntry> {
  try {
    const stats = await fs.lstat(absolutePath);
    const name = path.basename(absolutePath);

    const entry: FileEntry = {
      name,
      path: name,
      type: stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'file',
      size: stats.size,
      modified: stats.mtime.toISOString(),
    };

    if (stats.isSymbolicLink()) {
      entry.target = await resolveSymlinkTarget(absolutePath, basePath);
    }

    return entry;
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new NotFoundError('File not found');
    }
    if (error.code === 'EACCES') {
      throw new PermissionError('Permission denied');
    }
    throw new StorageError(`Failed to get metadata: ${error.message}`);
  }
}

/** A stream of the first `size` bytes of an open file, which it closes when it ends or is destroyed */
function readExactly(handle: FileHandle, size: number): Readable {
  let sent = 0;
  return new Readable({
    highWaterMark: READ_CHUNK_BYTES,
    read() {
      if (sent === size) {
        this.push(null);
        return;
      }
      const length = Math.min(READ_CHUNK_BYTES, size - sent);
      handle.read(Buffer.allocUnsafe(length), 0, length, sent).then(
        ({ bytesRead, buffer }) => {
          if (bytesRead === 0) {
            this.destroy(new StorageError('The file became shorter while it was read'));
            return;
          }
          sent += bytesRead;
          this.push(buffer.subarray(0, bytesRead));
        },
        (error) => this.destroy(new StorageError(`The file could not be read (${error.code})`)),
      );
    },
    destroy(error, callback) {
      handle.close().then(
        () => callback(error),
        (closeError) => callback(error ?? closeError),
      );
    },
  });
}

/**
 * Open a file to send it with a Content-Length.
 *
 * The stream delivers exactly `size` bytes, the size at the time of opening, or fails: what is
 * added to the file meanwhile is left out, and a file that became shorter is an error.
 *
 * @param absolutePath - Path returned by `validatePath`
 */
export async function openFile(absolutePath: string): Promise<{ stream: Readable; size: number }> {
  let handle: FileHandle | undefined;
  try {
    // Without O_NONBLOCK, opening a named pipe waits for a writer
    handle = await fs.open(absolutePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (stats.isDirectory()) {
      throw new WrongTypeError('This is a folder, not a file.');
    }
    if (!stats.isFile()) {
      throw new WrongTypeError(NOT_REGULAR);
    }
    const maxSize = getMaxFileSizeBytes();
    if (stats.size > maxSize) {
      const inGB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)}GB`;
      throw new StorageError(`File too large: ${inGB(stats.size)} exceeds limit of ${inGB(maxSize)}`);
    }
    return { stream: readExactly(handle, stats.size), size: stats.size };
  } catch (error: any) {
    await handle?.close();
    if (error.code === 'ENOENT') {
      throw new NotFoundError('File not found');
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new PermissionError('Permission denied');
    }
    if (error.code === 'ENXIO') {
      // A socket
      throw new WrongTypeError(NOT_REGULAR);
    }
    throw error;
  }
}
