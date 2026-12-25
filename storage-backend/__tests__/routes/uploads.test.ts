/** Cancelling uploads over real connections, into a real directory and an HTTP server that acts as S3. */
import { randomBytes } from 'crypto';
import fs from 'fs';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import localRoutes from '../../src/routes/api/local/index';
import objectRoutes from '../../src/routes/api/objects/index';
import uploadRoutes from '../../src/routes/api/uploads/index';
import { cancelUpload } from '../../src/utils/cancellableUploads';
import { updateLocalStoragePaths, updateProxyConfig, updateS3Config } from '../../src/utils/config';
import { FakeS3 } from '../helpers/fakeUploadS3';
import { encodeName, MiB, startUpload, UploadOptions, waitFor } from '../helpers/upload';

const s3 = new FakeS3();
let app: FastifyInstance;
let port: number;
let root: string;
let nextId = 1;

const locations = {
  S3: { url: '/api/objects/upload/bucket', stored: () => [...s3.objects.keys()] },
  PVC: { url: '/api/local/files/local-0', stored: () => fs.readdirSync(root) },
};
type Location = keyof typeof locations;
const everyLocation: Location[] = ['S3', 'PVC'];

const newId = () => `upload-${nextId++}`;
const start = (location: Location, id: string, content: Buffer, options?: UploadOptions, name = 'file.bin') =>
  startUpload(port, `${locations[location].url}/${encodeName(name)}?uploadId=${id}`, content, options);
const cancel = async (id: string) => {
  const response = await app.inject({ method: 'DELETE', url: `/api/uploads/${id}` });
  expect(response.statusCode).toBe(200);
  return response.json();
};

