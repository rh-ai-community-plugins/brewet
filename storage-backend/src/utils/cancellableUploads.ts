import type { IncomingMessage } from 'http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { discardBody } from './streamHelpers';

/** How long an outcome can be asked for, and how long a cancelled upload is refused if it still arrives. */
const KEEP_MS = 60_000;
const UPLOAD_ID = /^[\w-]{1,64}$/;

/** `null`: the storage did not say whether it has the file. */
type Stored = boolean | null;

interface TrackedUpload {
  controller: AbortController;
  outcome: Promise<Stored>;
  settle: (stored: Stored) => void;
}

const uploads = new Map<string, TrackedUpload>();
const byRequest = new WeakMap<IncomingMessage, { id: string; upload: TrackedUpload }>();

export const isUploadId = (id: unknown): id is string => typeof id === 'string' && UPLOAD_ID.test(id);

function track(id: string): TrackedUpload {
  let settle: TrackedUpload['settle'] = () => undefined;
  const outcome = new Promise<Stored>((resolve) => (settle = resolve));
  const upload = { controller: new AbortController(), outcome, settle };
  uploads.set(id, upload);
  return upload;
}

function forgetLater(id: string, upload: TrackedUpload): void {
  setTimeout(() => {
    if (uploads.get(id) === upload) uploads.delete(id);
  }, KEEP_MS).unref();
}

/** Aborted when the upload of this request is cancelled. */
export const cancelSignal = (raw: IncomingMessage): AbortSignal | undefined =>
  byRequest.get(raw)?.upload.controller.signal;

/**
 * Hooks of a route that uploads a file. With `?uploadId=`, the client can cancel the upload and
 * learn whether the file was stored, which it cannot know after closing its connection.
 */
export const uploadHooks = {
  onRequest: async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const id = (req.query as { uploadId?: unknown }).uploadId;
    if (!isUploadId(id)) return;
    if (uploads.get(id)?.controller.signal.aborted) {
      return reply.code(499).send({ error: 'UploadCancelled', message: 'The upload was cancelled' });
    }
    byRequest.set(req.raw, { id, upload: track(id) });
  },
  onSend: (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const tracked = byRequest.get(req.raw);
    if (tracked) {
      // After a server error, the storage may have the file all the same
      tracked.upload.settle(reply.statusCode < 300 ? true : reply.statusCode < 500 ? false : null);
      forgetLater(tracked.id, tracked.upload);
    }
    return discardBody(req.raw);
  },
};

/**
 * Stops an upload unless all of its data has been read, and waits for its end.
 *
 * An upload that has not arrived yet is refused when it does.
 *
 * @returns whether the file is stored, or `null` if that is not known within `timeoutMs`
 */
export async function cancelUpload(id: string, timeoutMs: number): Promise<Stored> {
  let upload = uploads.get(id);
  if (!upload) {
    upload = track(id);
    upload.settle(false);
    forgetLater(id, upload);
  }
  upload.controller.abort();

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([upload.outcome, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
