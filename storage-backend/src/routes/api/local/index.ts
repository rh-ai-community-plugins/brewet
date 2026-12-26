import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { promises as fs, createWriteStream } from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { base64Decode, decodeName } from '../../../utils/encoding';
import { attachmentDisposition } from '../../../utils/sanitize';
import {
  validatePath,
  validateEntryPath,
  getStorageLocations,
  listDirectory,
  createDirectory,
  deleteFileOrDirectory,
  openFile,
  uploadTempPath,
  publishNewFile,
  SecurityError,
  NotFoundError,
  PermissionError,
  StorageError,
  ProtectedPathError,
  WrongTypeError,
} from '../../../utils/localStorage';
import { formatFileSize, getMaxFileSizeBytes } from '../../../utils/config';
import { validateFileType } from '../../../utils/fileValidation';
import { cancelSignal, noteMayBeStored, uploadHooks } from '../../../utils/cancellableUploads';
import {
  INCOMPLETE_UPLOAD,
  isIncompleteUpload,
  receiveFile,
  sendStream,
  UploadAbortedError,
} from '../../../utils/streamHelpers';

function handleError(error: any, reply: FastifyReply, request: FastifyRequest) {
  if (error instanceof SecurityError) {
    return reply.code(403).send({ error: 'Forbidden', message: error.message });
  }
  if (error instanceof ProtectedPathError || error instanceof WrongTypeError) {
    return reply.code(400).send({ error: 'Bad Request', message: error.message });
  }
  if (error instanceof NotFoundError) {
    return reply.code(404).send({ error: 'Not Found', message: error.message });
  }
  if (error instanceof PermissionError) {
    return reply.code(403).send({ error: 'Permission Denied', message: error.message });
  }
  if (error instanceof UploadAbortedError) {
    return reply.code(499).send({ error: 'AbortError', message: 'Upload aborted by client' });
  }
  if (isIncompleteUpload(error)) return reply.code(400).send(INCOMPLETE_UPLOAD);
  if (error instanceof StorageError) {
    if (error.message.includes('Disk full')) {
      return reply.code(507).send({ error: 'Insufficient Storage', message: error.message });
    }
    if (error.message.includes('too large') || error.message.includes('File too large')) {
      return reply.code(413).send({ error: 'Payload Too Large', message: error.message });
    }
  }
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
    return reply.code(507).send({ error: 'Insufficient Storage', message: 'Disk full' });
  }
  if (error.code === 'ENOENT') {
    return reply.code(404).send({ error: 'Not Found', message: 'The requested file or directory was not found.' });
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return reply.code(403).send({ error: 'Permission Denied', message: 'Access to the requested resource is not permitted.' });
  }
  request.log.error(error, 'Unexpected error in local route');
  return reply.code(500).send({ error: 'Internal Server Error', message: 'An unexpected error occurred while processing the request.' });
}

