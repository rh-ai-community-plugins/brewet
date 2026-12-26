/** Files that somebody else changes during a transfer, and S3 services that say little about versions. */
import { promises as fs } from 'fs';
import path from 'path';
import transferRoutes from '../../src/routes/api/transfer/index';
import { TransferFileJob } from '../../src/utils/transferQueue';
import { JobWrites, writeDestination } from '../../src/utils/transferWrites';
import { Harness, listen, testRoot } from '../helpers/transferHarness';

const mockRoot = testRoot();
let mockPort = 0;
jest.mock('../../src/utils/config', () =>
  jest.requireActual('../helpers/transferHarness').mockConfig(() => mockRoot, () => mockPort),
);

const t = new Harness(mockRoot);
const { s3 } = t;
const move = { deleteSource: true };

beforeAll(async () => {
  t.app.register(transferRoutes, { prefix: '/api/transfer' });
  await t.app.ready();
  mockPort = await listen(s3.server);
});
afterAll(() => t.stop());
beforeEach(async () => {
  await t.reset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** Replaces a file by one of the same size. On a PVC the time of the last change stays the same too. */
async function change(place: string): Promise<void> {
  if (!/^(one|two)\//.test(place)) return t.put(place, 'NEW');
  await fs.writeFile(path.join(mockRoot, place), 'NEW');
  await fs.utimes(path.join(mockRoot, place), 1000, 1000);
}

describe('a source that changes during a move', () => {
  const KEPT = '"a.txt" was copied, but the source changed meanwhile and was kept';

  it.each([
    ['S3 to S3', 's3:source', 's3:target', 'copy target/a.txt'],
    ['S3 to PVC', 's3:source', 'local:local-1', 'get source/a.txt'],
    ['PVC to S3', 'local:local-0', 's3:target', 'put target/a.txt'],
    ['PVC to PVC', 'local:local-0', 'local:local-1', undefined],
  ])('is kept, with the copy: %s', async (_name, source, destination, operation) => {
    const from = source.startsWith('s3') ? 'source/a.txt' : 'one/a.txt';
    const to = destination.startsWith('s3') ? 'target/a.txt' : 'two/a.txt';
    await t.put(from, 'OLD');
    if (from.startsWith('one')) await fs.utimes(path.join(mockRoot, from), 1000, 1000);
    if (operation) {
      s3.faults[operation] = { before: () => change(from) };
    } else {
      const { link } = fs;
      jest.spyOn(fs, 'link').mockImplementationOnce(async (...args) => {
        await change(from);
        return link(...args);
      });
    }

    const id = await t.start(source, destination, ['a.txt'], move);
    expect(await t.finished(id)).toMatchObject({ status: 'failed', error: KEPT });
    expect(await t.cleanup(id)).toMatchObject({ cleaned: 0, kept: 1 });
    const stored = await t.stored();
    expect(stored[from]).toBe('NEW');
    expect(stored[to]).toBeDefined();
  });

  it('is kept when it changes right before the delete, if S3 has conditional deletes', async () => {
    await t.put('source/a.txt', 'OLD');
    s3.faults['delete source/a.txt'] = { before: () => change('source/a.txt') };
    expect((await t.run('s3:source', 's3:target', ['a.txt'], move)).error).toBe(KEPT);
    expect(await t.stored()).toEqual({ 'source/a.txt': 'NEW', 'target/a.txt': 'OLD' });
  });

  it.each(['ignored', 'refused'] as const)('is moved when nothing changes and conditional deletes are %s', async (how) => {
    s3.conditionalDelete = how;
    await t.put('source/a.txt', 'OLD');
    expect((await t.run('s3:source', 's3:target', ['a.txt'], move)).status).toBe('completed');
    expect(await t.stored()).toEqual({ 'target/a.txt': 'OLD' });
  });

  it('does not take the removal of another hard link for a change', async () => {
    await t.put('one/a.txt', 'A');
    await fs.link(path.join(mockRoot, 'one/a.txt'), path.join(mockRoot, 'one/b.txt'));
    s3.faults['put target/a.txt'] = {
      before: () => fs.rm(path.join(mockRoot, 'one/b.txt')),
    };
    expect((await t.run('local:local-0', 's3:target', ['a.txt'], move)).status).toBe('completed');
    expect(await t.stored()).toEqual({ 'target/a.txt': 'A' });
  });
});

describe('an S3 service without ETags', () => {
  beforeEach(() => (s3.hasNoEtags = true));

  it('can still be moved from', async () => {
    await t.put('source/a.txt', 'OLD');
    expect((await t.run('s3:source', 's3:target', ['a.txt'], move)).status).toBe('completed');
    expect(await t.stored()).toEqual({ 'target/a.txt': 'OLD' });
  });

  it.each([
    ['of the same size, written later', 'NEW', 1],
    ['of another size, written in the same second', 'LONGER', 0],
  ])('keeps a changed source %s', async (_name, content, time) => {
    await t.put('source/a.txt', 'OLD');
    s3.faults['copy target/a.txt'] = {
      before: async () => {
        await t.put('source/a.txt', content);
        s3.times.set('source/a.txt', time);
      },
    };
    expect((await t.run('s3:source', 's3:target', ['a.txt'], move)).error).toContain('the source changed meanwhile');
    expect((await t.stored())['source/a.txt']).toBe(content);
  });

  it('keeps every object in a cleanup, because it may be of somebody else', async () => {
    await t.put('source/a.txt', 'A');
    const id = await t.start('s3:source', 's3:target', ['a.txt', 'missing.txt']);
    await t.finished(id);
    await t.put('target/a.txt', 'OF SOMEBODY ELSE');
    expect(await t.cleanup(id)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect((await t.stored())['target/a.txt']).toBe('OF SOMEBODY ELSE');
  });
});

it('does not clean up a file that another transfer has moved to where the copy was', async () => {
  await t.put('source/a.txt', 'A');
  const first = await t.start('s3:source', 's3:target', ['a.txt', 'missing.txt']);
  await t.finished(first);
  await t.run('s3:target', 's3:elsewhere', ['a.txt'], move);
  // Fails in part, so that this transfer can be cleaned up too, and its copy stays noted
  await t.run('s3:elsewhere', 's3:target', ['a.txt', 'missing.txt'], move);
  s3.objects.delete('source/a.txt');
  expect(await t.cleanup(first)).toMatchObject({ cleaned: 0, remaining: 1 });
  expect(await t.stored()).toEqual({ 'target/a.txt': 'A' });
});

it('keeps the source when the file system reports a full disk only at the end', async () => {
  await t.put('source/a.txt', 'A');
  const { open } = fs;
  jest.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      throw Object.assign(new Error('ENOSPC: no space left on device, close'), { code: 'ENOSPC', syscall: 'close' });
    };
    return handle;
  });
  expect((await t.run('s3:source', 'local:local-1', ['a.txt'], move)).status).toBe('failed');
  expect(await t.stored()).toEqual({ 'source/a.txt': 'A' });
});

describe('writeDestination', () => {
  const place = { type: 'local' as const, locationId: 'local-1', path: 'a.txt' };
  const newFile = (sourcePath: string): TransferFileJob => ({
    sourcePath, destinationPath: 'a.txt', size: 1, status: 'active', loaded: 0,
  });
  const options = () => ({ existing: undefined, mayReplace: true, writes: new JobWrites() });
  const content = (text: string) => (tempPath: string) => fs.writeFile(tempPath, text);

  // As on a volume that ignores case, where the names of one file have different keys
  it.each([['after each other', false], ['at the same time', true]])(
    'does not replace a file of the same job that has another name: %s',
    async (_name, isAtOnce) => {
      const shared = options();
      const { link } = fs;
      jest.spyOn(fs, 'link').mockImplementation(async (...args) => {
        await link(...args);
        await new Promise((resolve) => setTimeout(resolve, 50)); // The other file may look at it now
      });
      const write = (name: string) =>
        writeDestination(newFile(name), place, `key of ${name}`, new AbortController().signal, shared, content(name));
      const first = write('a.txt');
      if (!isAtOnce) await first;
      const outcomes = await Promise.allSettled([first, write('A.txt')]);
      const failed = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
      expect(failed.map((o) => o.reason.message)).toEqual([
        expect.stringContaining('it would replace another file of this transfer'),
      ]);
      const winner = outcomes[0].status === 'fulfilled' ? 'a.txt' : 'A.txt';
      expect(await t.stored()).toEqual({ 'two/a.txt': winner });
    },
  );

  it.each(['before the start', 'during the write'])('changes nothing after a cancel %s', async (when) => {
    await t.put('two/a.txt', 'OLD');
    const controller = new AbortController();
    if (when === 'before the start') controller.abort();
    const write = jest.fn(async (tempPath: string) => {
      await fs.writeFile(tempPath, 'NEW');
      controller.abort();
    });
    await expect(
      writeDestination(newFile('b.txt'), place, 'key', controller.signal, options(), write),
    ).rejects.toThrow('Cancelled');
    expect(write).toHaveBeenCalledTimes(when === 'before the start' ? 0 : 1);
    expect(await t.stored()).toEqual({ 'two/a.txt': 'OLD' });
  });
});
