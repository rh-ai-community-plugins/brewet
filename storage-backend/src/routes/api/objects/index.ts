import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import http from 'http';
import https from 'https';
import path from 'path';
import { pipeline } from 'stream/promises';
import { PassThrough, Readable } from 'stream';
import { base64Decode, decodeName } from '../../../utils/encoding';
import {
  formatFileSize,
  getS3Config,
  getMaxFileSizeBytes,
  getHFConfig,
  getProxyConfig,
} from '../../../utils/config';
import { isInvalidProxyError, proxyAgentFor } from '../../../utils/proxy';
import {
  validateBucketName,
  validateContinuationToken,
  validateQuery,
  validateAndDecodePrefix,
} from '../../../utils/validation';
import { validateFileType } from '../../../utils/fileValidation';
import { attachmentDisposition } from '../../../utils/sanitize';
import { joinS3Key } from '../../../utils/s3Key';
import { describeS3Error, handleS3Error } from '../../../utils/s3-errors';
import {
  createProgressTransform,
  multipartSettings,
  INCOMPLETE_UPLOAD,
  isIncompleteUpload,
  receiveFile,
  sendStream,
  uploadWithCleanup,
  UploadAbortedError,
} from '../../../utils/streamHelpers';
import { cancelSignal, noteMayBeStored, uploadHooks } from '../../../utils/cancellableUploads';
import {
  transferQueue,
  TransferExecutor,
  TransferFileJob,
  TransferJobDestination,
} from '../../../utils/transferQueue';
import { destinationKey, StoragePath, withPaths } from '../../../utils/transferPaths';
import { findExisting, JobWrites, saveStream, writeDestination } from '../../../utils/transferWrites';
import { withPlainErrors } from '../transfer';

const DEFAULT_MAX_KEYS = 500;
const MAX_ALLOWED_KEYS = 2000;
const MAX_CONTAINS_SCAN_PAGES = 5;
const HF_ANSWER_TIMEOUT_MS = 60_000;
/** A download without new data for this many checks in a row, about a minute, has failed */
const HF_SILENT_CHECKS = 6;
const HF_SILENCE_CHECK_MS = 10_000;

interface FilterMeta {
  q?: string;
  mode?: 'startsWith' | 'contains';
  partialResult?: boolean;
  scanPages?: number;
  scanStoppedReason?: 'maxKeysReached' | 'bucketExhausted' | 'scanCap';
  autoBroaden?: boolean;
  originalMode?: 'startsWith';
  matches?: {
    objects: Record<string, [number, number][]>;
    prefixes: Record<string, [number, number][]>;
  };
}

interface EnhancedResult {
  objects: any[] | undefined;
  prefixes: any[] | undefined;
  nextContinuationToken: string | null;
  isTruncated: boolean;
  filter?: FilterMeta;
}

const normalizeMaxKeys = (raw?: any): number => {
  const n = parseInt(raw, 10);
  if (isNaN(n)) return DEFAULT_MAX_KEYS;
  return Math.min(Math.max(1, n), MAX_ALLOWED_KEYS);
};

const applyFilter = (
  Contents: any[] | undefined,
  CommonPrefixes: any[] | undefined,
  qLower: string,
  mode: 'startsWith' | 'contains' = 'contains',
) => {
  const matchFn =
    mode === 'startsWith'
      ? (text: string) => text.toLowerCase().startsWith(qLower)
      : (text: string) => text.toLowerCase().includes(qLower);

  const filteredObjects = Contents?.filter((o) => {
    const key: string = o.Key || '';
    const last = key.split('/').pop() || key;
    return matchFn(last);
  });
  const filteredPrefixes = CommonPrefixes?.filter((p) => {
    const pref: string = p.Prefix || '';
    const last = pref.endsWith('/') ? pref.slice(0, -1).split('/').pop() : pref.split('/').pop();
    return matchFn(last || '');
  });
  return { filteredObjects, filteredPrefixes };
};

const computeMatchRanges = (leaf: string, qLower: string): [number, number][] => {
  const ranges: [number, number][] = [];
  if (!qLower) return ranges;
  const leafLower = leaf.toLowerCase();
  let idx = 0;
  while (idx <= leafLower.length) {
    const found = leafLower.indexOf(qLower, idx);
    if (found === -1) break;
    ranges.push([found, found + qLower.length]);
    idx = found + 1;
  }
  return ranges;
};