export default async (fastify: FastifyInstance): Promise<void> => {
  // A path that is not base64 would be read as the root of the location.
  // Only a listing may leave the path empty, which means the root.
  fastify.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    const encodedPath = (req.params as { '*'?: string })['*'];
    if (encodedPath === undefined) return;

    const isListing =
      (req.method === 'GET' || req.method === 'HEAD') && !!req.routeOptions.url?.includes('/files/');
    if (decodeName(encodedPath) === null && !(encodedPath === '' && isListing)) {
      return reply.code(400).send({ error: 'Bad Request', message: 'A name is required, encoded as base64.' });
    }
  });

  // List configured storage locations with availability status
  fastify.get('/locations', async (req: FastifyRequest) => {
    const allLocations = await getStorageLocations(req.log);
    return { locations: allLocations };
  });

  // List files at the given path with pagination support
  fastify.get<{
    Params: { locationId: string; '*'?: string };
    Querystring: { limit?: string; offset?: string };
  }>('/files/:locationId/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';
    const query = req.query as any;
    const limit = query.limit ? parseInt(query.limit, 10) : undefined;
    const offset = query.offset ? parseInt(query.offset, 10) : 0;

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const basePath = await validatePath(locationId, '');
      const absolutePath = relativePath ? await validatePath(locationId, relativePath) : basePath;
      const { files, totalCount } = await listDirectory(absolutePath, limit, offset, basePath);

      let parentPath = null;
      if (relativePath) {
        const parent = path.dirname(relativePath);
        parentPath = parent === relativePath ? null : parent;
      }

      const filesWithFullPaths = files.map((file) => ({
        ...file,
        path: relativePath ? path.join(relativePath, file.path) : file.path,
      }));

      return { files: filesWithFullPaths, currentPath: relativePath, parentPath, totalCount };
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });

  // Upload a file with multipart streaming
  fastify.post<{
    Params: { locationId: string; '*'?: string };
  }>('/files/:locationId/*', uploadHooks, async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const parentRelativePath = path.dirname(relativePath);

      if (parentRelativePath && parentRelativePath !== '.') {
        const basePath = await validatePath(locationId, '.');
        const normalizedParent = path.normalize(parentRelativePath);
        const parentAbsolutePath = path.join(basePath, normalizedParent);

        if (
          !parentAbsolutePath.startsWith(basePath + path.sep) &&
          parentAbsolutePath !== basePath
        ) {
          throw new SecurityError(`Path escapes allowed directory: ${parentRelativePath}`);
        }

        await fs.mkdir(parentAbsolutePath, { recursive: true });

        // Known TOCTOU: a symlink could be swapped between this realpath check and the later createWriteStream.
        // Exploitation requires write access to the parent directory on the same PVC; O_NOFOLLOW/openat is unavailable in Node.js fs.
        const realParent = await fs.realpath(parentAbsolutePath);
        if (!realParent.startsWith(basePath + path.sep) && realParent !== basePath) {
          throw new SecurityError('Resolved parent path escapes allowed directory');
        }
      }

      const absolutePath = await validatePath(locationId, relativePath);

      const maxSize = getMaxFileSizeBytes();

      let data;
      try {
        data = await receiveFile(
          req,
          maxSize,
          () => new StorageError(`File too large: the maximum upload size is ${formatFileSize(maxSize)}`),
          cancelSignal(req.raw),
        );
      } catch (error) {
        if (error instanceof UploadAbortedError) throw error;
        return reply.code(400).send({ error: 'Bad Request', message: 'No file provided' });
      }

      if (!data) {
        return reply.code(400).send({ error: 'Bad Request', message: 'No file provided' });
      }

      const filename = path.basename(absolutePath);
      const { allowed, reason } = validateFileType(filename);
      if (!allowed) {
        return reply.code(400).send({ error: 'InvalidFileType', message: reason });
      }

      try {
        await fs.access(absolutePath);
        return reply.code(409).send({ error: 'Conflict', message: 'File already exists' });
      } catch {
        // File doesn't exist, continue with upload
      }

      // Write to a temporary file, so that a failed upload leaves nothing under the real name
      const tempPath = uploadTempPath(absolutePath);
      let published;
      try {
        await pipeline(data.file, createWriteStream(tempPath, { flags: 'wx' }));
        noteMayBeStored(req.raw);
        published = await publishNewFile(tempPath, absolutePath);
      } finally {
        await fs.rm(tempPath, { force: true }).catch((err) => {
          req.log.warn({ err, tempPath }, 'Could not remove the temporary file of an upload');
        });
      }

      if (!published) {
        return reply.code(409).send({ error: 'Conflict', message: 'File already exists' });
      }

      return { uploaded: true, path: relativePath };
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });

  // View a file inline (for preview)
  fastify.get<{
    Params: { locationId: string; '*'?: string };
  }>('/view/:locationId/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const absolutePath = await validatePath(locationId, relativePath);
      const { stream, size } = await openFile(absolutePath);
      return sendStream(reply.header('Content-Length', size), stream);
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });

  // Download a file with streaming and proper headers
  fastify.get<{
    Params: { locationId: string; '*'?: string };
  }>('/download/:locationId/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const absolutePath = await validatePath(locationId, relativePath);
      const { stream, size } = await openFile(absolutePath);

      reply
        .type('application/octet-stream')
        .header('Content-Disposition', attachmentDisposition(path.basename(relativePath)))
        .header('Content-Length', size);
      return sendStream(reply, stream);
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });

  // Delete a file, a directory recursively, or a symbolic link but not its target
  fastify.delete<{
    Params: { locationId: string; '*'?: string };
  }>('/files/:locationId/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const absolutePath = await validateEntryPath(locationId, relativePath);
      const itemCount = await deleteFileOrDirectory(absolutePath);
      return { deleted: true, itemCount };
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });

  // Create a directory
  fastify.post<{
    Params: { locationId: string; '*'?: string };
  }>('/directories/:locationId/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const { locationId } = req.params as any;
    const encodedPath = (req.params as any)['*'] || '';

    try {
      const relativePath = encodedPath ? base64Decode(encodedPath) : '';
      const absolutePath = await validatePath(locationId, relativePath);
      await createDirectory(absolutePath);
      return { created: true, path: relativePath };
    } catch (error: any) {
      return handleError(error, reply, req);
    }
  });
};
