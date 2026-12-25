import http from 'http';
import net from 'net';
import { AddressInfo } from 'net';

const STALL_MS = 400;
const MIN_BYTES = 1000;
/** Node's limit for a whole request, 300 s by default, shortened. */
const REQUEST_TIMEOUT_MS = 500;

jest.mock('../src/requestTimeouts', () => {
  const actual = jest.requireActual('../src/requestTimeouts');
  return {
    setRequestTimeouts: (server: http.Server) =>
      actual.setRequestTimeouts(server, { stallMs: STALL_MS, minBytes: MIN_BYTES }),
  };
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await sleep(10);
}

/** Runs src/server.ts with the given storage backend. */
async function startBff(backendPort: number): Promise<http.Server> {
  process.env.PORT = '0';
  process.env.STORAGE_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
  const createServer = http.createServer;
  let server: http.Server | undefined;
  const spy = jest.spyOn(http, 'createServer').mockImplementation(((app: http.RequestListener) => {
    server = createServer(
      {
        requestTimeout: REQUEST_TIMEOUT_MS,
        headersTimeout: REQUEST_TIMEOUT_MS,
        connectionsCheckingInterval: 50,
      },
      app,
    );
    return server;
  }) as typeof http.createServer);
  await import('../src/server');
  spy.mockRestore();
  if (!server!.listening) await new Promise((resolve) => server!.once('listening', resolve));
  return server!;
}

jest.setTimeout(30_000);

describe('Request timeouts', () => {
  let backend: http.Server;
  let bff: http.Server;
  let port: number;
  let timers: NodeJS.Timeout[] = [];
  let configuredHeadersTimeout: number;
  let received: { bytes: number; isWhole: boolean; isAborted: boolean }[];
  /** The backend waits for these before it reads an upload, and before it answers. */
  let mayRead: Promise<unknown>;
  let mayAnswer: Promise<unknown>;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    backend = http.createServer(async (req, res) => {
      const upload = { bytes: 0, isWhole: false, isAborted: false };
      received.push(upload);
      req.on('error', () => {});
      req.on('aborted', () => (upload.isAborted = true));
      const answerWhen = mayAnswer;
      await mayRead;
      req.on('data', (chunk) => (upload.bytes += chunk.length));
      req.on('end', async () => {
        upload.isWhole = true;
        await answerWhen;
        res.end('stored');
      });
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    bff = await startBff((backend.address() as AddressInfo).port);
    port = (bff.address() as AddressInfo).port;
    // Not above requestTimeout, or Node would swap them
    configuredHeadersTimeout = bff.headersTimeout;
    bff.headersTimeout = REQUEST_TIMEOUT_MS;
  });

  afterAll(() => {
    bff.closeAllConnections();
    backend.closeAllConnections();
    bff.close();
    backend.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    received = [];
    mayRead = Promise.resolve();
    mayAnswer = Promise.resolve();
  });

  afterEach(() => {
    timers.forEach(clearInterval);
    timers = [];
    bff.closeAllConnections();
  });

  /** Starts an upload. `answer` has the status, and undefined if the connection closed without one. */
  function startUpload(path = '/api/my-project/local/files/local-0/YQ') {
    const start = Date.now();
    let status: number | undefined;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
    });
    const answer = new Promise<number | undefined>((resolve) => {
      req.on('response', (res) => {
        status = res.statusCode;
        res.resume();
        res.on('end', () => resolve(status));
      });
      req.on('error', () => {});
      req.on('close', () => resolve(status));
    });
    const closed = new Promise<number>((resolve) => {
      req.on('socket', (socket) => socket.on('close', () => resolve(Date.now() - start)));
    });
    return { req, answer, closed };
  }

  it('lets an upload take as long as data keeps arriving', async () => {
    const { req, answer } = startUpload();
    for (let i = 0; i < 10; i++) {
      req.write(Buffer.alloc(4000));
      // Some checks see no new data
      await sleep(STALL_MS / 2);
    }
    req.end();

    expect(await answer).toBe(200);
    expect(received).toEqual([{ bytes: 40_000, isWhole: true, isAborted: false }]);
  });

  it('ends an upload whose data stops arriving', async () => {
    const { req, answer, closed } = startUpload();
    req.write(Buffer.alloc(25_000));
    await sleep(STALL_MS / 2);
    req.write(Buffer.alloc(25_000));

    expect(await answer).toBe(408);
    expect(await closed).toBeGreaterThanOrEqual(STALL_MS);
    // The storage backend is told, so that it can clean up
    await waitUntil(() => received[0].isAborted);
    expect(received).toEqual([{ bytes: 50_000, isWhole: false, isAborted: true }]);
  });

  it('ends an upload that only sends a few bytes now and then', async () => {
    const { req, answer } = startUpload();
    timers.push(setInterval(() => req.write('a'), 50));

    expect(await answer).toBe(408);
  });

  it('does not take a slow storage backend for a stalled client', async () => {
    // Held back for much longer than a client may stall
    mayRead = sleep(STALL_MS * 4);
    const bytes = 16 * 1024 * 1024;
    const { req, answer } = startUpload();
    req.end(Buffer.alloc(bytes));

    expect(await answer).toBe(200);
    expect(received).toEqual([{ bytes, isWhole: true, isAborted: false }]);
  });

  it('waits for the answer once an upload has arrived', async () => {
    mayAnswer = sleep(STALL_MS * 4);
    const { req, answer } = startUpload();
    req.end('a small file');

    expect(await answer).toBe(200);
  });

  it.each([
    ['my-project', 408],
    // Refused at once, while the rest of its data is still expected
    ['Not-A-Namespace', 400],
  ])('closes the connection even if the client does not (%s)', async (namespace, status) => {
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (data) => (answer += data));
    socket.on('error', () => {});
    socket.write(`POST /api/${namespace}/buckets HTTP/1.1\r\nHost: a\r\nContent-Length: 9000\r\n\r\na`);

    await new Promise((resolve) => socket.on('close', resolve));
    expect(answer).toContain(`HTTP/1.1 ${status} `);
  });

  it('ends a stalled upload when the answer cannot be sent', async () => {
    // A client that reads nothing, with full buffers in between: writing never finishes
    bff.once('request', (req: http.IncomingMessage) => {
      req.socket._write = () => {};
      req.socket._writev = undefined;
    });
    const { req, closed } = startUpload();
    req.write(Buffer.alloc(2000));

    await closed;
    await waitUntil(() => received[0].isAborted);
  });

  it('still limits the time for the headers', async () => {
    expect(configuredHeadersTimeout).toBe(60_000);
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (data) => (answer += data));
    socket.write('POST /api/my-project/buckets HTTP/1.1\r\nHost: a\r\n');
    timers.push(setInterval(() => socket.write('X-A: a\r\n'), 50));
    socket.on('error', () => {});

    await new Promise((resolve) => socket.on('close', resolve));
    expect(answer).toMatch(/^HTTP\/1.1 408 /);
  });
});
