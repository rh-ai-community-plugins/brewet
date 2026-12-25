import { finished, Readable, Transform, TransformCallback } from 'stream';
import { Upload } from '@aws-sdk/lib-storage';
import type { FastifyReply } from 'fastify';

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

export async function uploadWithCleanup(
  upload: Upload,
  onProgress?: (loaded: number) => void,
): Promise<void> {
  const handler = onProgress
    ? (progress: { loaded?: number }) => {
        if (progress.loaded !== undefined) onProgress(progress.loaded);
      }
    : undefined;

  if (handler) {
    upload.on('httpUploadProgress', handler);
  }

  try {
    await upload.done();
  } finally {
    upload.removeAllListeners();
  }
}
