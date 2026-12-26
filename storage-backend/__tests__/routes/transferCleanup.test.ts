/** What a cancelled or failed transfer or import leaves behind, before and after its cleanup. */
import { promises as fs } from 'fs';
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import path from 'path';
import objectRoutes from '../../src/routes/api/objects/index';
import transferRoutes from '../../src/routes/api/transfer/index';
import { close, Harness, listen, testRoot, until } from '../helpers/transferHarness';

const mockRoot = testRoot();
let mockPort = 0;
jest.mock('../../src/utils/config', () =>
  jest.requireActual('../helpers/transferHarness').mockConfig(() => mockRoot, () => mockPort),
);

const t = new Harness(mockRoot);
const { s3 } = t;
const LARGE = 'x'.repeat(2_000_000);

beforeAll(async () => {
  t.app.register(transferRoutes, { prefix: '/api/transfer' });
  t.app.register(objectRoutes, { prefix: '/api/objects' });
  await t.app.ready();
  mockPort = await listen(s3.server);
});
afterAll(() => t.stop());
beforeEach(async () => {
  await t.reset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const PLACES = {
  s3: ['s3:source', 'source', 's3:target', 'target'],
  local: ['local:local-0', 'one', 'local:local-1', 'two'],
};
const ROUTES = (['s3', 'local'] as const).flatMap((from) =>
  (['s3', 'local'] as const).map((to) => [
    `${from} to ${to}`,
    { source: PLACES[from][0], from: PLACES[from][1], destination: PLACES[to][2], to: PLACES[to][3] },
  ] as const),
);
/** A file that does not exist makes the job fail, so that cleanup is allowed */
const MISSING = 'missing.txt';

describe.each(ROUTES)('cleanup after a transfer %s', (_name, { source, from, destination, to }) => {
  it('keeps a file that was skipped', async () => {
    await t.put(`${from}/a.txt`, 'NEW');
    await t.put(`${to}/a.txt`, 'OLD');
    const job = await t.run(source, destination, ['a.txt', MISSING], { conflictResolution: 'skip' });
    expect(job.files[0]).toMatchObject({ status: 'completed', result: 'skipped' });

    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 0, replaced: 0 });
    expect(await t.stored()).toEqual({ [`${from}/a.txt`]: 'NEW', [`${to}/a.txt`]: 'OLD' });
  });

  it('keeps a file that was replaced', async () => {
    await t.put(`${from}/a.txt`, 'NEW');
    await t.put(`${to}/a.txt`, 'OLD');
    const job = await t.run(source, destination, ['a.txt', MISSING]);
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 0, replaced: 1 });
    expect(await t.stored()).toEqual({ [`${from}/a.txt`]: 'NEW', [`${to}/a.txt`]: 'NEW' });
  });

  it('removes what the job added, also an empty file and a renamed one', async () => {
    await t.put(`${from}/a.txt`, 'NEW');
    await t.put(`${from}/empty.txt`, '');
    await t.put(`${from}/b.txt`, 'NEW B');
    await t.put(`${to}/b.txt`, 'OLD B');
    const before = await t.stored();
    const job = await t.run(source, destination, ['a.txt', 'empty.txt', 'b.txt', MISSING], {
      conflictResolution: 'rename',
    });
    expect(Object.keys(await t.stored())).toHaveLength(7);

    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 3, errors: 0, remaining: 0 });
    expect(await t.stored()).toEqual(before);
  });

  it('keeps a copy that was changed since, and says so', async () => {
    await t.put(`${from}/a.txt`, 'ONE');
    const job = await t.run(source, destination, ['a.txt', MISSING]);
    await t.put(`${to}/a.txt`, 'TWO');
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect(await t.stored()).toEqual({ [`${from}/a.txt`]: 'ONE', [`${to}/a.txt`]: 'TWO' });
  });

  it('keeps a file that a later job replaced', async () => {
    await t.put(`${from}/a.txt`, 'ONE');
    const first = await t.run(source, destination, ['a.txt', MISSING]);
    const second = await t.run(source, destination, ['a.txt', MISSING], { deleteSource: true });
    expect(await t.cleanup(first.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect(await t.cleanup(second.jobId)).toMatchObject({ cleaned: 0, kept: 1 });
    expect(await t.stored()).toEqual({ [`${to}/a.txt`]: 'ONE' });
  });

  it('keeps a file that was put there by hand after a later job moved the copy away', async () => {
    await t.put(`${from}/a.txt`, 'ONE');
    const first = await t.run(source, destination, ['a.txt', MISSING]);
    await t.run(destination, 's3:elsewhere', ['a.txt'], { deleteSource: true });
    await t.put(`${to}/a.txt`, 'ONE'); // The same content has the same ETag
    expect(await t.cleanup(first.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect((await t.stored())[`${to}/a.txt`]).toBe('ONE');
  });
});

describe('a file that is being written to a PVC', () => {
  const visible = async () => Object.keys(await t.stored()).filter((name) => name.startsWith('two/'));

  it.each([
    ['cancel', true],
    ['failure', false],
  ])('leaves the earlier version and no partial file after a %s', async (_name, isCancel) => {
    await t.put('source/a.bin', LARGE);
    await t.put('two/a.bin', 'OLD');
    s3.faults['get source/a.bin'] = { stall: true };
    const id = await t.start('s3:source', 'local:local-1', ['a.bin']);
    // The temporary file has received the first half
    await until(async () =>
      Object.values(await t.stored()).some((content) => content.length > 3 && content.length < LARGE.length),
    );
    expect((await t.stored())['two/a.bin']).toBe('OLD');

    if (isCancel) await t.cancel(id);
    else {
      // The lost connection is tried again
      s3.faults['get source/a.bin'] = { status: 403 };
      s3.server.closeAllConnections();
    }
    await t.finished(id);
    await t.cleanup(id);
    expect(await t.stored()).toEqual({ 'source/a.bin': LARGE, 'two/a.bin': 'OLD' });
  });

  it('is hidden until it is complete, and is not taken along by a transfer of its folder', async () => {
    await t.put('source/a.bin', LARGE);
    await t.put('two/dir/b.txt', 'B');
    s3.faults['get source/a.bin'] = { stall: true };
    const id = await t.start('s3:source', 'local:local-1/dir', ['a.bin']);
    await until(async () => (await visible()).length === 2);

    const job = await t.run('local:local-1', 's3:target', ['dir/']);
    expect(job.files.map((f: { sourcePath: string }) => f.sourcePath)).toEqual(['dir/b.txt']);
    await t.cancel(id);
    await t.cleanup(id);
    expect(await visible()).toEqual(['two/dir/b.txt']);
  });

  it('keeps the permissions of the file that it replaces', async () => {
    await t.put('source/a.txt', 'NEW');
    await t.put('two/a.txt', 'OLD');
    await fs.chmod(path.join(mockRoot, 'two/a.txt'), 0o604);
    await t.run('s3:source', 'local:local-1', ['a.txt']);
    expect((await fs.stat(path.join(mockRoot, 'two/a.txt'))).mode & 0o777).toBe(0o604);
    expect((await t.stored())['two/a.txt']).toBe('NEW');
  });

  it('replaces what a link leads to, or a link that leads nowhere', async () => {
    await t.put('source/a.txt', 'A');
    await t.put('source/b.txt', 'B');
    await t.put('two/real.txt', 'OLD');
    await fs.symlink('real.txt', path.join(mockRoot, 'two/a.txt'));
    await fs.symlink('nowhere/b.txt', path.join(mockRoot, 'two/b.txt'));
    const job = await t.run('s3:source', 'local:local-1', ['a.txt', 'b.txt', MISSING]);
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, replaced: 2 });
    expect(await fs.readlink(path.join(mockRoot, 'two/a.txt'))).toBe('real.txt');
    expect(await fs.readFile(path.join(mockRoot, 'two/real.txt'), 'utf8')).toBe('A');
    expect((await fs.lstat(path.join(mockRoot, 'two/b.txt'))).isFile()).toBe(true);
    expect(await fs.readFile(path.join(mockRoot, 'two/b.txt'), 'utf8')).toBe('B');
  });

  it('does not replace a read-only file', async () => {
    await t.put('source/a.txt', 'NEW');
    await t.put('two/a.txt', 'OLD');
    // Tests may run as root, for whom every file is writable
    const access = fs.access;
    jest.spyOn(fs, 'access').mockImplementation((async (p: string, mode?: number) => {
      if (mode === fs.constants.W_OK) throw Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES', path: p });
      return access(p, mode);
    }) as never);
    const job = await t.run('s3:source', 'local:local-1', ['a.txt'], { deleteSource: true });
    expect(job.error).toBe('"a.txt" was not transferred: access was denied');
    expect(await t.stored()).toEqual({ 'source/a.txt': 'NEW', 'two/a.txt': 'OLD' });
  });

  it.each([
    ['skip', { status: 'completed', result: 'skipped' }],
    ['rename', { status: 'failed', error: expect.stringContaining('has appeared at the destination') }],
  ])('does not replace one that appeared meanwhile: %s', async (conflictResolution, expected) => {
    await t.put('source/a.txt', 'NEW');
    s3.faults['get source/a.txt'] = { before: () => t.put('two/a.txt', 'UPLOADED') };
    const job = await t.run('s3:source', 'local:local-1', ['a.txt'], { conflictResolution, deleteSource: true });
    expect(job.files[0]).toMatchObject(expected);
    expect(await t.stored()).toEqual({ 'source/a.txt': 'NEW', 'two/a.txt': 'UPLOADED' });
  });
});

