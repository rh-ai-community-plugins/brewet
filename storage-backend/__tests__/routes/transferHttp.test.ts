/** Moves against a real HTTP server, to include the retries and the streams of the S3 client. */
import { mkdtempSync, promises as fs, realpathSync } from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import transferRoutes from '../../src/routes/api/transfer/index';

let mockPort = 0;
const mockVolume = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'brewet-http-')));

jest.mock('../../src/utils/config', () => {
  const { S3Client } = require('@aws-sdk/client-s3');
  let client: unknown;
  return {
    getS3Config: () => ({
      s3Client: (client ??= new S3Client({
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${mockPort}`,
        forcePathStyle: true,
        maxAttempts: 5,
        credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      })),
    }),
    getMaxConcurrentTransfers: () => 2,
    getLocalStoragePaths: () => [mockVolume],
  };
});

const objects = new Map<string, string>();
const deletes: string[] = [];
let lateDelete: Promise<unknown>;
let server: http.Server;
let app: FastifyInstance;

/** Cuts the connection on the first delete of /source/x, but carries it out a second later */
function answer(req: http.IncomingMessage, res: http.ServerResponse): void {
  const id = req.url!.split('?')[0];
  if (req.method === 'DELETE') {
    deletes.push(id);
    if (id === '/source/x' && deletes.length === 1) {
      lateDelete = new Promise((resolve) => setTimeout(resolve, 1000)).then(() => objects.delete(id));
      res.destroy();
      return;
    }
    objects.delete(id);
    res.writeHead(204).end();
  } else if (req.method === 'PUT') {
    objects.set(id, objects.get(`/${req.headers['x-amz-copy-source']}`)!);
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>');
  } else {
    const content = objects.get(id);
    res.writeHead(content ? 200 : 404, { 'content-length': content?.length ?? 0, etag: `"${content}"` });
    res.end(req.method === 'GET' ? content : undefined);
  }
}

beforeAll(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockPort = (server.address() as AddressInfo).port;
  app = Fastify();
  app.register(transferRoutes, { prefix: '/api/transfer' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(mockVolume, { recursive: true, force: true });
});

async function start(source: string, destination: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/transfer',
    payload: { source, destination, items: [{ path: 'x', type: 'file' }], deleteSource: true },
  });
  return response.json().jobId;
}

async function move(source: string, destination: string) {
  const jobId = await start(source, destination);
  for (;;) {
    const progress = (await app.inject({ method: 'GET', url: `/api/transfer/${jobId}` })).json();
    if (!['queued', 'active'].includes(progress.status)) return progress;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it('sends the delete once, and nobody writes to the source while S3 may still carry it out', async () => {
  objects.set('/source/x', 'X');
  expect(await move('s3:source', 's3:target')).toMatchObject({
    error: '"x" was copied, but it is not known whether its source was removed',
  });
  expect((await move('s3:target', 's3:source')).status).toBe('completed');
  await lateDelete;

  expect([...objects]).toEqual([['/source/x', 'X']]);
  expect(deletes).toEqual(['/source/x', '/target/x']);
}, 20_000);

it('frees the file and the queue at whatever moment a download is cancelled', async () => {
  // Streams that are stopped before they are open, or between two of them, may never settle
  for (let i = 0; i < 80; i++) {
    objects.set('/large/x', 'x'.repeat(200_000));
    const jobId = await start('s3:large', 'local:local-0');
    await new Promise((resolve) => setTimeout(resolve, i / 8));
    await app.inject({ method: 'DELETE', url: `/api/transfer/${jobId}` });
    await app.inject({ method: 'POST', url: `/api/transfer/${jobId}/cleanup` });
    const isDownloaded = await fs.stat(path.join(mockVolume, 'x')).then(() => true, () => false);
    expect(objects.has('/large/x') || isDownloaded).toBe(true);
  }
}, 20_000);
