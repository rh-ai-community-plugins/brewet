/** Transfers that must not lose or overwrite a file because something could not be checked, or overlaps. */
import { promises as fs } from 'fs';
import path from 'path';
import transferRoutes from '../../src/routes/api/transfer/index';
import { Harness, listen, testRoot } from '../helpers/transferHarness';

const mockRoot = testRoot();
let mockPort = 0;
jest.mock('../../src/utils/config', () =>
  jest.requireActual('../helpers/transferHarness').mockConfig(() => mockRoot, () => mockPort),
);

const t = new Harness(mockRoot);
const { s3 } = t;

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

describe('a destination that cannot be checked', () => {
  const REFUSED = { status: 403, applyAfter: Infinity };
  const request = (source: string, destination: string, names: string[]) => ({
    source,
    destination,
    items: names.map((name) => ({ path: name, type: 'file' })),
  });

  it('is reported by the conflict check', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await t.put(`source/${name}`, name);
    await t.put('target/a.txt', 'OLD');
    await t.put('target/b.txt', 'OLD');
    s3.faults['head target/a.txt'] = REFUSED;

    const result = await t.call('POST', '/check-conflicts', request('s3:source', 's3:target', ['a.txt', 'b.txt', 'c.txt']));
    expect(result).toEqual({
      code: 200,
      conflicts: [{ path: 'b.txt', sourceSize: 5, destinationSize: 3 }],
      nonConflicting: ['c.txt'],
      unchecked: ['a.txt'],
    });
  });

  it.each(['skip', 'rename'])('fails only that file, and replaces nothing, with "%s"', async (conflictResolution) => {
    for (const name of ['a.txt', 'b.txt']) await t.put(`source/${name}`, name);
    await t.put('target/a.txt', 'OLD');
    s3.faults['head target/a.txt'] = REFUSED;

    const job = await t.run('s3:source', 's3:target', ['a.txt', 'b.txt'], { conflictResolution, deleteSource: true });
    expect(job).toMatchObject({
      status: 'failed',
      completedFiles: 1,
      error:
        '"a.txt" was not transferred: Brewet could not check whether it already exists at the destination (access was denied)',
    });
    expect(await t.stored()).toEqual({ 'source/a.txt': 'a.txt', 'target/a.txt': 'OLD', 'target/b.txt': 'b.txt' });
  });

  it('fails the file on a PVC too', async () => {
    await t.put('source/a.txt', 'NEW');
    await t.put('two/a.txt', 'OLD');
    const lstat = fs.lstat;
    jest.spyOn(fs, 'lstat').mockImplementation((async (p: string, options: object) => {
      if (p === path.join(mockRoot, 'two/a.txt')) throw Object.assign(new Error(`EIO ${p}`), { code: 'EIO', path: p });
      return lstat(p, options as never);
    }) as never);
    const items = request('s3:source', 'local:local-1', ['a.txt']);
    expect(await t.call('POST', '/check-conflicts', items)).toMatchObject({ unchecked: ['a.txt'], nonConflicting: [] });
    const job = await t.run('s3:source', 'local:local-1', ['a.txt'], { conflictResolution: 'skip', deleteSource: true });
    expect(job.error).toContain('could not check whether it already exists');
    expect(job.error).not.toContain(mockRoot);
    jest.restoreAllMocks();
    expect(await t.stored()).toEqual({ 'source/a.txt': 'NEW', 'two/a.txt': 'OLD' });
  });

  it('can still be overwritten, but cleanup does not touch the file', async () => {
    await t.put('one/a.txt', 'NEW');
    s3.faults['head target/a.txt'] = REFUSED;
    const job = await t.run('local:local-0', 's3:target', ['a.txt', 'missing.txt']);
    expect(job.completedFiles).toBe(1);
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    s3.faults = {};
    expect(await t.cleanup(job.jobId)).toMatchObject({ cleaned: 0, remaining: 1 });
    expect((await t.stored())['target/a.txt']).toBe('NEW');
  });
});

