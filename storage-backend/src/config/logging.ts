import { FastifyReply, FastifyRequest, LogController } from 'fastify';

/**
 * Leaves out what Fastify logs for each request, as the hooks in `server.ts` do that, but not the
 * answers that failed part-way: nothing else tells why a download was cut short.
 */
export class RequestLogController extends LogController {
  constructor() {
    super({ disableRequestLogging: true });
  }

  streamError(err: NodeJS.ErrnoException, _request: FastifyRequest, reply: FastifyReply): void {
    // The client went away
    if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    reply.log.warn({ err }, 'response terminated with an error with headers already sent');
  }
}
