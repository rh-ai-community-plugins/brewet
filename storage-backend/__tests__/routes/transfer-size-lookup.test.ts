import Fastify, { FastifyInstance } from 'fastify';
import nodeFs, { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { mockClient } from 'aws-sdk-client-mock';
import {
  S3Client,
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';
import transferRoutes from '../../src/routes/api/transfer/index';
import { TransferProgress } from '../../src/utils/transferQueue';

const mockStorageRoot = path.join(os.tmpdir(), `brewet-size-lookup-${process.pid}`);

jest.mock('../../src/utils/config', () => {
  const { S3Client } = require('@aws-sdk/client-s3');
  const client = new S3Client({ region: 'us-east-1' });
  return {
    getS3Config: () => ({ s3Client: client }),
    getMaxConcurrentTransfers: () => 2,
    getLocalStoragePaths: () => [mockStorageRoot],
  };
});

const SIX_GB = 6 * 1024 * 1024 * 1024;

interface FakeObject {
  content: string;
  /** Announced size, for objects too big to hold in memory */
  size?: number;
  etag?: string;
}

const s3Mock = mockClient(S3Client);

/** The fake S3: "bucket/key" to object. */
const objects = new Map<string, FakeObject>();
/** Runs after a successful HeadObject answer, to change things behind the transfer's back. */
let afterHead: (id: string) => void;
/** Runs after each part copy. */
let afterPart: () => void;
/** "bucket/key" to the error HeadObject answers with. */
const headErrors = new Map<string, Error>();
/** "bucket/key" of the objects whose size is missing in responses. */
const sizeless = new Set<string>();

const httpError = (status: number, name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

const find = (id: string): FakeObject => {
  const object = objects.get(id);
  if (!object) throw httpError(404, 'NotFound', 'UnknownError');
  return object;
};
const sizeOf = (id: string, o: FakeObject) =>
  sizeless.has(id) ? undefined : o.size ?? Buffer.byteLength(o.content);

const put = (id: string, content: string, extra: Partial<FakeObject> = {}) =>
  objects.set(id, { content, ...extra });
const content = (id: string) => objects.get(id)?.content;

function installFakeS3(): void {
  s3Mock.on(HeadObjectCommand).callsFake(({ Bucket, Key }) => {
    const id = `${Bucket}/${Key}`;
    const error = headErrors.get(id);
    if (error) throw error;
    const object = find(id);
    const response = { ContentLength: sizeOf(id, object), ETag: object.etag, LastModified: new Date(0) };
    afterHead(id);
    return response;
  });
  s3Mock.on(ListObjectsV2Command).callsFake(({ Bucket, Prefix }) => ({
    Contents: [...objects]
      .filter(([id]) => id.startsWith(`${Bucket}/${Prefix}`))
      .map(([id, o]) => ({ Key: id.substring(Bucket.length + 1), Size: sizeOf(id, o) })),
  }));
  s3Mock.on(PutObjectCommand).callsFake(({ Bucket, Key, Body }) => {
    put(`${Bucket}/${Key}`, Buffer.from(Body ?? '').toString());
    return {};
  });
  s3Mock.on(CopyObjectCommand).callsFake(({ Bucket, Key, CopySource }) => {
    objects.set(`${Bucket}/${Key}`, { ...find(decodeURIComponent(CopySource)) });
    return {};
  });
  s3Mock.on(GetObjectCommand).callsFake(({ Bucket, Key }) => ({
    Body: Readable.from([Buffer.from(find(`${Bucket}/${Key}`).content)]),
  }));
  s3Mock.on(DeleteObjectCommand).callsFake(({ Bucket, Key }) => {
    objects.delete(`${Bucket}/${Key}`);
    return {};
  });
  s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'upload' });
  s3Mock.on(UploadPartCopyCommand).callsFake(() => {
    afterPart();
    return { CopyPartResult: { ETag: '"part"' } };
  });
  s3Mock.on(CompleteMultipartUploadCommand).callsFake(({ Bucket, Key }) => {
    put(`${Bucket}/${Key}`, 'assembled', { etag: '"assembled-2"' });
    return { ETag: '"assembled-2"' };
  });
  s3Mock.on(AbortMultipartUploadCommand).resolves({});
}

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  app.register(transferRoutes, { prefix: '/api/transfer' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  await fs.mkdir(mockStorageRoot, { recursive: true });
  objects.clear();
  headErrors.clear();
  sizeless.clear();
  afterHead = () => undefined;
  afterPart = () => undefined;
  s3Mock.reset();
  installFakeS3();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(mockStorageRoot, { recursive: true, force: true });
});

interface TransferOptions {
  source?: string;
  destination?: string;
  type?: 'file' | 'directory';
  deleteSource?: boolean;
}

/** Moves (copies then deletes, unless told otherwise) the items and waits for the end of the job. */
async function move(
  paths: string[],
  {
    source = 's3:source-bucket',
    destination = 's3:dest-bucket/out',
    type = 'file',
    deleteSource = true,
  }: TransferOptions = {},
): Promise<TransferProgress> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/transfer',
    payload: { source, destination, items: paths.map((p) => ({ path: p, type })), deleteSource },
  });
  expect(response.statusCode).toBe(200);
  const { jobId } = response.json();

  for (let i = 0; i < 200; i++) {
    const progress = (await app.inject({ url: `/api/transfer/${jobId}` })).json() as TransferProgress;
    if (progress.status === 'completed' || progress.status === 'failed') return progress;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The transfer did not end');
}

