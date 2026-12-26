/** Uploads, transfers and imports to a real HTTP server that acts as S3 and keeps the contents. */
import { randomBytes, randomUUID } from 'crypto';
import fs from 'fs';
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { HeadObjectCommand, S3Client, UploadPartCopyCommand } from '@aws-sdk/client-s3';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import objectRoutes from '../../src/routes/api/objects/index';
import transferRoutes from '../../src/routes/api/transfer/index';
import {
  updateLocalStoragePaths,
  updateMaxFileSizeGB,
  updateProxyConfig,
  updateS3Config,
} from '../../src/utils/config';
import { FakeS3 } from '../helpers/fakeUploadS3';
import { checksum, encodeName, MiB, startUpload, UploadOptions, waitFor } from '../helpers/upload';

const LIMIT = 12 * MiB; // above the 5 MiB part size, so that a multipart upload is used
const GiB = 1024 * MiB;
const PART_SIZE_FOR_100_GIB = Math.ceil((100 * GiB) / 10_000);

const s3 = new FakeS3();
let app: FastifyInstance;
let port: number;

const setLimit = (bytes: number) => updateMaxFileSizeGB(bytes / GiB);
const start = (content: Buffer, options?: UploadOptions, name = 'big.bin') =>
  startUpload(port, `/api/objects/upload/bucket/${encodeName(name)}`, content, options);
const upload = (content: Buffer, options?: UploadOptions, name?: string) =>
  start(content, options, name).response;
const stored = (key: string) => {
  const content = s3.objects.get(`bucket/${key}`);
  return content && checksum(content);
};

