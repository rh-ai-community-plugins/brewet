import type { IncomingMessage } from 'http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { discardBody } from './streamHelpers';

/** How long an outcome can be asked for, and how long a cancelled upload is refused if it still arrives. */
const KEEP_MS = 60_000;
const UPLOAD_ID = /^[\w-]{1,64}$/;

/** `false` only if this backend knows it. `null`: the file may be stored or not. */
type Stored = boolean | null;

interface TrackedUpload {
  controller: AbortController;
  outcome: Promise<Stored>;
  settle: (stored: Stored) => void;
  /** Not set while the upload runs. */
  stored?: Stored;
  /** From here on, an error does not mean that nothing was stored. */
  mayBeStored: boolean;
}

const uploads = new Map<string, TrackedUpload>();
const byRequest = new WeakMap<IncomingMessage, TrackedUpload>();

export const isUploadId = (id: unknown): id is string => typeof id === 'string' && UPLOAD_ID.test(id);

function track(id: string, mayBeStored: boolean): TrackedUpload {
  let resolve: (stored: Stored) => void = () => undefined;
  const upload: TrackedUpload = {
    controller: new AbortController(),
    outcome: new Promise<Stored>((r) => (resolve = r)),
    settle: (stored) => {
      upload.stored = stored;
      resolve(stored);
    },
    mayBeStored,
  };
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
  byRequest.get(raw)?.controller.signal;

/** To be called once a request that can create the file may have been sent to the storage. */
export function noteMayBeStored(raw: IncomingMessage): void {
  const upload = byRequest.get(raw);
  if (upload) upload.mayBeStored = true;
}

/**
 * Hooks of a route that uploads a file. With `?uploadId=`, the client can cancel the upload and
 * learn whether the file was stored, which it cannot know after closing its connection.
 *
 * A browser may send a request again by itself when its connection breaks, so an ID can come twice.
 */
export const uploadHooks = {
  onRequest: async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const id = (req.query as { uploadId?: unknown }).uploadId;
    if (!isUploadId(id)) return;
    const earlier = uploads.get(id);
    if (earlier?.controller.signal.aborted) {
      return reply.code(499).send({ error: 'UploadCancelled', message: 'The upload was cancelled' });
    }
    if (earlier && earlier.stored === undefined) {
      return reply.code(409).send({ error: 'UploadInProgress', message: 'This upload is already in progress' });
    }
    if (earlier?.stored) return reply.send({ message: 'The file was already stored' });

    const upload = track(id, earlier?.stored === null);
    byRequest.set(req.raw, upload);
    // Also comes when the client goes away before the answer
    reply.raw.once('close', () => forgetLater(id, upload));
  },
  onSend: (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const upload = byRequest.get(req.raw);
    upload?.settle(reply.statusCode < 300 ? true : upload.mayBeStored ? null : false);
    return discardBody(req.raw);
  },
};

/**
 * Stops an upload unless all of its data has been read, and waits for its end.
 *
 * An unknown upload is refused if it still arrives. It may also have been stored long ago, before
 * a restart, or by another replica.
 *
 * @returns whether the file is stored, or `null` if that is not known within `timeoutMs`
 */
export async function cancelUpload(id: string, timeoutMs: number): Promise<Stored> {
  let upload = uploads.get(id);
  if (!upload) {
    upload = track(id, true);
    upload.settle(null);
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