describe('move of a file whose size cannot be read', () => {
  it.each([
    ['access refused', httpError(403, '403', 'secret-internal-host'), 'access was denied'],
    ['server error', httpError(503, 'SlowDown', 'secret-internal-host'), 'its size could not be read'],
    [
      'connection error',
      Object.assign(new Error('connect ECONNREFUSED secret-internal-host'), { code: 'ECONNREFUSED' }),
      'its size could not be read',
    ],
  ])('S3 to S3, %s: fails that file only and keeps everything', async (_name, error, reason) => {
    put('source-bucket/bad.txt', 'precious');
    put('source-bucket/good.txt', 'good');
    put('dest-bucket/out/bad.txt', 'previous');
    headErrors.set('source-bucket/bad.txt', error);

    const progress = await move(['bad.txt', 'good.txt']);

    expect(content('source-bucket/bad.txt')).toBe('precious');
    expect(content('dest-bucket/out/bad.txt')).toBe('previous');
    expect(content('dest-bucket/out/good.txt')).toBe('good');
    expect(content('source-bucket/good.txt')).toBeUndefined();

    expect(progress).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
    expect(progress.error).toBe(`"bad.txt" was not transferred: ${reason}`);
    expect(JSON.stringify(progress)).not.toContain('secret-internal-host');
  });

  it('does not create an empty object for a source that does not exist', async () => {
    const progress = await move(['missing.txt']);

    expect([...objects.keys()]).toEqual([]);
    expect(progress.status).toBe('failed');
    expect(progress.error).toBe('"missing.txt" was not transferred: the file was not found');
  });

  it('treats a size missing in the HeadObject response as unknown, not as zero', async () => {
    put('source-bucket/a.txt', 'precious');
    sizeless.add('source-bucket/a.txt');

    const progress = await move(['a.txt']);

    expect([...objects.keys()]).toEqual(['source-bucket/a.txt']);
    expect(progress.status).toBe('failed');
  });

  it('treats a size missing in a folder listing as unknown, not as zero', async () => {
    put('source-bucket/dir/a.txt', 'precious');
    put('source-bucket/dir/b.txt', 'good');
    sizeless.add('source-bucket/dir/a.txt');

    const progress = await move(['dir'], { type: 'directory' });

    expect([...objects.keys()].sort()).toEqual(['dest-bucket/out/dir/b.txt', 'source-bucket/dir/a.txt']);
    expect(progress).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
  });

  it('S3 to local: writes nothing and keeps the source', async () => {
    put('source-bucket/bad.txt', 'precious');
    headErrors.set('source-bucket/bad.txt', httpError(403, '403', 'x'));

    const progress = await move(['bad.txt'], { destination: 'local:local-0' });

    expect(content('source-bucket/bad.txt')).toBe('precious');
    expect(await fs.readdir(mockStorageRoot)).toEqual([]);
    expect(progress.status).toBe('failed');
  });

  it('local to S3: one unreadable file in a folder does not stop the others', async () => {
    // Backslashes are refused by the path validation, so this file cannot be read
    await fs.mkdir(path.join(mockStorageRoot, 'dir'));
    await fs.writeFile(path.join(mockStorageRoot, 'dir', 'bad\\name.txt'), 'precious');
    await fs.writeFile(path.join(mockStorageRoot, 'dir', 'good.txt'), 'good');

    const progress = await move(['dir'], { source: 'local:local-0', type: 'directory' });

    expect(progress).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
    expect(progress.error).not.toContain(mockStorageRoot);
    expect([...objects.keys()]).toEqual(['dest-bucket/out/dir/good.txt']);
    expect(await fs.readdir(path.join(mockStorageRoot, 'dir'))).toEqual(['bad\\name.txt']);
  });

  it('local to S3: does not write a folder marker for a missing path ending with a slash', async () => {
    const progress = await move(['gone/'], { source: 'local:local-0' });

    expect([...objects.keys()]).toEqual([]);
    expect(progress.status).toBe('failed');
  });
});

