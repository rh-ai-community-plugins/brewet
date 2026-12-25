import http from 'http';

const HEADERS_TIMEOUT_MS = 60_000;
const STALL_TIMEOUT_MS = 60_000;
const MIN_BYTES = 16 * 1024;
const CHECKS_PER_STALL = 4;

interface StallOptions {
  /** How long a request body may go without `minBytes` of new data. */
  stallMs?: number;
  minBytes?: number;
}

/**
 * Let a request take as long as its data keeps arriving.
 *
 * Node's `requestTimeout` (300 s) limits the whole request, however fast it is, so it is switched
 * off. What remains against slow clients:
 * - request headers must arrive within `headersTimeout`;
 * - a request body must bring at least `minBytes` every `stallMs`, or the rest of it. A few bytes
 *   now and then do not keep a connection open;
 * - the proxy ends connections on which nothing moves for 5 minutes, in either direction.
 */
export function setRequestTimeouts(
  server: http.Server,
  { stallMs = STALL_TIMEOUT_MS, minBytes = MIN_BYTES }: StallOptions = {},
): void {
  server.requestTimeout = 0;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
      endWhenStalled(req, res, stallMs, minBytes);
    }
  });
}

function endWhenStalled(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  stallMs: number,
  minBytes: number,
): void {
  const { socket } = req;
  // Counts checks, not time: data may be waiting to be read after the process was busy.
  let checksWithoutData = 0;
  let bytesThen = socket.bytesRead;

  // Counts on the socket: a 'data' listener would start the body before the proxy reads it.
  const timer = setInterval(() => {
    if (req.complete || socket.destroyed) {
      clearInterval(timer);
      return;
    }
    // Not read at the moment: the storage backend is slow, not the client.
    const isHeldBack = !req.readableFlowing;
    if (isHeldBack || socket.bytesRead - bytesThen >= minBytes) {
      checksWithoutData = 0;
      bytesThen = socket.bytesRead;
      return;
    }
    checksWithoutData++;
    if (checksWithoutData < CHECKS_PER_STALL) return;

    clearInterval(timer);
    console.warn('Ended a %s request whose data stopped arriving', req.method);
    // Closes the connection. The proxy only ends its request to the storage backend when `req` is
    // aborted, and closing the socket no longer does that once the answer was sent.
    const end = () => req.destroy();
    if (res.headersSent) {
      end();
      return;
    }
    res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(
      JSON.stringify({
        error: 'Request Timeout',
        detail: 'The upload was ended because its data stopped arriving.',
      }),
      end,
    );
    // The answer cannot be sent if the client does not read
    setTimeout(end, stallMs / CHECKS_PER_STALL).unref();
  }, stallMs / CHECKS_PER_STALL);
  timer.unref();
  req.once('close', () => clearInterval(timer));
}