beforeAll(async () => {
  updateProxyConfig('', '');
  updateS3Config('key', 'secret', 'us-east-1', await s3.start(), '');
  app = Fastify();
  await app.register(multipart);
  await app.register(objectRoutes, { prefix: '/api/objects' });
  await app.register(transferRoutes, { prefix: '/api/transfer' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

beforeEach(() => {
  s3.reset();
  setLimit(LIMIT);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  ['with a content length', false],
  ['without a content length', true],
])('upload size limit, %s', (_label, chunked) => {
  it.each([
    ['empty', 0],
    ['just over 1 MiB', MiB + 1],
    ['exactly at the limit', LIMIT],
  ])('stores every byte of a file %s', async (_name, size) => {
    const content = randomBytes(size);

    expect((await upload(content, { chunked })).status).toBe(200);

    expect(stored('big.bin')).toBe(checksum(content));
    expect(s3.unfinished.size).toBe(0);
  });

  it.each([
    ['one byte', 1],
    ['far', 30 * MiB],
  ])('answers 413 and stores nothing %s over the limit', async (_name, excess) => {
    const response = await upload(randomBytes(LIMIT + excess), { chunked });

    expect(response).toEqual({
      status: 413,
      body: { error: 'Payload Too Large', message: 'File too large: the maximum upload size is 12.00 MB' },
    });
    expect(s3.calls).toContain('create');
    expect(s3.objects.size).toBe(0);
    expect(s3.unfinished.size).toBe(0);
  });

  it('answers 413 when the file is too large but fits in a single part', async () => {
    setLimit(MiB);

    expect((await upload(randomBytes(MiB + 1), { chunked })).status).toBe(413);

    expect(s3.calls).toEqual([]);
  });
});

it('keeps the existing object when an upload of the same name is refused', async () => {
  s3.objects.set('bucket/big.bin', Buffer.from('original'));

  expect((await upload(randomBytes(LIMIT + 1))).status).toBe(413);

  expect(s3.objects.get('bucket/big.bin')?.toString()).toBe('original');
});

describe('an upload that does not arrive completely', () => {
  it.each([
    ['before', 11 * MiB],
    ['after', LIMIT + 5 * MiB],
  ])('leaves nothing in S3 when the client goes away %s the limit', async (_label, size) => {
    const { socket } = start(randomBytes(size), { contentLength: 100 * MiB, unterminated: true });
    await waitFor(() => s3.partSizes.filter(Boolean).length >= 2);

    socket.destroy();

    await waitFor(() => s3.calls.includes('abort'));
    expect(s3.unfinished.size).toBe(0);
    expect(s3.objects.size).toBe(0);
  });

  it.each([0, 5, 20, 100])(
    'is stored whole or not at all when the client goes away 3 bytes before the end, after %i ms',
    async (delay) => {
      const content = randomBytes(11 * MiB);
      const { socket } = start(content, { withheld: 3 });
      await waitFor(() => s3.calls.includes('create'));
      await new Promise((resolve) => setTimeout(resolve, delay));

      socket.destroy();

      await waitFor(() => s3.calls.includes('abort') || s3.objects.size > 0);
      expect(s3.unfinished.size).toBe(0);
      expect([undefined, checksum(content)]).toContain(stored('big.bin'));
    },
  );

  it.each([
    ['short', 10],
    ['long', 11 * MiB],
  ])('is refused when a %s body stops too early', async (_label, size) => {
    const response = await upload(randomBytes(size), { unterminated: true });

    expect(response).toMatchObject({ status: 400, body: { message: expect.stringContaining('incomplete') } });
    expect(s3.objects.size).toBe(0);
    expect(s3.unfinished.size).toBe(0);
  });
});

it.each(['part', 'complete'])('leaves no unfinished upload when S3 refuses to %s', async (step) => {
  s3.fail = (operation) => (operation === step ? [403, 'AccessDenied'] : undefined);

  expect(await upload(randomBytes(LIMIT))).toMatchObject({
    status: 403,
    body: { message: 'Access denied' },
  });

  expect(s3.unfinished.size).toBe(0);
});

it.each([true, false])(
  'answers a refusal to a client that is still sending (connection closed after it: %s)',
  async (close) => {
    setLimit(64 * MiB);
    const content = randomBytes(30 * MiB);
    s3.fail = () => [404, 'NoSuchBucket'];

    expect((await upload(content, { close })).status).toBe(404);
    expect((await upload(content, { close }, 'file.exe')).status).toBe(400);
  },
  30_000, // Tens of MB: too much for the default 5 s on a busy machine
);

it('does not take an upload in progress along with its folder', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brewet-folder-test-')));
  updateLocalStoragePaths([root]);
  const temporary = path.join(root, 'folder', `.brewet-upload-${randomUUID()}.tmp`);
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(temporary, 'partial');
  fs.writeFileSync(path.join(root, 'folder', 'whole.txt'), 'whole');
  const payload = {
    source: 'local:local-0',
    destination: 's3:bucket',
    items: [{ path: 'folder', type: 'directory' }],
    deleteSource: true,
  };

  const response = await app.inject({ method: 'POST', url: '/api/transfer', payload });
  await waitFor(() => !fs.existsSync(path.join(root, 'folder', 'whole.txt')));

  expect(response.json().fileCount).toBe(1);
  expect([...s3.objects.keys()]).toEqual(['bucket/folder/whole.txt']);
  expect(fs.readFileSync(temporary, 'utf8')).toBe('partial');
  fs.rmSync(root, { recursive: true });
});

describe('part size', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brewet-parts-test-')));
    updateLocalStoragePaths([root]);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('of an upload follows the announced length', async () => {
    setLimit(500 * GiB);
    const { socket } = start(randomBytes(12 * MiB), { contentLength: 100 * GiB, unterminated: true });
    await waitFor(() => s3.partSizes.length > 0);
    socket.destroy();

    expect(s3.partSizes[0]).toBe(PART_SIZE_FOR_100_GIB);
    await waitFor(() => s3.unfinished.size === 0);
  });

  it('of an upload announced larger than the maximum size allows for no more than that', async () => {
    setLimit(60 * GiB);
    const { socket } = start(randomBytes(12 * MiB), { contentLength: 100 * GiB, unterminated: true });
    await waitFor(() => s3.partSizes.length > 0);
    socket.destroy();

    expect(s3.partSizes[0]).toBe(Math.ceil((60 * GiB) / 10_000));
    await waitFor(() => s3.unfinished.size === 0);
  });

  it('of an upload of unknown length allows for the maximum size', async () => {
    setLimit(100 * GiB);
    const content = randomBytes(12 * MiB);

    expect((await upload(content, { chunked: true })).status).toBe(200);

    expect(s3.partSizes[0]).toBe(PART_SIZE_FOR_100_GIB);
    expect(stored('big.bin')).toBe(checksum(content));
  });

  it('of a transfer from a PVC follows the file size', async () => {
    fs.closeSync(fs.openSync(path.join(root, 'huge.bin'), 'w'));
    fs.truncateSync(path.join(root, 'huge.bin'), 100 * GiB); // sparse, takes no space
    const payload = {
      source: 'local:local-0',
      destination: 's3:bucket',
      items: [{ path: 'huge.bin', type: 'file' }],
    };
    const { jobId } = (await app.inject({ method: 'POST', url: '/api/transfer', payload })).json();
    await waitFor(() => s3.partSizes.length > 0);
    await app.inject({ method: 'DELETE', url: `/api/transfer/${jobId}` });

    expect(s3.partSizes.find(Boolean)).toBe(PART_SIZE_FOR_100_GIB);
    await waitFor(() => s3.unfinished.size === 0);
  });

  it('of a copy between buckets follows the file size', async () => {
    const size = 8 * 1024 * GiB;
    const ranges: (string | undefined)[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof HeadObjectCommand) return { ContentLength: size, ETag: '"etag"' };
      if (command instanceof UploadPartCopyCommand) {
        ranges.push(command.input.CopySourceRange);
        throw new Error('one part is enough');
      }
      return { UploadId: 'id' };
    });
    const payload = {
      source: 's3:bucket',
      destination: 's3:other',
      items: [{ path: 'huge.bin', type: 'file' }],
    };
    await app.inject({ method: 'POST', url: '/api/transfer', payload });
    await waitFor(() => ranges.length > 0);

    expect(ranges[0]).toBe(`bytes=0-${Math.ceil(size / 10_000) - 1}`);
  });

  describe('of a Hugging Face import', () => {
    let huggingFace: http.Server;
    let sendFile: (res: http.ServerResponse) => void;

    beforeEach(async () => {
      huggingFace = http.createServer((req, res) => {
        if (req.url!.startsWith('/api/')) res.end('{"siblings":[{"rfilename":"model.bin"}]}');
        else sendFile(res);
      });
      await new Promise<void>((resolve) => huggingFace.listen(0, '127.0.0.1', resolve));
      jest.spyOn(https, 'request').mockImplementation(((options: any, callback: any) =>
        http.request(
          { path: options.path, host: '127.0.0.1', port: (huggingFace.address() as AddressInfo).port },
          callback,
        )) as any);
    });

    afterEach(() => new Promise((resolve) => huggingFace.close(resolve)));

    const importModel = async () => {
      const payload = { modelId: 'owner/model', destinationType: 's3', bucketName: 'bucket' };
      const url = '/api/objects/huggingface-import';
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(200);
    };

    it('follows the announced length, and a cut download leaves nothing in S3', async () => {
      sendFile = (res) => {
        res.writeHead(200, { 'content-length': 100 * GiB });
        res.write(randomBytes(12 * MiB));
        void waitFor(() => s3.partSizes.length > 0).then(() => res.destroy());
      };

      await importModel();

      await waitFor(() => s3.calls.includes('abort'));
      expect(s3.partSizes[0]).toBe(PART_SIZE_FOR_100_GIB);
      expect(s3.unfinished.size).toBe(0);
      expect(s3.objects.size).toBe(0);
    });

    it('is 16 MiB when the length is unknown', async () => {
      const content = randomBytes(20 * MiB);
      sendFile = (res) => {
        res.write(content.subarray(0, MiB));
        res.end(content.subarray(MiB));
      };

      await importModel();

      await waitFor(() => s3.objects.size > 0);
      expect(s3.partSizes).toEqual([16 * MiB, 4 * MiB]);
      expect(stored('owner/model/model.bin')).toBe(checksum(content));
    });
  });
});