beforeAll(async () => {
  updateProxyConfig('', '');
  updateS3Config('key', 'secret', 'us-east-1', await s3.start(), '');
  app = Fastify();
  await app.register(multipart);
  await app.register(objectRoutes, { prefix: '/api/objects' });
  await app.register(localRoutes, { prefix: '/api/local' });
  await app.register(uploadRoutes, { prefix: '/api/uploads' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

beforeEach(() => {
  s3.reset();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brewet-cancel-test-')));
  updateLocalStoragePaths([root]);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(everyLocation)('cancelling an upload to %s', (location) => {
  const { stored } = locations[location];

  it('says that a file was stored, also when its client is gone', async () => {
    const id = newId();
    const { socket } = start(location, id, Buffer.from('content'));
    await waitFor(() => stored().length > 0);
    socket.destroy();

    expect(await cancel(id)).toEqual({ stored: true });
  });

  it.each([
    ['small', 100],
    ['large', 11 * MiB],
  ])('stops a %s file that is still arriving', async (_label, size) => {
    const id = newId();
    const { socket } = start(location, id, randomBytes(size), { withheld: 50 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The connection stays open: a proxy may not pass on that the client is gone
    expect(await cancel(id)).toEqual({ stored: false });

    expect(stored()).toEqual([]);
    expect(s3.unfinished.size).toBe(0);
    socket.destroy();
  });

  it('refuses an upload that arrives after it was cancelled', async () => {
    const id = newId();
    // It may also have been stored long ago, before a restart, or by another replica
    expect(await cancel(id)).toEqual({ stored: null });

    expect((await start(location, id, Buffer.from('content')).response).status).toBe(499);

    expect(stored()).toEqual([]);
  });

  it('says that a refused file was not stored', async () => {
    const id = newId();
    const { response } = start(location, id, Buffer.from('content'), {}, 'file.exe');
    expect((await response).status).toBe(400);

    expect(await cancel(id)).toEqual({ stored: false });
  });

  it('ends an upload whose client goes away before the file is announced', async () => {
    const id = newId();
    // Not all of the part header arrives
    const { socket } = start(location, id, Buffer.alloc(0), { withheld: 40 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Not refused as already running
    expect((await start(location, id, Buffer.from('content')).response).status).toBe(200);
    expect(await cancel(id)).toEqual({ stored: true });
  });

  it('ends an upload that is cancelled before the file is announced', async () => {
    const id = newId();
    const { socket } = start(location, id, Buffer.alloc(0), { withheld: 40 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await cancel(id)).toEqual({ stored: false });

    socket.destroy();
  });

  it('answers a request that was sent again after its file was stored, without storing it again', async () => {
    const id = newId();
    expect((await start(location, id, Buffer.from('content')).response).status).toBe(200);
    s3.objects.clear();

    expect((await start(location, id, Buffer.from('content')).response).status).toBe(200);

    expect(s3.calls.length).toBe(location === 'S3' ? 1 : 0);
    expect(await cancel(id)).toEqual({ stored: true });
  });

  it('refuses a second upload with the same ID while the first one runs', async () => {
    const id = newId();
    const { socket } = start(location, id, Buffer.from('content'), { withheld: 10 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = await start(location, id, Buffer.from('other')).response;

    expect(second).toMatchObject({ status: 409, body: { error: 'UploadInProgress' } });
    expect(await cancel(id)).toEqual({ stored: false });
    expect(stored()).toEqual([]);
    socket.destroy();
  });

  it('leaves other uploads alone', async () => {
    const { response } = start(location, newId(), Buffer.from('content'));

    await cancel(newId());

    expect((await response).status).toBe(200);
    expect(stored()).toHaveLength(1);
  });
});

it('waits for S3 when all of the file has been sent to it', async () => {
  const id = newId();
  let cancelled: Promise<unknown> | undefined;
  s3.fail = (operation) => {
    // The object is not stored yet at this moment
    if (operation === 'put') cancelled = cancel(id);
    return undefined;
  };
  start('S3', id, Buffer.from('content'));
  await waitFor(() => cancelled !== undefined);

  expect(await cancelled).toEqual({ stored: true });
  expect(s3.objects.size).toBe(1);
});

describe('an error of S3 for the request that stores the file', () => {
  it.each([
    ['put', 10, 404, 'NoSuchUpload'],
    ['put', 10, 403, 'AccessDenied'],
    ['complete', 11 * MiB, 404, 'NoSuchUpload'],
  ])('to %s does not mean that nothing was stored', async (step, size, status, code) => {
    // Such an answer can come to a retry, after the first request did store the file
    const id = newId();
    s3.fail = (operation) => (operation === step ? [status, code] : undefined);
    expect((await start('S3', id, randomBytes(size)).response).status).toBe(status);

    expect(await cancel(id)).toEqual({ stored: null });
  });

  it('is not undone by a second attempt that is refused', async () => {
    const id = newId();
    s3.fail = () => [403, 'AccessDenied'];
    await start('S3', id, Buffer.from('content')).response;
    expect((await start('S3', id, Buffer.from('content'), {}, 'file.exe').response).status).toBe(400);

    expect(await cancel(id)).toEqual({ stored: null });
  });
});

it('does not know what became of a file when giving it its name fails', async () => {
  const id = newId();
  jest.spyOn(fs.promises, 'link').mockRejectedValue(new Error('no answer'));
  jest.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('no answer'));
  expect((await start('PVC', id, Buffer.from('content')).response).status).toBe(500);

  expect(await cancel(id)).toEqual({ stored: null });
});

describe('after a minute', () => {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'hrtime', 'performance'] });
  });

  afterEach(() => jest.useRealTimers());

  it('no longer knows an upload', async () => {
    const id = newId();
    await start('PVC', id, Buffer.from('content')).response;
    await settle();
    jest.advanceTimersByTime(59_000);
    // Asking marks it as cancelled, so another way to see that it is known
    expect((await start('PVC', id, Buffer.from('content')).response).status).toBe(200);

    jest.advanceTimersByTime(1_000);

    expect((await start('PVC', id, Buffer.from('content')).response).status).toBe(409);
  });

  it('still knows a later upload with the same ID', async () => {
    const id = newId();
    s3.fail = () => [403, 'AccessDenied'];
    await start('S3', id, Buffer.from('content')).response;
    await settle();
    jest.advanceTimersByTime(30_000);
    s3.fail = () => undefined;
    await start('S3', id, Buffer.from('content')).response;

    jest.advanceTimersByTime(30_000);

    expect(await cancelUpload(id, 1000)).toBe(true);
  });
});

it('does not know what became of a file when S3 fails', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const id = newId();
  s3.fail = () => [501, 'NotImplemented'];
  expect((await start('S3', id, Buffer.from('content')).response).status).toBeGreaterThanOrEqual(500);

  expect(await cancel(id)).toEqual({ stored: null });
});

it('does not wait for ever for an outcome', async () => {
  const id = newId();
  let answer: () => void = () => undefined;
  const put = jest.spyOn(s3 as unknown as { answer: (...args: unknown[]) => void }, 'answer');
  put.mockImplementation((_req, _body, res) => (answer = () => (res as { end: () => void }).end()));
  const { response } = start('S3', id, Buffer.from('content'));
  await waitFor(() => put.mock.calls.length > 0);

  expect(await cancelUpload(id, 50)).toBeNull();

  answer();
  await response;
});

it.each(['a.b', 'a'.repeat(65), 'a%2Fb'])('refuses the upload ID %s', async (id) => {
  expect((await app.inject({ method: 'DELETE', url: `/api/uploads/${id}` })).statusCode).toBe(400);
});