const addMatchMetadata = (
  objects: any[] | undefined,
  prefixes: any[] | undefined,
  qLower: string,
): FilterMeta['matches'] => {
  const objMatches: Record<string, [number, number][]> = {};
  const prefMatches: Record<string, [number, number][]> = {};
  if (objects) {
    for (const o of objects) {
      const key: string = o.Key || '';
      const leaf = key.split('/').pop() || key;
      const ranges = computeMatchRanges(leaf, qLower);
      if (ranges.length) objMatches[key] = ranges;
    }
  }
  if (prefixes) {
    for (const p of prefixes) {
      const pref: string = p.Prefix || '';
      const leaf = (pref.endsWith('/') ? pref.slice(0, -1) : pref).split('/').pop() || pref;
      const ranges = computeMatchRanges(leaf, qLower);
      if (ranges.length) prefMatches[pref] = ranges;
    }
  }
  return { objects: objMatches, prefixes: prefMatches };
};

const runContainsScan = async (
  s3Client: any,
  bucketName: string,
  decoded_prefix: string | undefined,
  continuationToken: string | undefined,
  qLower: string,
  effectiveMaxKeys: number,
  mode: 'startsWith' | 'contains' = 'contains',
) => {
  let nextToken: string | undefined = continuationToken || undefined;
  let aggregatedObjects: any[] = [];
  const aggregatedPrefixes: any[] = [];
  let underlyingTruncated = false;
  let lastUnderlyingToken: string | undefined = undefined;
  let pagesScanned = 0;

  while (pagesScanned < MAX_CONTAINS_SCAN_PAGES) {
    const page = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Delimiter: '/',
        Prefix: decoded_prefix || undefined,
        ContinuationToken: nextToken,
        MaxKeys: DEFAULT_MAX_KEYS,
      }),
    );
    pagesScanned += 1;
    const { filteredObjects, filteredPrefixes } = applyFilter(
      page.Contents,
      page.CommonPrefixes,
      qLower,
      mode,
    );
    if (filteredObjects) aggregatedObjects.push(...filteredObjects);
    if (filteredPrefixes) aggregatedPrefixes.push(...filteredPrefixes);
    underlyingTruncated = !!page.IsTruncated;
    lastUnderlyingToken = page.NextContinuationToken || undefined;

    if (aggregatedObjects.length >= effectiveMaxKeys) break;
    if (!underlyingTruncated || !page.NextContinuationToken) break;
    nextToken = page.NextContinuationToken;
  }

  if (aggregatedObjects.length > effectiveMaxKeys) {
    aggregatedObjects = aggregatedObjects.slice(0, effectiveMaxKeys);
  }

  let scanStoppedReason: 'maxKeysReached' | 'bucketExhausted' | 'scanCap';
  if (
    pagesScanned >= MAX_CONTAINS_SCAN_PAGES &&
    underlyingTruncated &&
    aggregatedObjects.length < effectiveMaxKeys
  ) {
    scanStoppedReason = 'scanCap';
  } else if (aggregatedObjects.length >= effectiveMaxKeys) {
    scanStoppedReason = 'maxKeysReached';
  } else {
    scanStoppedReason = 'bucketExhausted';
  }

  const morePossible =
    underlyingTruncated &&
    (aggregatedObjects.length >= effectiveMaxKeys || scanStoppedReason === 'scanCap');
  const responseToken = morePossible ? lastUnderlyingToken || null : null;

  return {
    aggregatedObjects,
    aggregatedPrefixes,
    morePossible,
    responseToken,
    pagesScanned,
    scanStoppedReason,
  };
};

