import http from 'http';

const HEADERS_TIMEOUT_MS = 60_000;
const STALL_TIMEOUT_MS = 60_000;
const MIN_BYTES = 16 * 1024;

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
  let since = Date.now();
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
      since = Date.now();
      bytesThen = socket.bytesRead;
      return;
    }
    if (Date.now() - since < stallMs) return;

    clearInterval(timer);
    console.warn('Ended a %s request whose data stopped arriving', req.method);
    if (res.headersSent) {
      socket.destroy();
      return;
    }
    // `Connection: close` makes Node close the connection after the answer.
    res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(
      JSON.stringify({
        error: 'Request Timeout',
        detail: 'The upload was ended because its data stopped arriving.',
      }),
    );
  }, stallMs / 4);
  timer.unref();
  req.once('close', () => clearInterval(timer));
}
