import { finished, Readable, Transform, TransformCallback } from 'stream';
import { Upload } from '@aws-sdk/lib-storage';
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyReply, FastifyRequest } from 'fastify';

const DEFAULT_PROGRESS_THRESHOLD = 1024 * 1024; // 1 MB

export function createProgressTransform(
  onProgress: (loaded: number) => void,
  thresholdBytes = DEFAULT_PROGRESS_THRESHOLD,
): Transform {
  let loaded = 0;
  let lastReported = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding: string, callback: TransformCallback) {
      loaded += chunk.length;
      if (loaded - lastReported >= thresholdBytes) {
        lastReported = loaded;
        onProgress(loaded);
      }
      callback(null, chunk);
    },
    flush(callback: TransformCallback) {
      if (loaded !== lastReported) {
        onProgress(loaded);
      }
      callback();
    },
  });
}

/** The client went away or cancelled the upload before all of the file was read. */
export class UploadAbortedError extends Error {
  constructor() {
    super('The client closed the connection');
    this.name = 'UploadAbortedError';
  }
}

/** Whether the multipart parser found that a body stopped before its closing boundary. */
export const isIncompleteUpload = (err: unknown): boolean =>
  err instanceof Error && /unexpected end of /i.test(err.message);

export const INCOMPLETE_UPLOAD = {
  error: 'Bad Request',
  message: 'The upload is incomplete: the end of the multipart body is missing',
};

/**
 * Sends a stream as the answer, and closes it when the answer is over: sent, given up by the
 * client (even before this call), or without a body (HEAD). If the stream fails part-way, Fastify
 * cuts the connection, so that the client does not take what it got for the whole.
 *
 * The result must be returned from an async handler: otherwise Fastify ends the answer first.
 */
export function sendStream(reply: FastifyReply, stream: Readable): FastifyReply {
  finished(reply.raw, () => stream.destroy());
  return reply.send(stream);
}

/**
 * Returns the uploaded file of a multipart request, whose stream fails unless all of it arrives.
 *
 * On its own, @fastify/multipart ends a file normally at the size limit and only sets a flag
 * (without a limit it uses Fastify's body limit, 1 MiB). It also reports a body that stops too
 * early as an error event on the file, possibly before `req.file()` returns, when nobody can be
 * listening yet. So the listeners are added as soon as the parser announces the file. When the
 * client goes away it destroys the file without an error, for which `pipeline` can wait for ever
 * if only the end of the closing boundary is missing. If the file was not announced yet,
 * `req.file()` itself would never settle.
 *
 * @param cancelled - Ends the upload in the same way
 */
export async function receiveFile(
  req: FastifyRequest,
  maxBytes: number,
  tooLarge: () => Error,
  cancelled?: AbortSignal,
): Promise<MultipartFile | undefined> {
  const { raw } = req;
  // Nothing would ever arrive from it
  if (raw.aborted || cancelled?.aborted) throw new UploadAbortedError();
  const { pipe } = raw;
  raw.pipe = (parser, options) => {
    raw.pipe = pipe;
    parser.on('file', (_fieldname: string, file: Readable) => {
      file.on('error', (err) => file.destroy(err));
      file.once('limit', () => file.destroy(tooLarge()));
      const abort = () => file.destroy(new UploadAbortedError());
      if (raw.aborted || cancelled?.aborted) abort();
      raw.once('aborted', abort);
      cancelled?.addEventListener('abort', abort);
      file.once('close', () => {
        raw.off('aborted', abort);
        cancelled?.removeEventListener('abort', abort);
      });
    });
    return pipe.call(raw, parser, options) as typeof parser;
  };
  let giveUp: () => void = () => undefined;
  const abortedBeforeFile = new Promise<never>((_resolve, reject) => {
    giveUp = () => reject(new UploadAbortedError());
  });
  raw.once('aborted', giveUp);
  cancelled?.addEventListener('abort', giveUp);
  try {
    return await Promise.race([req.file({ limits: { fileSize: maxBytes } }), abortedBeforeFile]);
  } finally {
    raw.off('aborted', giveUp);
    cancelled?.removeEventListener('abort', giveUp);
  }
}

/**
 * Reads and drops what is left of a request body, for use before an answer is sent. A client that
 * is still sending when the connection closes sees a reset instead of the answer.
 */
export function discardBody(body: Readable): Promise<void> {
  // The multipart parser stops reading while its file is not consumed
  body.unpipe();
  return new Promise((resolve) => {
    finished(body, { writable: false }, () => resolve());
    body.resume();
  });
}

const MIB = 1024 * 1024;
export const S3_MAX_PARTS = 10_000;
const MIN_PART_SIZE = 5 * MIB;
const UNKNOWN_SIZE_PART_SIZE = 16 * MIB;
const MAX_BUFFERED_BYTES = 128 * MIB;

/**
 * Part size and concurrency of an SDK upload for a body of up to `maxBytes`.
 *
 * S3 allows 10,000 parts, so the default 5 MiB parts end at about 48.8 GiB. Every part in flight
 * is held in memory: larger parts are sent fewer at a time, one at a time above 625 GiB.
 *
 * @param maxBytes - Size of the body, or the most it can be. When it is unknown (or 0), 16 MiB
 *   parts are used: a larger body than 156.25 GiB then fails.
 */
export function multipartSettings(maxBytes?: number): { partSize: number; queueSize: number } {
  const partSize = maxBytes
    ? Math.max(MIN_PART_SIZE, Math.ceil(maxBytes / S3_MAX_PARTS))
    : UNKNOWN_SIZE_PART_SIZE;
  const queueSize = Math.min(4, Math.max(1, Math.floor(MAX_BUFFERED_BYTES / partSize)));
  return { partSize, queueSize };
}

/** @returns The ETag */
export async function uploadWithCleanup(
  upload: Upload,
  onProgress?: (loaded: number) => void,
): Promise<string | undefined> {
  const handler = onProgress
    ? (progress: { loaded?: number }) => {
        if (progress.loaded !== undefined) onProgress(progress.loaded);
      }
    : undefined;

  if (handler) {
    upload.on('httpUploadProgress', handler);
  }

  try {
    return (await upload.done())?.ETag;
  } catch (err) {
    // The SDK gives up its parts when one fails, but not when completing the upload fails, nor
    // when giving them up fails once. Without an unfinished upload this does nothing.
    await (upload as unknown as { markUploadAsAborted?: () => Promise<void> })
      .markUploadAsAborted?.()
      .catch(() => undefined);
    throw err;
  } finally {
    upload.removeAllListeners();
  }
}