describe('unclear answers of S3', () => {
  it('keeps and reports a copy that S3 made although it answered with an error', async () => {
    await t.put('one/a.txt', 'A');
    s3.faults['put target/a.txt'] = { status: 403 };
    const job = await t.run('local:local-0', 's3:target', ['a.txt']);
    expect(job.status).toBe('failed');
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect(await t.stored()).toEqual({ 'one/a.txt': 'A', 'target/a.txt': 'A' });
  });

  it('has nothing to report when S3 refused to replace the file', async () => {
    await t.put('one/a.txt', 'A');
    await t.put('target/a.txt', 'OLD');
    s3.faults['put target/a.txt'] = { status: 403, applyAfter: Infinity };
    const job = await t.run('local:local-0', 's3:target', ['a.txt']);
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 0, replaced: 0 });
    expect((await t.stored())['target/a.txt']).toBe('OLD');
  });

  // Another key each time, because it stays in use for a while afterwards
  it.each([
    ['source delete', 'without answer', 'k1', { cut: true }],
    ['source delete', 'answered by a gateway', 'k2', { status: 504 }],
    ['cleanup', 'without answer', 'k3', { cut: true }],
    ['cleanup', 'answered by a gateway', 'k4', { status: 504 }],
  ])('sends a %s %s once, and nobody writes there while S3 may still carry it out', async (kind, _how, key, answer) => {
    const isCleanup = kind === 'cleanup';
    const place = isCleanup ? `target/${key}` : `source/${key}`;
    await t.put(`source/${key}`, 'ONE');
    await t.put(`one/${key}`, 'TWO');
    s3.faults[`delete ${place}`] = { ...answer, applyAfter: 1000 };

    const first = await t.run('s3:source', 's3:target', [key, MISSING], { deleteSource: !isCleanup });
    if (isCleanup) expect(await t.cleanup(first.jobId)).toMatchObject({ cleaned: 0, errors: 1, remaining: 1 });
    const second = await t.run('local:local-0', isCleanup ? 's3:target' : 's3:source', [key], { deleteSource: true });

    expect(second.status).toBe('completed');
    await new Promise((r) => setTimeout(r, 1200)); // Then S3 has carried it out
    expect((await t.stored())[place]).toBe('TWO');
    expect(s3.received.filter((r) => r === `delete ${place}`)).toHaveLength(1);
  }, 20_000);
});