export default async (fastify: FastifyInstance): Promise<void> => {
  // Name check for every route that takes one. An empty name must not reach a handler:
  // as a prefix it would match every object of the bucket.
  fastify.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    const { encodedKey } = req.params as { encodedKey?: string };
    if (encodedKey === undefined) return;

    const name = decodeName(encodedKey);
    if (name === null) {
      return reply
        .code(400)
        .send({ error: 'InvalidObjectName', message: 'A name is required, encoded as base64.' });
    }
    // Relative path segments, not names. Longer names such as `../` or `a/..` are ordinary.
    if (name === '.' || name === '..') {
      return reply
        .code(400)
        .send({ error: 'RelativeObjectName', message: 'Object names "." and ".." are not valid.' });
    }
  });

  const handleListRequest = async (
    req: FastifyRequest,
    reply: FastifyReply,
    bucketName: string,
    encodedPrefix: string | undefined,
  ) => {
    const { s3Client } = getS3Config();
    const { continuationToken, q, mode, maxKeys, autoBroaden } = (req.query || {}) as any;

    const bucketError = validateBucketName(bucketName);
    if (bucketError) {
      return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
    }

    const tokenError = validateContinuationToken(continuationToken);
    if (tokenError) {
      return reply.code(400).send({ error: 'InvalidContinuationToken', message: tokenError });
    }

    const queryError = validateQuery(q);
    if (queryError) {
      return reply.code(400).send({ error: 'InvalidQuery', message: queryError });
    }

    const { decoded: decoded_prefix, error: prefixError } = validateAndDecodePrefix(encodedPrefix);
    if (prefixError) {
      return reply.code(400).send({ error: 'InvalidPrefix', message: prefixError });
    }

    const effectiveMaxKeys = normalizeMaxKeys(maxKeys);
    const requestedMode: 'startsWith' | 'contains' | undefined = q
      ? mode === 'startsWith'
        ? 'startsWith'
        : 'contains'
      : undefined;

    if (!q) {
      try {
        const { Contents, CommonPrefixes, NextContinuationToken, IsTruncated } =
          await s3Client.send(
            new ListObjectsV2Command({
              Bucket: bucketName,
              Delimiter: '/',
              Prefix: decoded_prefix || undefined,
              ContinuationToken: continuationToken || undefined,
              MaxKeys: effectiveMaxKeys,
            }),
          );
        return reply.send({
          objects: Contents,
          prefixes: CommonPrefixes,
          nextContinuationToken: NextContinuationToken || null,
          isTruncated: !!IsTruncated,
        } as EnhancedResult);
      } catch (err) {
        return handleS3Error(err, reply);
      }
    }

    const qLower = (q as string).toLowerCase();

    if (requestedMode === 'startsWith') {
      try {
        const { Contents, CommonPrefixes, NextContinuationToken, IsTruncated } =
          await s3Client.send(
            new ListObjectsV2Command({
              Bucket: bucketName,
              Delimiter: '/',
              Prefix: decoded_prefix || undefined,
              ContinuationToken: continuationToken || undefined,
              MaxKeys: effectiveMaxKeys,
            }),
          );
        const { filteredObjects, filteredPrefixes } = applyFilter(
          Contents,
          CommonPrefixes,
          qLower,
          requestedMode,
        );

        const shouldBroaden =
          autoBroaden === 'true' &&
          (!filteredObjects || filteredObjects.length === 0) &&
          (!filteredPrefixes || filteredPrefixes.length === 0);

        if (shouldBroaden) {
          const scan = await runContainsScan(
            s3Client,
            bucketName,
            decoded_prefix,
            continuationToken,
            qLower,
            effectiveMaxKeys,
            requestedMode,
          );
          const matches = addMatchMetadata(scan.aggregatedObjects, scan.aggregatedPrefixes, qLower);
          return reply.send({
            objects: scan.aggregatedObjects,
            prefixes: scan.aggregatedPrefixes,
            nextContinuationToken: scan.responseToken,
            isTruncated: scan.morePossible,
            filter: {
              q,
              mode: 'contains',
              originalMode: 'startsWith',
              autoBroaden: true,
              partialResult: scan.morePossible,
              scanPages: scan.pagesScanned,
              scanStoppedReason: scan.scanStoppedReason,
              matches,
            },
          } as EnhancedResult);
        }

        const matches = addMatchMetadata(filteredObjects, filteredPrefixes, qLower);
        return reply.send({
          objects: filteredObjects,
          prefixes: filteredPrefixes,
          nextContinuationToken: NextContinuationToken || null,
          isTruncated: !!IsTruncated,
          filter: { q, mode: 'startsWith', partialResult: false, matches },
        } as EnhancedResult);
      } catch (err) {
        return handleS3Error(err, reply);
      }
    }

    // contains mode
    try {
      const scan = await runContainsScan(
        s3Client,
        bucketName,
        decoded_prefix,
        continuationToken,
        qLower,
        effectiveMaxKeys,
        requestedMode || 'contains',
      );
      const matches = addMatchMetadata(scan.aggregatedObjects, scan.aggregatedPrefixes, qLower);
      return reply.send({
        objects: scan.aggregatedObjects,
        prefixes: scan.aggregatedPrefixes,
        nextContinuationToken: scan.responseToken,
        isTruncated: scan.morePossible,
        filter: {
          q,
          mode: 'contains',
          partialResult: scan.morePossible,
          scanPages: scan.pagesScanned,
          scanStoppedReason: scan.scanStoppedReason,
          matches,
        },
      } as EnhancedResult);
    } catch (err) {
      return handleS3Error(err, reply);
    }
  };

  // List objects at bucket root
  fastify.get('/:bucketName', async (req: FastifyRequest, reply: FastifyReply) => {
    const { bucketName } = req.params as { bucketName: string };
    await handleListRequest(req, reply, bucketName, undefined);
  });

  // List objects with prefix
  fastify.get('/:bucketName/:prefix', async (req: FastifyRequest, reply: FastifyReply) => {
    const { bucketName, prefix } = req.params as { bucketName: string; prefix: string };
    await handleListRequest(req, reply, bucketName, prefix);
  });

  // View an object inline
  fastify.get('/view/:bucketName/:encodedKey', async (req: FastifyRequest, reply: FastifyReply) => {
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params as { bucketName: string; encodedKey: string };

    const bucketError = validateBucketName(bucketName);
    if (bucketError) {
      return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
    }

    const key = base64Decode(encodedKey);

    try {
      const item = await s3Client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
      return sendStream(reply, item.Body as Readable);
    } catch (err) {
      return handleS3Error(err, reply);
    }
  });

  // Download an object (streaming)
  fastify.get(
    '/download/:bucketName/:encodedKey',
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { s3Client } = getS3Config();
      const { bucketName, encodedKey } = req.params as { bucketName: string; encodedKey: string };

      const bucketError = validateBucketName(bucketName);
      if (bucketError) {
        return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
      }

      const key = base64Decode(encodedKey);
      const fileName = key.split('/').pop() || 'download';

      try {
        const item = await s3Client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));

        reply.header('Content-Disposition', attachmentDisposition(fileName));
        reply.header('Access-Control-Expose-Headers', 'Content-Disposition');
        reply.header('Content-Type', 'application/octet-stream');

        return sendStream(reply, item.Body as Readable);
      } catch (err) {
        return handleS3Error(err, reply);
      }
    },
  );

  // Delete one object, or a folder: every object under a name that ends with "/"
  fastify.delete('/:bucketName/:encodedKey', async (req: FastifyRequest, reply: FastifyReply) => {
    const { s3Client } = getS3Config();
    const { bucketName, encodedKey } = req.params as { bucketName: string; encodedKey: string };

    const bucketError = validateBucketName(bucketName);
    if (bucketError) {
      return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
    }

    const objectName = base64Decode(encodedKey);

    try {
      // Any other name is one object. It must never be used as a prefix: "report" is also
      // the start of "report.pdf" and "report-2025/a.txt".
      if (!objectName.endsWith('/')) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectName }));
        return reply.send({ message: 'Object deleted successfully', count: 1 });
      }

      const objectsToDelete: { Key: string }[] = [];
      let token: string | undefined;

      do {
        const listResponse = await s3Client.send(
          new ListObjectsV2Command({
            Bucket: bucketName,
            Prefix: objectName,
            ContinuationToken: token,
            MaxKeys: 1000,
          }),
        );

        if (listResponse.Contents && listResponse.Contents.length > 0) {
          objectsToDelete.push(...listResponse.Contents.map((item: any) => ({ Key: item.Key })));
        }

        token = listResponse.NextContinuationToken;
      } while (token);

      if (objectsToDelete.length === 0) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectName }));
        return reply.send({ message: 'Successfully deleted 0 object(s)', count: 0 });
      }

      const batchSize = 1000;
      let totalDeleted = 0;
      let failure: string | undefined;

      for (let i = 0; i < objectsToDelete.length; i += batchSize) {
        const batch = objectsToDelete.slice(i, i + batchSize);
        try {
          const { Errors = [] } = await s3Client.send(
            new DeleteObjectsCommand({
              Bucket: bucketName,
              Delete: { Objects: batch, Quiet: true },
            }),
          );
          totalDeleted += batch.length - Errors.length;
          if (Errors.length > 0) {
            failure ??= describeS3Error(Errors[0].Code);
            req.log.error({ errors: Errors.slice(0, 10) }, 'Some objects could not be deleted');
          }
        } catch (error) {
          if (totalDeleted === 0) throw error;
          // Part of the folder is gone already: say how much, and count the rest as not deleted
          req.log.error(error, 'Folder deletion stopped');
          failure ??= describeS3Error((error as Error).name);
          break;
        }
      }

      if (failure) {
        const total = objectsToDelete.length;
        return reply.code(500).send({
          error: 'DeleteIncomplete',
          message:
            `${totalDeleted} of ${total} objects were deleted. ` +
            `${total - totalDeleted} could not be deleted: ${failure}.`,
          count: totalDeleted,
        });
      }

      return reply.send({
        message: `Successfully deleted ${totalDeleted} object(s)`,
        count: totalDeleted,
      });
    } catch (error) {
      return handleS3Error(error, reply);
    }
  });

  // Upload an object
  fastify.post(
    '/upload/:bucketName/:encodedKey',
    uploadHooks,
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { bucketName, encodedKey } = req.params as { bucketName: string; encodedKey: string };
      const { s3Client } = getS3Config();

      const bucketError = validateBucketName(bucketName);
      if (bucketError) {
        return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
      }

      const key = base64Decode(encodedKey);
      const filename = key.split('/').pop() || key;
      const { allowed, reason } = validateFileType(filename);
      if (!allowed) {
        return reply.code(400).send({ error: 'InvalidFileType', message: reason });
      }

      const maxSize = getMaxFileSizeBytes();
      const tooLargeMessage = `File too large: the maximum upload size is ${formatFileSize(maxSize)}`;

      let data;
      try {
        data = await receiveFile(
          req,
          maxSize,
          () => new Error(tooLargeMessage),
          cancelSignal(req.raw),
        );
      } catch (e) {
        if (e instanceof UploadAbortedError) {
          return reply.code(499).send({ error: 'AbortError', message: 'Upload aborted by client' });
        }
        return reply.status(400).send({ error: 'Bad Request', message: 'Invalid multipart request' });
      }

      if (!data) {
        return reply.status(400).send({ error: 'File not found', message: 'File not found in request' });
      }

      try {
        // The file is smaller than the request body, whose length is not always announced
        const bodySize = Number(req.headers['content-length']) || maxSize;
        const upload = new Upload({
          client: s3Client,
          ...multipartSettings(Math.min(bodySize, maxSize)),
          leavePartsOnError: false,
          params: { Bucket: bucketName, Key: key, Body: data.file },
        });

        await uploadWithCleanup(upload);
        return reply.send({ message: 'Object uploaded successfully' });
      } catch (e) {
        // The SDK stores the object only after reading the file to its end. An error after that can
        // come from a retry of a request that did store it
        if (data.file.readableEnded && !isInvalidProxyError(e)) noteMayBeStored(req.raw);
        if (data.file.truncated) {
          return reply.code(413).send({ error: 'Payload Too Large', message: tooLargeMessage });
        }
        if (e instanceof S3ServiceException || isInvalidProxyError(e)) {
          return handleS3Error(e, reply);
        }
        const err = e as Error;
        if (err.name === 'AbortError' || data.file.errored instanceof UploadAbortedError) {
          return reply.code(499).send({ error: 'AbortError', message: 'Upload aborted by client' });
        }
        if (isIncompleteUpload(data.file.errored)) return reply.code(400).send(INCOMPLETE_UPLOAD);
        console.error('Upload failed:', e);
        return reply.code(500).send({
          error: 'InternalError',
          message: 'An unexpected error occurred.',
        });
      }
    },
  );

  // Create a folder (zero-byte object with trailing /)
  fastify.post(
    '/folder/:bucketName/:encodedKey',
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { bucketName, encodedKey } = req.params as { bucketName: string; encodedKey: string };
      const { s3Client } = getS3Config();

      const bucketError = validateBucketName(bucketName);
      if (bucketError) {
        return reply.code(400).send({ error: 'InvalidBucketName', message: bucketError });
      }

      let key = base64Decode(encodedKey);
      if (!key.endsWith('/')) key += '/';
      if (key === './' || key === '../') {
        return reply
          .code(400)
          .send({ error: 'RelativeObjectName', message: 'Folder names "." and ".." are not valid.' });
      }

      try {
        const upload = new Upload({
          client: s3Client,
          params: { Bucket: bucketName, Key: key, Body: Buffer.alloc(0) },
        });

        await upload.done();
        return reply.send({ message: 'Folder created successfully' });
      } catch (error) {
        return handleS3Error(error, reply);
      }
    },
  );

  // HuggingFace model import
  fastify.post('/huggingface-import', async (req: FastifyRequest, reply: FastifyReply) => {
    interface HuggingFaceImportRequest {
      modelId: string;
      destinationType: 's3' | 'local';
      bucketName?: string;
      localLocationId?: string;
      localPath?: string;
      hfToken?: string;
      prefix?: string;
      excludeExtensions?: string[];
    }

    const body = req.body as HuggingFaceImportRequest;

    if (!body?.modelId) {
      return reply.code(400).send({ error: 'Bad Request', message: 'modelId is required' });
    }

    if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+$/.test(body.modelId) || body.modelId.length > 200) {
      return reply.code(400).send({ error: 'Bad Request', message: 'modelId must be in owner/model format' });
    }

    const [, modelSegment] = body.modelId.split('/');
    if (modelSegment === '.' || modelSegment === '..') {
      return reply.code(400).send({ error: 'Bad Request', message: 'modelId must be in owner/model format' });
    }

    if (!body.destinationType || (body.destinationType !== 's3' && body.destinationType !== 'local')) {
      return reply.code(400).send({ error: 'Bad Request', message: 'destinationType must be s3 or local' });
    }

    if (body.destinationType === 's3' && !body.bucketName) {
      return reply.code(400).send({ error: 'Bad Request', message: 'bucketName is required for S3 destination' });
    }

    if (body.destinationType === 'local' && !body.localLocationId) {
      return reply.code(400).send({ error: 'Bad Request', message: 'localLocationId is required for local destination' });
    }

    const token = body.hfToken || getHFConfig();
    const proxies = getProxyConfig();

    const BLOCKED_HOSTNAMES = [
      'localhost', '127.0.0.1', '::1', '0.0.0.0',
      'metadata.google.internal', '169.254.169.254',
      'kubernetes.default.svc', 'kubernetes.default',
    ];

    const resolveRedirectUrl = (location: string, requestUrl: string): URL | null => {
      try {
        return new URL(location);
      } catch {
        try {
          return new URL(location, requestUrl);
        } catch {
          return null;
        }
      }
    };

    const isBlockedRedirect = (parsed: URL | null): boolean => {
      if (!parsed) return true;
      const hostname = parsed.hostname.toLowerCase();
      if (BLOCKED_HOSTNAMES.includes(hostname)) return true;
      if (hostname.endsWith('.internal') || hostname.endsWith('.local')) return true;
      if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(hostname)) return true;
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true;
      return false;
    };

    const isHuggingFaceHost = (parsed: URL | null): boolean => {
      if (!parsed) return false;
      return parsed.hostname.endsWith('huggingface.co');
    };

    const makeRequest = (
      url: string,
      callback: (res: http.IncomingMessage) => void,
      includeAuth = true,
    ): http.ClientRequest => {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const options: http.RequestOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'User-Agent': 'brewet-storage-backend',
          ...(includeAuth && token ? { Authorization: `Bearer ${token}` } : {}),
        },
      };
      // Decided per request, as redirects change the host
      options.agent = proxyAgentFor(url, proxies);
      return isHttps
        ? https.request(options, callback)
        : http.request(options, callback);
    };

    /**
     * Ends a request when `signal` aborts, or when it takes too long to answer. Aborting it later
     * also ends the stream of the answer.
     *
     * @returns Call when the answer is here
     */
    const limitRequest = (request: http.ClientRequest, signal?: AbortSignal): (() => void) => {
      const abort = () => request.destroy(new Error('Cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
      request.on('close', () => signal?.removeEventListener('abort', abort));
      const timer = setTimeout(
        () => request.destroy(new Error('HuggingFace did not answer in time')),
        HF_ANSWER_TIMEOUT_MS,
      ).unref();
      if (signal?.aborted) abort();
      return () => clearTimeout(timer);
    };

    /** Ends a download that receives no more data. Waiting for a slow destination does not count. */
    const limitSilence = (response: http.IncomingMessage): void => {
      const { socket } = response;
      let received = 0;
      let silentChecks = 0;
      const timer = setInterval(() => {
        const isWaiting = socket.bytesRead === received && response.readableLength === 0;
        received = socket.bytesRead;
        silentChecks = isWaiting ? silentChecks + 1 : 0;
        if (silentChecks >= HF_SILENT_CHECKS) response.destroy(new Error('HuggingFace stopped sending data'));
      }, HF_SILENCE_CHECK_MS).unref();
      response.once('close', () => clearInterval(timer));
    };

    const fetchJSON = (url: string, includeAuth = true, redirectCount = 0): Promise<any> =>
      new Promise((resolve, reject) => {
        if (redirectCount > 10) {
          reject(new Error('Too many redirects'));
          return;
        }
        const request = makeRequest(url, (res: http.IncomingMessage) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            answered();
            const parsed = resolveRedirectUrl(res.headers.location, url);
            res.resume();
            if (isBlockedRedirect(parsed)) {
              reject(new Error(`Redirect to blocked URL: ${res.headers.location}`));
              return;
            }
            const resolvedUrl = parsed!.href;
            const sendAuth = isHuggingFaceHost(parsed);
            fetchJSON(resolvedUrl, sendAuth, redirectCount + 1).then(resolve).catch(reject);
            return;
          }
          let data = '';
          res.on('data', (chunk: Buffer) => { data += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            answered();
            if (res.statusCode && res.statusCode >= 400) {
              let detail = '';
              try { detail = JSON.parse(data).error; } catch { /* use raw body */ }
              reject(new Error(detail || `HuggingFace API returned ${res.statusCode}`));
              return;
            }
            try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid JSON response')); }
          });
        }, includeAuth);
        const answered = limitRequest(request);
        request.on('error', (err) => {
          answered();
          reject(err);
        });
        request.end();
      });

    const downloadFile = (
      url: string,
      signal: AbortSignal,
      redirectCount = 0,
      includeAuth = true,
    ): Promise<{ stream: Readable; contentLength: number }> =>
      new Promise((resolve, reject) => {
        if (redirectCount > 10) {
          reject(new Error('Too many redirects'));
          return;
        }
        const request = makeRequest(url, (res: http.IncomingMessage) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            answered();
            const parsed = resolveRedirectUrl(res.headers.location, url);
            res.resume();
            if (isBlockedRedirect(parsed)) {
              reject(new Error(`Redirect to blocked URL: ${res.headers.location}`));
              return;
            }
            const resolvedUrl = parsed!.href;
            const sendAuth = isHuggingFaceHost(parsed);
            downloadFile(resolvedUrl, signal, redirectCount + 1, sendAuth).then(resolve).catch(reject);
            return;
          }
          if (res.statusCode && res.statusCode >= 400) {
            let data = '';
            res.on('data', (chunk: Buffer) => { data += chunk; });
            res.on('error', reject);
            res.on('end', () => {
              answered();
              let detail = '';
              try { detail = JSON.parse(data).error; } catch { /* use status code */ }
              reject(new Error(detail || `Download failed with status ${res.statusCode}`));
            });
            return;
          }
          answered();
          limitSilence(res);
          const contentLength = parseInt(res.headers['content-length'] || '0', 10);
          resolve({ stream: res as unknown as Readable, contentLength });
        }, includeAuth);
        const answered = limitRequest(request, signal);
        request.on('error', (err) => {
          answered();
          reject(err);
        });
        request.end();
      });

    try {
      const modelInfo = await fetchJSON(`https://huggingface.co/api/models/${body.modelId}`);

      if (modelInfo.gated) {
        if (!token) {
          return reply.code(401).send({
            error: 'Authentication Required',
            message: 'This model is gated. Provide an HF token.',
          });
        }
        try {
          await fetchJSON('https://huggingface.co/api/whoami-v2');
        } catch (whoamiErr: unknown) {
          const msg = whoamiErr instanceof Error ? whoamiErr.message : String(whoamiErr);
          if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|did not answer/i.test(msg)) {
            req.log.error(whoamiErr, 'HuggingFace whoami check failed due to network error');
            return reply.code(502).send({
              error: 'HuggingFace Unreachable',
              message: `Cannot reach HuggingFace API to verify token: ${msg}`,
            });
          }
          return reply.code(401).send({
            error: 'Authentication Failed',
            message: msg || 'HF token is invalid or does not have access to this gated model.',
          });
        }
      }

      if (!modelInfo.siblings || !Array.isArray(modelInfo.siblings)) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'No files found in the model repository',
        });
      }

      let modelFiles = modelInfo.siblings as Array<{ rfilename: string }>;
      const prefix = body.prefix || body.modelId;

      if (body.excludeExtensions && body.excludeExtensions.length > 0) {
        const excluded = body.excludeExtensions.map((e) =>
          e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`,
        );
        modelFiles = modelFiles.filter(
          (f) => !excluded.some((ext) => f.rfilename.toLowerCase().endsWith(ext)),
        );
      }

      const files: TransferFileJob[] = modelFiles.map((f) => ({
        sourcePath: f.rfilename,
        destinationPath:
          body.destinationType === 's3'
            ? joinS3Key(/^\.\/?$/.test(prefix) ? '' : prefix, f.rfilename) // "." is the root of the bucket
            : path.posix.join(prefix, f.rfilename),
        size: 0,
        status: 'pending' as const,
        loaded: 0,
      }));

      const destination: TransferJobDestination = body.destinationType === 's3'
        ? { type: 's3', locationId: body.bucketName!, basePath: '' }
        : { type: 'local', locationId: body.localLocationId!, basePath: body.localPath || '' };

      /** @returns The ETag, for S3 */
      const importFile = async (
        file: TransferFileJob,
        signal: AbortSignal,
        onProgress: (loaded: number) => void,
        tempPath: string,
      ): Promise<string | undefined | void> => {
        const urlPath = file.sourcePath.split('/').map(encodeURIComponent).join('/');
        const url = `https://huggingface.co/${body.modelId}/resolve/main/${urlPath}`;
        const download = async (): Promise<Readable> => {
          const { stream, contentLength } = await downloadFile(url, signal);
          file.size = contentLength;
          return stream;
        };

        if (destination.type === 'local') return saveStream(tempPath, signal, onProgress, download);

        const stream = await download();
        if (signal.aborted) {
          stream.destroy();
          throw new Error('Cancelled');
        }

        const { s3Client } = getS3Config();
        const progressTransform = createProgressTransform(onProgress);
        const passThrough = new PassThrough();

        const pipelinePromise = pipeline(stream, progressTransform, passThrough, { signal });
        const upload = new Upload({
          client: s3Client,
          ...multipartSettings(file.size),
          leavePartsOnError: false,
          params: {
            Bucket: body.bucketName!,
            Key: file.destinationPath,
            Body: passThrough,
          },
        });

        const [, etag] = await Promise.all([
          pipelinePromise,
          uploadWithCleanup(upload, (uploaded) => { file.uploadLoaded = uploaded; }),
        ]);
        return etag;
      };

      const writes = new JobWrites();
      const executor: TransferExecutor = async (file, signal, onProgress) => {
        const place: StoragePath = {
          type: destination.type,
          locationId: destination.locationId,
          path:
            destination.type === 's3'
              ? file.destinationPath
              : path.posix.join(destination.basePath, file.destinationPath),
        };
        const key = await destinationKey(place);
        // Not while a transfer is moving a file away from, or to, the same path
        await withPaths([key], async () => {
          const existing = await findExisting(place);
          await writeDestination(file, place, key, signal, { existing, mayReplace: true, writes }, (tempPath) =>
            importFile(file, signal, onProgress, tempPath),
          );
        });
      };

      const jobId = transferQueue.queueJob('huggingface', files, withPlainErrors(executor), destination);

      return reply.send({
        jobId,
        sseUrl: `/api/transfer/progress/${jobId}`,
        fileCount: files.length,
        modelId: body.modelId,
      });
    } catch (err: unknown) {
      if (err instanceof S3ServiceException) {
        return handleS3Error(err, reply);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      req.log.error(err, 'HuggingFace import failed');
      return reply.code(500).send({
        error: 'ImportError',
        message: `HuggingFace import failed: ${errMsg}`,
      });
    }
  });
};
