/**
 * Moves that are cancelled, fail or are cleaned up at any moment. The tests keep real state (stored
 * S3 keys, files in temporary directories) and look at which files are left, not at which calls were made.
 */
import { createHash } from 'crypto';
import Fastify, { FastifyInstance } from 'fastify';
import { mkdtempSync, promises as fs, realpathSync } from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { mockClient } from 'aws-sdk-client-mock';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import https from 'https';
import objectRoutes from '../../src/routes/api/objects/index';
import transferRoutes from '../../src/routes/api/transfer/index';
import { forgetWrites } from '../../src/utils/transferWrites';
import { TransferJob, transferQueue } from '../../src/utils/transferQueue';

const mockRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'brewet-move-')));

jest.mock('../../src/utils/config', () => {
  const { S3Client: Client } = require('@aws-sdk/client-s3');
  const client = new Client({ region: 'us-east-1' });
  return {
    getS3Config: () => ({ s3Client: client }),
    getMaxConcurrentTransfers: () => 4,
    getHFConfig: () => '',
    getProxyConfig: () => ({ httpProxy: '', httpsProxy: '' }),
    // The third location is a folder of the first one
    getLocalStoragePaths: () => ['one', 'two', 'one/nested'].map((d) => `${mockRoot}/${d}`),
  };
});

type Gate = { reached: Promise<void>; open: () => void; pass: () => Promise<void> };
function gate(): Gate {
  let arrive!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((r) => (arrive = r));
  const opened = new Promise<void>((r) => (open = r));
  return { reached, open, pass: () => (arrive(), opened) };
}

const s3Mock = mockClient(S3Client);
const objects = new Map<string, string>();
/** Called before and after an operation on the stored objects, for example "copy s3-dest/a.txt" */
let before: Record<string, () => Promise<void> | void>;
let after: Record<string, () => Promise<void> | void>;
let gates: Gate[];
let app: FastifyInstance;

const closedGate = () => {
  const g = gate();
  gates.push(g);
  return g;
};

async function operation<T>(name: string, fn: () => T): Promise<T> {
  await before[name]?.();
  const result = fn();
  await after[name]?.();
  return result;
}

function read(id: string): string {
  const content = objects.get(id);
  if (content === undefined) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
  return content;
}

const etag = (content: string) => `"${createHash('md5').update(content).digest('hex')}"`;