describe('a file that gets a new name', () => {
  it('holds the new name too, and takes the old one again after waiting', async () => {
    await t.put('source/a.txt', 'A');
    await t.put('target/a.txt', 'OLD');
    await t.put('one/b.txt', 'B');
    jest.spyOn(Date, 'now').mockReturnValue(1234567890123);
    const NEW_NAME = 'a_1234567890123.txt';

    // Another transfer is writing to the new name
    await t.put(`one/${NEW_NAME}`, 'OTHER');
    let release!: () => void;
    let arrived = false;
    s3.faults[`put target/${NEW_NAME}`] = {
      before: () => {
        arrived = true;
        return new Promise<void>((r) => (release = r));
      },
    };
    const other = await t.start('local:local-0', 's3:target', [NEW_NAME]);
    await untilArrived(() => arrived);
    const id = await t.start('s3:source', 's3:target', ['a.txt'], { conflictResolution: 'rename' });
    await new Promise((r) => setTimeout(r, 200));
    expect((await t.progress(id)).files[0]).toMatchObject({ status: 'pending', destinationPath: 'a.txt' });

    release();
    jest.restoreAllMocks();
    await t.finished(other);
    const job = await t.finished(id);
    expect(job.files[0].destinationPath).toMatch(/^a_\d+\.txt$/);
    expect(await t.stored()).toMatchObject({
      'target/a.txt': 'OLD',
      [`target/${NEW_NAME}`]: 'OTHER',
      [`target/${job.files[0].destinationPath}`]: 'A',
    });
  });

  // `until` needs Date.now, which stands still above
  async function untilArrived(check: () => boolean) {
    while (!check()) await new Promise((r) => setTimeout(r, 5));
  }

  it('is held while it is written, so that nobody moves another file there', async () => {
    await t.put('source/a.txt', 'A');
    await t.put('target/a.txt', 'OLD');
    let copying = '';
    let release!: () => void;
    const answer = s3.faults;
    s3.faults = new Proxy(answer, {
      get: (_target, name: string) =>
        name.startsWith('copy target/a_')
          ? {
              before: () => {
                copying = name.slice('copy target/'.length);
                return new Promise<void>((r) => (release = r));
              },
            }
          : undefined,
    });
    const id = await t.start('s3:source', 's3:target', ['a.txt'], { conflictResolution: 'rename' });
    await until(() => copying);
    await t.put(`one/${copying}`, 'B');
    const other = await t.start('local:local-0', 's3:target', [copying], { conflictResolution: 'skip', deleteSource: true });
    await new Promise((r) => setTimeout(r, 200));
    expect((await t.progress(other)).files[0].status).toBe('pending');
    release();
    await t.finished(id);
    expect((await t.finished(other)).files[0].result).toBe('skipped');
    expect(await t.stored()).toMatchObject({ [`target/${copying}`]: 'A', [`one/${copying}`]: 'B' });
  });

  it('is what a cleanup removes that was asked for before', async () => {
    await t.put('source/a.txt', 'A');
    await t.put('target/a.txt', 'OLD');
    let cleaning: Promise<unknown> | undefined;
    s3.faults = new Proxy(s3.faults, {
      get: (_target, name: string) =>
        name.startsWith('copy target/a_')
          ? {
              before: async () => {
                await t.cancel(id);
                cleaning = t.cleanup(id);
              },
            }
          : undefined,
    });
    const id = await t.start('s3:source', 's3:target', ['a.txt'], { conflictResolution: 'rename' });
    await until(() => cleaning);
    expect(await cleaning).toMatchObject({ cleaned: 1, remaining: 0 });
    expect(await t.stored()).toEqual({ 'source/a.txt': 'A', 'target/a.txt': 'OLD' });
  });
});

