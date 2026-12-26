/** What is left of a folder that is moved, and folders that are too big or not there. */
import { promises as fs } from 'fs';
import path from 'path';
import transferRoutes from '../../src/routes/api/transfer/index';
import { Harness, listen, testRoot, until } from '../helpers/transferHarness';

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

/** All folders below a location, sorted */
async function foldersIn(location: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(mockRoot, location), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => path.relative(path.join(mockRoot, location), path.join(e.parentPath, e.name)))
    .sort();
}
const DESTINATIONS = [['S3', 's3:target', 'target'], ['PVC', 'local:local-1', 'two']] as const;

describe('the source folders of a move from a PVC', () => {
  beforeEach(async () => {
    await t.put('one/top/d/a.txt', 'A');
    await t.put('one/top/d/s/deep/b.txt', 'B');
    await fs.mkdir(path.join(mockRoot, 'one/top/d/e'));
  });

  it.each(DESTINATIONS)('are removed when they are empty, but not the one that holds the folder: %s', async (_name, to) => {
    expect((await t.run('local:local-0/top', to, ['d/'], move)).status).toBe('completed');
    expect(await foldersIn('one')).toEqual(['nested', 'top']);
  });

  it.each(DESTINATIONS)('are all created at the destination, also an empty one beside files: %s', async (_name, to, root) => {
    await t.run('local:local-0/top', to, ['d/'], move);
    const files = { [`${root}/d/a.txt`]: 'A', [`${root}/d/s/deep/b.txt`]: 'B' };
    if (root === 'two') expect(await foldersIn('two')).toEqual(['d', 'd/e', 'd/s', 'd/s/deep']);
    else Object.assign(files, { 'target/d/e/.s3keep': '' });
    expect(await t.stored()).toEqual(files);
  });

  it('stay when something new is in them', async () => {
    s3.faults['put target/d/s/deep/b.txt'] = { before: () => t.put('one/top/d/s/new.txt', 'NEW') };
    expect((await t.run('local:local-0/top', 's3:target', ['d/'], move)).status).toBe('completed');
    expect(await foldersIn('one')).toEqual(['nested', 'top', 'top/d', 'top/d/s']);
    expect((await t.stored())['one/top/d/s/new.txt']).toBe('NEW');
  });

  it('stay when a file in them was not moved', async () => {
    s3.faults['put target/d/a.txt'] = { status: 403 };
    await t.run('local:local-0/top', 's3:target', ['d/'], move);
    expect(await foldersIn('one')).toEqual(['nested', 'top', 'top/d']);
    expect((await t.stored())['one/top/d/a.txt']).toBe('A');
  });

  it('stay after a copy, and when only single files are moved', async () => {
    const before = await foldersIn('one');
    await t.run('local:local-0/top', 's3:target', ['d/']);
    await t.run('local:local-0/top/d', 's3:target', ['a.txt', 's/deep/b.txt'], move);
    expect(await foldersIn('one')).toEqual(before);
  });

  it('stay when the move is cancelled while the last file is removed', async () => {
    const { unlink } = fs;
    let id = '';
    jest.spyOn(fs, 'unlink').mockImplementation(async (p) => {
      await unlink(p);
      if (String(p).endsWith('b.txt')) await t.cancel(id);
    });
    s3.faults['put target/d/s/deep/b.txt'] = { before: () => until(() => id) };
    id = await t.start('local:local-0/top', 's3:target', ['d/'], move);
    await t.cleanup((await t.finished(id)).jobId);
    expect(await foldersIn('one')).toContain('top/d/s/deep');
  });

  it('stay when they are a storage location themselves', async () => {
    await fs.rm(path.join(mockRoot, 'one/top'), { recursive: true });
    const empty = await t.run('local:local-0', 's3:target', ['nested/'], move);
    expect(empty.error).toBe('"nested/" was copied, but its source could not be removed: it is, or contains, a storage location');
    await t.put('one/nested/x.txt', 'X');
    expect((await t.run('local:local-0', 's3:target', ['nested/'], move)).status).toBe('completed');
    expect(await foldersIn('one')).toEqual(['nested']);
  });
});

describe('the empty objects that stand for a folder in S3', () => {
  beforeEach(async () => {
    await t.put('source/d/', '');
    await t.put('source/d/.s3keep', '');
    await t.put('source/d/a.txt', 'A');
    await t.put('source/d/s/.s3keep', '');
    await t.put('source/d/s/b.txt', 'B');
    await t.put('source/d/e/.s3keep', '');
    await t.put('source/d2/.s3keep', '');
  });

  it.each(DESTINATIONS)('are removed with the last file: %s', async (_name, to, root) => {
    expect((await t.run('s3:source', to, ['d/'], move)).status).toBe('completed');
    expect(await t.stored()).toEqual({
      'source/d2/.s3keep': '',
      [`${root}/d/a.txt`]: 'A',
      [`${root}/d/s/b.txt`]: 'B',
      ...(root === 'target' && { 'target/d/e/.s3keep': '' }),
    });
    if (root === 'two') expect(await foldersIn('two')).toEqual(['d', 'd/e', 'd/s']);
  });

  it('stay when something new is in the folder', async () => {
    s3.faults['copy target/d/s/b.txt'] = { before: () => t.put('source/d/s/new.txt', 'NEW') };
    await t.run('s3:source', 's3:target', ['d/'], move);
    const left = Object.keys(await t.stored()).filter((key) => key.startsWith('source/d/'));
    expect(left.sort()).toEqual(['source/d/', 'source/d/.s3keep', 'source/d/s/.s3keep', 'source/d/s/new.txt']);
  });

  it('do not hold up a cancelled move when S3 does not answer', async () => {
    let isAsked = false;
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    s3.faults['copy target/d/s/b.txt'] = {
      before: () => {
        s3.faults['list source'] = { before: () => ((isAsked = true), answered) };
      },
    };
    const id = await t.start('s3:source', 's3:target', ['d/'], move);
    await until(() => isAsked);
    await t.cancel(id);
    await until(async () => (await t.progress(id)).files.every((f: { status: string }) => f.status !== 'active'), 1000);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 100)); // The rest ends before the test does
  });

  it('stay when they have got content meanwhile', async () => {
    s3.faults['copy target/d/s/b.txt'] = { before: () => t.put('source/d/s/.s3keep', 'CONTENT') };
    await t.run('s3:source', 's3:target', ['d/'], move);
    expect((await t.stored())['source/d/s/.s3keep']).toBe('CONTENT');
  });
});

it.each([['S3', 's3:source'], ['PVC', 'local:local-0']])('a folder that does not exist is reported: %s', async (_name, from) => {
  const job = await t.run(from, 's3:target', ['gone/'], move);
  expect(job).toMatchObject({ status: 'failed', error: 'Folder "gone/" was not transferred: it was not found' });
  expect(await t.stored()).toEqual({});
});

it('refuses more than 100,000 files in one transfer, also from several folders', async () => {
  for (let i = 0; i < 50_001; i++) {
    s3.objects.set(`source/a/${i}`, '');
    s3.objects.set(`source/b/${i}`, '');
  }
  const items = ['a', 'b'].map((name) => ({ path: name, type: 'directory' }));
  expect(await t.call('POST', '', { source: 's3:source', destination: 's3:target', items })).toEqual({
    code: 400,
    error: 'Bad Request',
    message: 'One transfer can hold up to 100,000 files. Select fewer files or folders.',
  });
}, 30_000);