beforeAll(async () => {
  app = Fastify();
  app.register(transferRoutes, { prefix: '/api/transfer' });
  app.register(objectRoutes, { prefix: '/api/objects' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await fs.rm(mockRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  before = {};
  after = {};
  gates = [];
  objects.clear();
  const { jobs } = transferQueue as unknown as { jobs: Map<string, TransferJob> };
  forgetWrites(new Set([...jobs.values()].flatMap((job) => job.files)));
  jobs.clear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const dir of ['one', 'two']) await fs.rm(path.join(mockRoot, dir), { recursive: true, force: true });
  await fs.mkdir(path.join(mockRoot, 'one/nested'), { recursive: true });
  await fs.mkdir(path.join(mockRoot, 'two'));

  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).callsFake((i) => {
    const content = read(`${i.Bucket}/${i.Key}`);
    return { ContentLength: content.length, ETag: etag(content) };
  });
  s3Mock.on(ListObjectsV2Command).callsFake((i) => ({
    Contents: [...objects]
      .filter(([id]) => id.startsWith(`${i.Bucket}/${i.Prefix}`))
      .map(([id, content]) => ({ Key: id.substring(i.Bucket.length + 1), Size: content.length })),
  }));
  s3Mock.on(CopyObjectCommand).callsFake((i) =>
    operation(`copy ${i.Bucket}/${i.Key}`, () => {
      const content = read(decodeURIComponent(i.CopySource));
      objects.set(`${i.Bucket}/${i.Key}`, content);
      return { CopyObjectResult: { ETag: etag(content) } };
    }),
  );
  s3Mock.on(PutObjectCommand).callsFake(async (i) => {
    const chunks: Buffer[] = [];
    for await (const chunk of Readable.from(i.Body)) chunks.push(Buffer.from(chunk));
    return operation(`put ${i.Bucket}/${i.Key}`, () => {
      const content = Buffer.concat(chunks).toString();
      objects.set(`${i.Bucket}/${i.Key}`, content);
      return { ETag: etag(content) };
    });
  });
  s3Mock.on(GetObjectCommand).callsFake((i) =>
    operation(`get ${i.Bucket}/${i.Key}`, () => ({ Body: Readable.from([Buffer.from(read(`${i.Bucket}/${i.Key}`))]) })),
  );
  s3Mock.on(DeleteObjectCommand).callsFake((i) =>
    operation(`delete ${i.Bucket}/${i.Key}`, () => {
      objects.delete(`${i.Bucket}/${i.Key}`);
      return {};
    }),
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  gates.forEach((g) => g.open());
});

const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  (await app.inject({ method, url: `/api/transfer${url}`, payload })).json();
const progress = (id: string) => call('GET', `/${id}`);
const cancel = (id: string) => call('DELETE', `/${id}`);
const cleanup = (id: string) => call('POST', `/${id}/cleanup`);

async function start(source: string, destination: string, names: string[], options: object = {}): Promise<string> {
  const items = names.map((name) => ({ path: name, type: 'file' }));
  return (await call('POST', '', { source, destination, items, deleteSource: true, ...options })).jobId;
}

async function until(check: () => unknown): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out');
}

const finished = (id: string) => until(async () => !['queued', 'active'].includes((await progress(id)).status));
const fileOf = async (id: string, name: string) =>
  (await progress(id)).files.find((f: { sourcePath: string }) => f.sourcePath === name);
const moved = (id: string, name: string) => until(async () => (await fileOf(id, name)).status === 'completed');

/** Everything that is stored, as { "s3-source/a.txt": "content", "one/b.txt": "content" } */
async function stored(): Promise<Record<string, string>> {
  const files = await fs.readdir(mockRoot, { recursive: true, withFileTypes: true });
  const local = await Promise.all(
    files
      .filter((f) => f.isFile())
      .map(async (f) => {
        const p = path.join(f.parentPath, f.name);
        return [path.relative(mockRoot, p), await fs.readFile(p, 'utf8')];
      }),
  );
  return { ...Object.fromEntries(objects), ...Object.fromEntries(local) };
}

async function put(place: string, content: string): Promise<void> {
  if (place.startsWith('s3-')) objects.set(place, content);
  else await fs.writeFile(path.join(mockRoot, place), content);
}

describe('cleanup after a cancelled move', () => {
  it.each([
    ['S3 to S3', 's3:s3-source', 's3:s3-dest', 's3-source', 's3-dest', 'copy s3-dest/slow.txt'],
    ['S3 to local', 's3:s3-source', 'local:local-1', 's3-source', 'two', 'get s3-source/slow.txt'],
    ['local to S3', 'local:local-0', 's3:s3-dest', 'one', 's3-dest', 'put s3-dest/slow.txt'],
  ])('keeps the moved file: %s', async (_name, source, destination, from, to, slowOperation) => {
    await put(`${from}/a.txt`, 'A');
    await put(`${from}/slow.txt`, 'SLOW');
    const slow = closedGate();
    before[slowOperation] = slow.pass;

    const id = await start(source, destination, ['a.txt', 'slow.txt']);
    await slow.reached;
    await moved(id, 'a.txt');
    await cancel(id);
    const cleaning = cleanup(id); // While slow.txt is still being copied
    slow.open();

    await cleaning;
    await cleanup(id);
    expect(await stored()).toEqual({ [`${to}/a.txt`]: 'A', [`${from}/slow.txt`]: 'SLOW' });
  });

  it('keeps the moved file: local to local, when another file fails', async () => {
    await put('one/a.txt', 'A');
    const id = await start('local:local-0', 'local:local-1', ['a.txt', 'missing.txt']);
    await finished(id);
    expect((await progress(id)).status).toBe('failed');

    await cleanup(id);
    expect(await stored()).toEqual({ 'two/a.txt': 'A' });
  });

  it('removes the copies of a cancelled copy, also one that lands after the cancel', async () => {
    await put('s3-source/a.txt', 'A');
    await put('s3-source/slow.txt', 'SLOW');
    const slow = closedGate();
    before['copy s3-dest/slow.txt'] = slow.pass;
    const id = await start('s3:s3-source', 's3:s3-dest', ['a.txt', 'slow.txt'], { deleteSource: false });
    await slow.reached;
    await moved(id, 'a.txt');
    await cancel(id);
    slow.open();
    await cleanup(id);
    expect(await stored()).toEqual({ 's3-source/a.txt': 'A', 's3-source/slow.txt': 'SLOW' });
  });
});

describe('cancel around the source delete', () => {
  it('does not remove the source when the cancel arrives before the copy has finished', async () => {
    await put('s3-source/a.txt', 'A');
    const copied = closedGate();
    after['copy s3-dest/a.txt'] = copied.pass; // Written, but the answer is not here yet
    const id = await start('s3:s3-source', 's3:s3-dest', ['a.txt']);
    await copied.reached;
    await cancel(id);
    const cleaning = cleanup(id);
    copied.open();
    await cleaning;

    expect(await fileOf(id, 'a.txt')).toMatchObject({ status: 'cancelled' });
    expect((await fileOf(id, 'a.txt')).sourceRemoval).toBeUndefined();
    expect(await stored()).toEqual({ 's3-source/a.txt': 'A' });
  });

  it('keeps the destination and reports the move when the cancel arrives during the source delete', async () => {
    await put('s3-source/a.txt', 'A');
    const deleting = closedGate();
    before['delete s3-source/a.txt'] = deleting.pass;
    const id = await start('s3:s3-source', 's3:s3-dest', ['a.txt']);
    await deleting.reached;
    await cancel(id);
    expect(await fileOf(id, 'a.txt')).toMatchObject({ status: 'active', sourceRemoval: 'started' });

    const cleaning = cleanup(id);
    deleting.open();
    await cleaning;
    expect(await fileOf(id, 'a.txt')).toMatchObject({ status: 'completed', sourceRemoval: 'done' });
    expect(await stored()).toEqual({ 's3-dest/a.txt': 'A' });
  });

  it.each([
    // Two names, because the path stays in use for a while afterwards
    ['happened anyway', 'after', 'a1.txt', ['s3-dest/a1.txt']],
    ['did not happen', 'before', 'a2.txt', ['s3-dest/a2.txt', 's3-source/a2.txt']],
  ])('keeps the destination when the source delete reports an error but %s', async (_name, when, name, expected) => {
    await put(`s3-source/${name}`, 'A');
    (when === 'after' ? after : before)[`delete s3-source/${name}`] = () => {
      throw Object.assign(new Error('InternalError'), { $metadata: { httpStatusCode: 500 } });
    };
    const id = await start('s3:s3-source', 's3:s3-dest', [name]);
    await finished(id);
    await cleanup(id);

    expect(await stored()).toEqual(Object.fromEntries(expected.map((place) => [place, 'A'])));
    expect(await progress(id)).toMatchObject({ status: 'failed', error: `"${name}" was copied, but it is not known whether its source was removed` });
    expect(await fileOf(id, name)).toMatchObject({ sourceRemoval: 'failed' });
  });
});

describe('move onto itself', () => {
  it.each([
    ['S3, overwrite', 's3:s3-source', 's3:s3-source', 's3-source/a.txt', 'overwrite'],
    ['S3, skip', 's3:s3-source', 's3:s3-source', 's3-source/a.txt', 'skip'],
    ['local, overwrite', 'local:local-0', 'local:local-0', 'one/a.txt', 'overwrite'],
    ['through another location, overwrite', 'local:local-0/nested', 'local:local-2', 'one/nested/a.txt', 'overwrite'],
    ['through another location, skip', 'local:local-0/nested', 'local:local-2', 'one/nested/a.txt', 'skip'],
  ])('keeps the file: %s', async (_name, source, destination, place, conflictResolution) => {
    await put(place, 'A');
    // The missing file makes the job fail, so that cleanup is allowed
    const id = await start(source, destination, ['a.txt', 'missing/x.txt'], { conflictResolution });
    await finished(id);
    await cleanup(id);
    expect((await stored())[place]).toBe('A');
    const name = source.endsWith('nested') ? 'nested/a.txt' : 'a.txt';
    expect(await fileOf(id, name)).toMatchObject(
      conflictResolution === 'skip'
        ? { status: 'completed' }
        : { status: 'failed', error: `"${name}" was not transferred: source and destination are the same file` },
    );
  });

  it('gives the file a new name with "rename"', async () => {
    await put('one/a.txt', 'A');
    await finished(await start('local:local-0', 'local:local-0', ['a.txt'], { conflictResolution: 'rename' }));
    const left = Object.entries(await stored());
    expect(left).toEqual([[expect.stringMatching(/^one\/a_\d+\.txt$/), 'A']]);
  });
});

describe('failed source delete', () => {
  it('says that the source could not be removed when S3 refuses', async () => {
    await put('s3-source/a.txt', 'A');
    before['delete s3-source/a.txt'] = () => {
      throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    };
    const id = await start('s3:s3-source', 's3:s3-dest', ['a.txt']);
    await finished(id);
    expect((await progress(id)).error).toBe(
      '"a.txt" was copied, but its source could not be removed: access was denied',
    );
  });

  it('does not show the absolute path of a local source, also after a cancel', async () => {
    await put('one/a.txt', 'A');
    const deleting = closedGate();
    jest.spyOn(fs, 'unlink').mockImplementationOnce(async (p) => {
      await deleting.pass();
      throw Object.assign(new Error(`EACCES: unlink ${p}`), { code: 'EACCES', syscall: 'unlink', path: p });
    });
    const id = await start('local:local-0', 'local:local-1', ['a.txt']);
    await deleting.reached;
    await cancel(id);
    deleting.open();
    await cleanup(id);
    expect(await fileOf(id, 'a.txt')).toMatchObject({
      status: 'failed',
      error: '"a.txt" was copied, but its source could not be removed: access was denied',
    });
    expect(await stored()).toEqual({ 'one/a.txt': 'A', 'two/a.txt': 'A' });
  });
});

describe('several jobs or entries for the same destination', () => {
  /** A copy job that has copied a.txt and is then cancelled */
  async function cancelledCopy(): Promise<string> {
    await put('s3-source/a.txt', 'A');
    await put('s3-source/slow.txt', 'SLOW');
    const slow = closedGate();
    before['copy s3-dest/slow.txt'] = slow.pass;
    const id = await start('s3:s3-source', 's3:s3-dest', ['a.txt', 'slow.txt'], { deleteSource: false });
    await slow.reached;
    await moved(id, 'a.txt');
    await cancel(id);
    slow.open();
    return id;
  }

  it('keeps a file moved by a later job when the first cleanup comes late', async () => {
    const first = await cancelledCopy();
    await finished(await start('s3:s3-source', 's3:s3-dest', ['a.txt']));
    await cleanup(first);
    expect((await stored())['s3-dest/a.txt']).toBe('A');
  });

  it('keeps a file copied by a later job when cleanup is repeated', async () => {
    const first = await cancelledCopy();
    await cleanup(first);
    await finished(await start('s3:s3-source', 's3:s3-dest', ['a.txt'], { deleteSource: false }));
    objects.delete('s3-source/a.txt'); // By the user
    await cleanup(first);
    expect((await stored())['s3-dest/a.txt']).toBe('A');
  });

  it('keeps a file moved again while the cleanup of the first job is still deleting it', async () => {
    const first = await cancelledCopy();
    const deleting = closedGate();
    before['delete s3-dest/a.txt'] = deleting.pass;
    const cleaning = cleanup(first);
    await deleting.reached;

    const second = await start('s3:s3-source', 's3:s3-dest', ['a.txt']);
    // Time to copy the file and remove its source, if nothing holds it back
    await new Promise((r) => setTimeout(r, 50));
    deleting.open();
    await cleaning;
    await finished(second);
    expect((await stored())['s3-dest/a.txt']).toBe('A');
    expect((await progress(second)).status).toBe('completed');
  });

  it('keeps a file that is listed twice in one move', async () => {
    await put('s3-source/a.txt', 'A');
    const id = await start('s3:s3-source', 'local:local-1', ['a.txt', 'a.txt']);
    await finished(id);
    await cleanup(id);
    expect(await stored()).toEqual({ 'two/a.txt': 'A' });
  });

  it('protects a moved file after its own job is forgotten, without keeping that job', async () => {
    const first = await cancelledCopy();
    // As if the first job were still running: it was cancelled only now
    const job = transferQueue.getJob(first)!;
    job.completedAt = undefined;
    const second = await start('s3:s3-source', 's3:s3-dest', ['a.txt']);
    await finished(second);

    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 2 * 60 * 60 * 1000);
    await put('s3-source/other.txt', 'O');
    await finished(await start('s3:s3-source', 's3:s3-other', ['other.txt']));
    expect(transferQueue.getJob(second)).toBeUndefined();

    expect(await cleanup(first)).toMatchObject({ remaining: 1 });
    expect((await stored())['s3-dest/a.txt']).toBe('A');
  });

  it('recognizes one volume behind two locations', async () => {
    // Stands for a volume that is mounted twice: both folders have the same device and inode
    const stat = fs.stat;
    jest.spyOn(fs, 'stat').mockImplementation(((p: string, options: object) =>
      stat(p === path.join(mockRoot, 'two') ? path.join(mockRoot, 'one') : p, options as never)) as never);
    await put('s3-source/a.txt', 'A');
    await put('s3-source/slow.txt', 'SLOW');
    const slow = closedGate();
    before['get s3-source/slow.txt'] = slow.pass;
    const first = await start('s3:s3-source', 'local:local-0', ['a.txt', 'slow.txt'], { deleteSource: false });
    await slow.reached;
    await moved(first, 'a.txt');
    await cancel(first);
    slow.open();
    await finished(await start('s3:s3-source', 'local:local-1', ['a.txt']));

    await cleanup(first);
    expect((await stored())['one/a.txt']).toBe('A');
  });

  it('removes a copy again when the file was moved there and away before', async () => {
    await put('s3-source/a.txt', 'A');
    await finished(await start('s3:s3-source', 's3:s3-dest', ['a.txt']));
    await finished(await start('s3:s3-dest', 's3:s3-source', ['a.txt']));
    const id = await cancelledCopy();
    expect(await cleanup(id)).toMatchObject({ remaining: 0 });
    expect(await stored()).toEqual({ 's3-source/a.txt': 'A', 's3-source/slow.txt': 'SLOW' });
  });
});