describe('Hugging Face import', () => {
  let mode: 'ok' | 'stall' | 'silent' | 'cutError';
  const hub = http.createServer((req, res) => {
    if (req.url!.startsWith('/api/models/')) {
      res.end(JSON.stringify({ siblings: [{ rfilename: 'a.bin' }, { rfilename: 'b.bin' }] }));
    } else if (mode === 'cutError') {
      res.writeHead(500, { 'content-length': 100 }).write('part');
    } else if (mode !== 'silent') {
      res.writeHead(200, { 'content-length': LARGE.length });
      if (mode === 'ok' || req.url!.endsWith('a.bin')) res.end(LARGE);
      else res.write(LARGE.slice(0, 1_500_000));
    }
  });

  beforeAll(() => listen(hub));
  afterAll(() => close(hub));
  beforeEach(() => {
    jest.spyOn(https, 'request').mockImplementation(((options: http.RequestOptions, callback: never) =>
      http.request({ ...options, host: undefined, hostname: '127.0.0.1', port: (hub.address() as AddressInfo).port }, callback)) as never);
  });

  const DESTINATIONS = [
    ['S3', { destinationType: 's3', bucketName: 'target' }, 'target'],
    ['PVC', { destinationType: 'local', localLocationId: 'local-1' }, 'two'],
  ] as const;

  async function startImport(destination: object): Promise<string> {
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/objects/huggingface-import',
      payload: { modelId: 'o/m', prefix: 'm', ...destination },
    });
    return response.json().jobId;
  }

  it.each(DESTINATIONS)('keeps earlier files and removes the others after a cancel: %s', async (_name, destination, to) => {
    mode = 'stall';
    await t.put(`${to}/m/b.bin`, 'OLD');
    const id = await startImport(destination);
    await until(async () => {
      const { files } = await t.progress(id);
      return files[0].status === 'completed' && files[1].loaded > 1_000_000;
    });
    await t.cancel(id);
    expect(await t.cleanup(id)).toMatchObject({ cleaned: 1, remaining: 0 });
    expect(await t.stored()).toEqual({ [`${to}/m/b.bin`]: 'OLD' });
  });

  it.each(DESTINATIONS)('says which files it replaced, and does not delete them: %s', async (_name, destination, to) => {
    mode = 'stall';
    await t.put(`${to}/m/a.bin`, 'OLD');
    const id = await startImport(destination);
    await until(async () => (await t.progress(id)).files[0].status === 'completed');
    await t.cancel(id);
    expect(await t.cleanup(id)).toMatchObject({ cleaned: 0, replaced: 1, remaining: 0 });
    expect((await t.progress(id)).files[0].result).toBe('replaced');
    expect(await t.stored()).toEqual({ [`${to}/m/a.bin`]: LARGE });
  });

  it.each(DESTINATIONS)('frees the queue after a cancel when the server never answers: %s', async (_name, destination, to) => {
    mode = 'silent';
    const id = await startImport(destination);
    await new Promise((r) => setTimeout(r, 100));
    await t.cancel(id);
    const cleaned = await Promise.race([
      t.cleanup(id),
      new Promise((r) => setTimeout(r, 2000, 'cleanup is blocked')),
    ]);
    expect(cleaned).toMatchObject({ cleaned: 0, remaining: 0 });

    await t.put('source/m/a.bin', 'A');
    expect((await t.run('s3:source', to === 'two' ? 'local:local-1' : 's3:target', ['m/a.bin'])).status).toBe('completed');
  });

  describe('that stops sending half-way', () => {
    beforeEach(() => {
      mode = 'stall';
      const realSetInterval = global.setInterval;
      jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms: number) =>
        realSetInterval(fn, ms === 10_000 ? 50 : ms)) as never);
    });

    it.each(DESTINATIONS)('fails, and leaves the earlier file: %s', async (_name, destination, to) => {
      await t.put(`${to}/m/b.bin`, 'OLD');
      const started = Date.now();
      const job = await t.finished(await startImport(destination));
      expect(Date.now() - started).toBeGreaterThan(250); // Not after the first check without data
      expect(job).toMatchObject({ status: 'failed', completedFiles: 1, error: '"b.bin" was not transferred: HuggingFace stopped sending data' });
      expect(await t.stored()).toEqual({ [`${to}/m/a.bin`]: LARGE, [`${to}/m/b.bin`]: 'OLD' });
    });

    it('is not blamed for a destination that takes no more data', async () => {
      mode = 'ok';
      const { open } = fs;
      jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        const { createWriteStream } = handle;
        handle.createWriteStream = (options) => {
          const stream = createWriteStream.call(handle, options);
          const write = stream._write.bind(stream);
          let isFirst = true;
          stream._writev = undefined;
          stream._write = (...chunk) => {
            setTimeout(() => write(...chunk), isFirst ? 800 : 0);
            isFirst = false;
          };
          return stream;
        };
        return handle;
      });
      const job = await t.finished(await startImport(DESTINATIONS[1][1]));
      expect(job.status).toBe('completed');
      expect((await t.stored())['two/m/a.bin']).toBe(LARGE);
    });
  });

  it.each(['silent', 'cutError'] as const)('gives up when there is no complete first answer: %s', async (how) => {
    mode = how;
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms: number) =>
      realSetTimeout(fn, ms === 60_000 ? 100 : ms)) as never);
    const id = await startImport({ destinationType: 'local', localLocationId: 'local-1' });
    const job = await t.finished(id);
    expect(job).toMatchObject({ status: 'failed', failedFiles: 2 });
    if (how === 'silent') expect(job.files[0].error).toBe('"a.bin" was not transferred: HuggingFace did not answer in time');
    expect(await t.stored()).toEqual({});
  });
});