/** Makes one fs call fail for one file, as the tests may run as root. The message is the real one. */
function failFs(call: 'stat' | 'open' | 'unlink' | 'realpath', fileName: string, code: string): void {
  const absolute = path.join(mockStorageRoot, fileName);
  const error = Object.assign(new Error(`${code}: some error, ${call} '${absolute}'`), {
    code,
    syscall: call,
    path: absolute,
  });
  if (call === 'open') {
    // A read stream reports a failed open through its "error" event
    const original = nodeFs.createReadStream;
    jest.spyOn(nodeFs, 'createReadStream').mockImplementation(((file: string) =>
      file === absolute
        ? new Readable({ read() { this.destroy(error); } })
        : original(file)) as typeof nodeFs.createReadStream);
    return;
  }
  const original = fs[call] as (...args: unknown[]) => Promise<unknown>;
  jest.spyOn(fs, call).mockImplementation((async (file: string, ...rest: unknown[]) => {
    if (file === absolute) throw error;
    return original.call(fs, file, ...rest);
  }) as never);
}

describe('local source file that cannot be read', () => {
  const local = { source: 'local:local-0' };

  beforeEach(async () => {
    await fs.writeFile(path.join(mockStorageRoot, 'bad.txt'), 'precious');
    await fs.writeFile(path.join(mockStorageRoot, 'good.txt'), 'good');
  });

  const checkConflicts = async (item: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/transfer/check-conflicts',
        payload: { ...local, destination: 's3:dest-bucket/out', items: [{ path: item, type: 'file' }] },
      })
    ).json();

  it.each([
    ['stat', 'EACCES', 'access was denied'],
    ['realpath', 'EACCES', 'access was denied'],
    ['stat', 'ENOENT', 'the file was not found'],
    ['stat', 'EIO', 'its size could not be read'],
  ] as const)('size lookup, %s fails with %s: %s', async (call, code, reason) => {
    failFs(call, 'bad.txt', code);
    put('dest-bucket/out/bad.txt', 'previous');

    expect((await checkConflicts('bad.txt')).conflicts).toEqual([
      { path: 'bad.txt', sourceSize: null, destinationSize: 8 },
    ]);
    const progress = await move(['bad.txt', 'good.txt'], local);

    expect(progress).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
    expect(progress.error).toBe(`"bad.txt" was not transferred: ${reason}`);
    expect(content('dest-bucket/out/bad.txt')).toBe('previous');
    expect(await fs.readdir(mockStorageRoot)).toEqual(['bad.txt']);
  });

  it.each([
    ['s3:dest-bucket/out', 'EACCES', 'access was denied'],
    ['s3:dest-bucket/out', 'ENOENT', 'the file was not found'],
    ['s3:dest-bucket/out', 'EIO', 'storage error (EIO)'],
    ['local:local-0/out', 'EACCES', 'access was denied'],
  ])('read to %s fails with %s: %s', async (destination, code, reason) => {
    failFs('open', 'bad.txt', code);

    const progress = await move(['bad.txt', 'good.txt'], { ...local, destination });

    expect(progress).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
    expect(progress.error).toBe(`"bad.txt" was not transferred: ${reason}`);
    expect(JSON.stringify(progress)).not.toContain(mockStorageRoot);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(mockStorageRoot));
    expect(await fs.readFile(path.join(mockStorageRoot, 'bad.txt'), 'utf8')).toBe('precious');
    expect(content('dest-bucket/out/bad.txt')).toBeUndefined();
  });

  it('says that the file was copied when only the removal of the source fails', async () => {
    failFs('unlink', 'bad.txt', 'EACCES');

    const progress = await move(['bad.txt'], local);

    expect(content('dest-bucket/out/bad.txt')).toBe('precious');
    expect(progress.error).toBe(
      '"bad.txt" was copied, but its source could not be removed: access was denied',
    );
  });
});