describe('files with the name of a folder marker', () => {
  it('are moved to a PVC, unless they are empty and named exactly .s3keep', async () => {
    await t.put('source/d/.s3keep', '');
    await t.put('source/d/notes.s3keep', 'notes');
    await t.put('source/d/empty.s3keep', '');
    await t.put('source/d/sub/.s3keep', 'not a marker');
    await t.put('source/single.s3keep', 'single');
    const job = await t.run('s3:source', 'local:local-1', ['d/', 'single.s3keep'], { deleteSource: true });
    expect(job).toMatchObject({ status: 'completed', completedFiles: 4 });
    expect(await t.stored()).toEqual({
      'source/d/.s3keep': '',
      'two/d/notes.s3keep': 'notes',
      'two/d/empty.s3keep': '',
      'two/d/sub/.s3keep': 'not a marker',
      'two/single.s3keep': 'single',
    });
  });

  it('never replaces a file with a marker', async () => {
    await fs.mkdir(path.join(mockRoot, 'one/d'));
    await t.put('target/d/.s3keep', 'CONTENT');
    const job = await t.run('local:local-0', 's3:target', ['d/']);
    expect(job.status).toBe('completed');
    expect(await t.stored()).toEqual({ 'target/d/.s3keep': 'CONTENT' });
  });

  it('writes the folders of S3, which are empty objects, as folders to a PVC', async () => {
    await t.put('source/d/sub/', '');
    await t.put('source/d/sub/a.txt', 'A');
    const job = await t.run('s3:source', 'local:local-1', ['d/'], { deleteSource: true });
    expect(job.status).toBe('completed');
    expect(await t.stored()).toEqual({ 'two/d/sub/a.txt': 'A' });
  });
});

describe('a folder that is moved or copied into itself', () => {
  beforeEach(async () => {
    for (const root of ['source', 'one']) {
      await t.put(`${root}/d/x`, 'OUTER');
      await t.put(`${root}/d/d/x`, 'INNER');
    }
    await t.put('one/nested/n/x', 'N');
  });

  it.each([
    ['S3', 's3:source', 's3:source/d', 'd'],
    ['S3, slash at the end', 's3:source/', 's3:source/d/', 'd/'],
    ['S3, deeper', 's3:source', 's3:source/d/new/folder', 'd'],
    ['PVC', 'local:local-0', 'local:local-0/d', 'd'],
    ['PVC, slash at the end', 'local:local-0/', 'local:local-0/d/', 'd/'],
    ['PVC, new folder', 'local:local-0', 'local:local-0/d/new/folder', 'd'],
    ['PVC, through another location', 'local:local-0', 'local:local-2/n', 'nested'],
    ['PVC, through a link', 'local:local-0', 'local:local-0/link', 'd'],
  ])('is refused: %s', async (_name, source, destination, name) => {
    await fs.symlink(path.join(mockRoot, 'one/d/d'), path.join(mockRoot, 'one/link'));
    const before = await t.stored();
    const payload = { source, destination, items: [{ path: name, type: 'directory' }], deleteSource: true };
    for (const url of ['/check-conflicts', '']) {
      expect(await t.call('POST', url, payload)).toMatchObject({
        code: 400,
        message: `"${name}" cannot be moved or copied into itself or one of its subfolders`,
      });
    }
    expect(await t.stored()).toEqual(before);
  });

  it('is not confused with a folder whose name starts the same', async () => {
    expect((await t.run('s3:source', 's3:source/d2', ['d/'])).status).toBe('completed');
    expect((await t.run('local:local-0', 'local:local-0/d2', ['d/'])).status).toBe('completed');
  });
});

it.each([
  ['S3', 's3:source', 'source'],
  ['PVC', 'local:local-0', 'one'],
])('does not replace a file that is itself to be moved by the same transfer: %s', async (_name, place, root) => {
  // d/d/x would replace d/x before that one is moved to x
  await t.put(`${root}/d/x`, 'OUTER');
  await t.put(`${root}/d/d/x`, 'INNER');
  const job = await t.run(`${place}/d`, place, ['d/', 'x'], { deleteSource: true });
  expect(job).toMatchObject({ failedFiles: 1, completedFiles: 1 });
  expect(job.error).toBe('"d/d/x" was not transferred: it would replace "d/x", which is part of the same transfer');
  expect(await t.stored()).toEqual({ [`${root}/x`]: 'OUTER', [`${root}/d/d/x`]: 'INNER' });
});

it.each([
  ['S3', 's3:target', 'target'],
  ['PVC', 'local:local-1', 'two'],
])('gives different names to different files that are renamed in the same moment: %s', async (_name, destination, root) => {
  await t.put(`${root}/a.txt`, 'OLD');
  for (const dir of ['1', '2', '3']) await t.put(`source/${dir}/a.txt`, dir);
  jest.spyOn(Date, 'now').mockReturnValue(1234567890123);
  const ids = await Promise.all(
    ['1', '2', '3'].map((dir) =>
      t.start(`s3:source/${dir}`, destination, ['a.txt'], { conflictResolution: 'rename', deleteSource: true }),
    ),
  );
  for (let i = 0; i < 400; i++) {
    const jobs = await Promise.all(ids.map((id) => t.progress(id)));
    if (jobs.every((job) => job.status === 'completed')) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(Object.values(await t.stored()).sort()).toEqual(['1', '2', '3', 'OLD']);
});