describe('a file that is written where another move removes its source', () => {
  /** Moves "OLD" away from s3-b, with the delete of its source under way */
  async function movingAway(): Promise<{ id: string; deleting: Gate }> {
    await put('s3-b/a.txt', 'OLD');
    const deleting = closedGate();
    before['delete s3-b/a.txt'] = deleting.pass;
    const id = await start('s3:s3-b', 's3:s3-c', ['a.txt']);
    await deleting.reached;
    return { id, deleting };
  }
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it.each([['move', true], ['copy', false]])('is not deleted: %s', async (_name, deleteSource) => {
    const { id, deleting } = await movingAway();
    await put('s3-a/a.txt', 'NEW');
    const second = await start('s3:s3-a', 's3:s3-b', ['a.txt'], { deleteSource });
    await settle();
    deleting.open();
    await Promise.all([finished(id), finished(second)]);
    expect(await stored()).toMatchObject({ 's3-b/a.txt': 'NEW', 's3-c/a.txt': 'OLD' });
  });

  it('is not deleted after the move was cancelled', async () => {
    const { id, deleting } = await movingAway();
    await cancel(id);
    await put('s3-a/a.txt', 'NEW');
    const second = await start('s3:s3-a', 's3:s3-b', ['a.txt']);
    await settle();
    deleting.open();
    await finished(second);
    expect(await stored()).toEqual({ 's3-b/a.txt': 'NEW', 's3-c/a.txt': 'OLD' });
  });

  it('is not deleted: Hugging Face import', async () => {
    const { deleting } = await movingAway();
    jest.spyOn(https, 'request').mockImplementation(((options: { path: string }, respond: (res: unknown) => void) => {
      const isInfo = options.path.startsWith('/api/');
      const text = isInfo ? JSON.stringify({ siblings: [{ rfilename: 'a.txt' }] }) : 'MODEL';
      const response = Object.assign(Readable.from([Buffer.from(text)]), {
        statusCode: 200, headers: { 'content-length': String(text.length) },
      });
      return { on: () => undefined, end: () => respond(response) };
    }) as never);
    const { jobId } = (await app.inject({
      method: 'POST', url: '/api/objects/huggingface-import',
      payload: { modelId: 'o/m', destinationType: 's3', bucketName: 's3-b', prefix: '.' },
    })).json();
    await settle();
    deleting.open();
    await finished(jobId);
    expect(await stored()).toEqual({ 's3-b/a.txt': 'MODEL', 's3-c/a.txt': 'OLD' });
  });

  it('does not deadlock when files are moved in both directions', async () => {
    const names = ['1', '2', '3', '4', '5', '6'];
    for (const n of names) await put(`one/${n}`, n);
    for (const n of names) await put(`two/${n}`, n);
    await Promise.all([
      start('local:local-0', 'local:local-1', names),
      start('local:local-1', 'local:local-0', [...names].reverse()),
    ].map(async (id) => finished(await id)));
    expect(new Set(Object.values(await stored()))).toEqual(new Set(names));
  });
});