describe('move of empty files and folders', () => {
  it('copies an empty local folder as exactly one empty marker', async () => {
    await fs.mkdir(path.join(mockStorageRoot, 'empty-dir'));

    const progress = await move(['empty-dir'], {
      source: 'local:local-0',
      type: 'directory',
      deleteSource: false,
    });

    expect(progress.status).toBe('completed');
    expect([...objects]).toEqual([['dest-bucket/out/empty-dir/.s3keep', { content: '' }]]);
  });

  it('moves a real zero-byte object', async () => {
    put('source-bucket/empty.txt', '');

    const progress = await move(['empty.txt']);

    expect([...objects]).toEqual([['dest-bucket/out/empty.txt', { content: '' }]]);
    expect(progress.status).toBe('completed');
  });

  it('writes a marker for an empty S3 folder', async () => {
    put('source-bucket/empty-dir/', '');
    const progress = await move(['empty-dir'], { type: 'directory' });

    expect([...objects]).toEqual([['dest-bucket/out/empty-dir/.s3keep', { content: '' }]]);
    expect(progress.status).toBe('completed');
  });
});

describe('move of an object that changes after its size was read', () => {
  it('keeps the content of an object that was empty at first', async () => {
    put('source-bucket/a.txt', '');
    afterHead = () => put('source-bucket/a.txt', 'new content');

    await move(['a.txt']);

    expect(content('dest-bucket/out/a.txt')).toBe('new content');
  });

  it.each([
    ['grows before the copy', { size: SIX_GB + 1, etag: '"1"' }, 'afterHead'],
    ['grows during the copy', { size: SIX_GB + 1, etag: '"1"' }, 'afterPart'],
    ['is replaced by one of the same size during the copy', { size: SIX_GB, etag: '"2"' }, 'afterPart'],
  ])('fails, and keeps the source, when an object above 5 GB %s', async (_name, changed, when) => {
    put('source-bucket/huge.bin', 'old', { size: SIX_GB, etag: '"1"' });
    const change = () => void put('source-bucket/huge.bin', 'new', changed);
    if (when === 'afterHead') afterHead = change;
    else afterPart = change;

    const progress = await move(['huge.bin']);

    expect([...objects.keys()]).toEqual(['source-bucket/huge.bin']);
    expect(content('source-bucket/huge.bin')).toBe('new');
    expect(progress.status).toBe('failed');
    expect(progress.error).toBe('"huge.bin" was not transferred: the file changed during the transfer');
    // No unfinished upload is left behind
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(
      s3Mock.commandCalls(CreateMultipartUploadCommand).length,
    );
  });

  describe.each(['before', 'after'])('size check %s a copy above 5 GB', (when) => {
    const breakHead = (change: () => void) => {
      put('source-bucket/huge.bin', 'old', { size: SIX_GB, etag: '"1"' });
      if (when === 'before') afterHead = change;
      else afterPart = change;
    };

    it.each([
      [403, 'access was denied'],
      [404, 'the file was not found'],
      [503, 'its size could not be read'],
    ])('refused with %i: %s', async (status, reason) => {
      breakHead(() => headErrors.set('source-bucket/huge.bin', httpError(status, 'x', 'UnknownError')));

      const progress = await move(['huge.bin']);

      expect(progress.error).toBe(`"huge.bin" was not transferred: ${reason}`);
      expect([...objects.keys()]).toEqual(['source-bucket/huge.bin']);
    });

    it('does not claim that the file changed when the size is missing', async () => {
      breakHead(() => sizeless.add('source-bucket/huge.bin'));

      const progress = await move(['huge.bin']);

      expect(progress.error).toBe('"huge.bin" was not transferred: its size could not be read');
      expect([...objects.keys()]).toEqual(['source-bucket/huge.bin']);
    });
  });

  it('retries after a network error in the size check', async () => {
    put('source-bucket/huge.bin', 'old', { size: SIX_GB, etag: '"1"' });
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    afterHead = () => {
      afterHead = () => undefined;
      headErrors.set('source-bucket/huge.bin', reset);
      setTimeout(() => headErrors.clear(), 300);
    };

    expect((await move(['huge.bin'])).status).toBe('completed');
  });

  it('can clean up a large copy when another file fails', async () => {
    put('source-bucket/huge.bin', 'old', { size: SIX_GB, etag: '"1"' });
    const { jobId } = await move(['huge.bin', 'missing.txt'], { deleteSource: false });
    const cleanup = await app.inject({ method: 'POST', url: `/api/transfer/${jobId}/cleanup` });
    expect(cleanup.json()).toMatchObject({ cleaned: 1, remaining: 0 });
    expect([...objects.keys()]).toEqual(['source-bucket/huge.bin']);
  });

  it('still moves an unchanged object above 5 GB', async () => {
    put('source-bucket/huge.bin', 'old', { size: SIX_GB, etag: '"1"' });

    const progress = await move(['huge.bin']);

    expect(progress.status).toBe('completed');
    expect([...objects.keys()]).toEqual(['dest-bucket/out/huge.bin']);
  });
});

describe('POST /check-conflicts with an unreadable source file', () => {
  it('answers for every file and does not claim a size of zero', async () => {
    put('source-bucket/bad.txt', 'precious');
    put('source-bucket/good.txt', 'good');
    put('source-bucket/empty.txt', '');
    put('dest-bucket/out/bad.txt', 'previous');
    put('dest-bucket/out/empty.txt', 'previous');
    headErrors.set('source-bucket/bad.txt', httpError(403, '403', 'x'));

    const response = await app.inject({
      method: 'POST',
      url: '/api/transfer/check-conflicts',
      payload: {
        source: 's3:source-bucket',
        destination: 's3:dest-bucket/out',
        items: ['bad.txt', 'good.txt', 'empty.txt'].map((p) => ({ path: p, type: 'file' })),
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      conflicts: [
        { path: 'bad.txt', sourceSize: null, destinationSize: 8 },
        { path: 'empty.txt', sourceSize: 0, destinationSize: 8 },
      ],
      nonConflicting: ['good.txt'],
    });
  });

  it('answers for a local folder holding an unreadable file', async () => {
    await fs.mkdir(path.join(mockStorageRoot, 'dir'));
    await fs.writeFile(path.join(mockStorageRoot, 'dir', 'bad\\name.txt'), 'precious');

    const response = await app.inject({
      method: 'POST',
      url: '/api/transfer/check-conflicts',
      payload: {
        source: 'local:local-0',
        destination: 's3:dest-bucket/out',
        items: [{ path: 'dir', type: 'directory' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().nonConflicting).toEqual(['dir/bad\\name.txt']);
  });
});