describe('waiting for a path', () => {
  it('leaves the queue to other files, and can be cancelled at once', async () => {
    const names = ['1', '2', '3', '4', '5'];
    for (const n of names) await put(`s3-source/${n}`, n);
    const stuck = closedGate();
    before['copy s3-dest/1'] = stuck.pass;
    const first = await start('s3:s3-source', 's3:s3-dest', ['1']);
    await stuck.reached;

    // As many as the queue runs at once
    const waiting = await start('s3:s3-source', 's3:s3-dest', ['1', '1', '1', '1']);
    const other = await start('s3:s3-source', 's3:s3-other', ['5']);
    await finished(other);
    expect((await progress(other)).status).toBe('completed');
    expect((await progress(waiting)).files.map((f: { status: string }) => f.status)).toEqual(Array(4).fill('pending'));

    await cancel(waiting);
    expect((await progress(waiting)).cancelledFiles).toBe(4);
    stuck.open();
    await finished(first);
    expect(await cleanup(waiting)).toMatchObject({ cleaned: 0, remaining: 0 });
    expect((await stored())['s3-dest/1']).toBe('1');
  });

  it('does not start a PVC to PVC transfer that was cancelled before', async () => {
    await put('one/a.txt', 'NEW');
    await put('two/a.txt', 'OLD');
    const checking = closedGate();
    const realpath = fs.realpath;
    const id = await start('local:local-0', 'local:local-1', ['a.txt']);
    jest.spyOn(fs, 'realpath').mockImplementation((async (p: string) => {
      await checking.pass();
      return realpath(p);
    }) as never);
    await checking.reached;
    await cancel(id);
    checking.open();
    await new Promise((r) => setTimeout(r, 200)); // Time to transfer the file
    expect(await stored()).toEqual({ 'one/a.txt': 'NEW', 'two/a.txt': 'OLD' });
  });
});
