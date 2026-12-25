/** Transfers of which a part fails, and folders without files. */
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

const exists = (place: string) => fs.stat(path.join(mockRoot, place)).then(() => true, () => false);

it('names the first errors and counts the others', async () => {
  const names = Array.from({ length: 300 }, (_, i) => `missing-${i}.txt`);
  const job = await t.run('local:local-0', 'local:local-1', names);
  expect(job.failedFiles).toBe(300);
  expect(job.error).toBe(
    `${names.slice(0, 5).map((n) => `"${n}" was not transferred: the file was not found`).join('; ')}; and 295 more`,
  );
  expect(job.files[299].error).toBe('"missing-299.txt" was not transferred: the file was not found');
});

describe('a folder that cannot be read', () => {
  const refuseFolder = () => {
    const readdir = fs.readdir;
    jest.spyOn(fs, 'readdir').mockImplementation((async (p: string, options: object) => {
      if (p.endsWith('/locked')) throw Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES', path: p });
      return readdir(p, options as never);
    }) as never);
  };

  it('fails alone on a PVC, and is no conflict', async () => {
    await t.put('one/d/a.txt', 'A');
    await t.put('one/d/locked/b.txt', 'B');
    await t.put('one/d/sub/c.txt', 'C');
    refuseFolder();
    const items = [{ path: 'd', type: 'directory' }];
    expect(await t.call('POST', '/check-conflicts', { source: 'local:local-0', destination: 's3:target', items })).toEqual(
      { code: 200, conflicts: [], nonConflicting: expect.arrayContaining(['d/a.txt', 'd/sub/c.txt']) },
    );
    const job = await t.run('local:local-0', 's3:target', ['d/'], { deleteSource: true });
    expect(job).toMatchObject({
      status: 'failed',
      completedFiles: 2,
      failedFiles: 1,
      error: 'Folder "d/locked/" was not transferred: access was denied',
    });
    jest.restoreAllMocks();
    expect(await t.stored()).toEqual({ 'target/d/a.txt': 'A', 'target/d/sub/c.txt': 'C', 'one/d/locked/b.txt': 'B' });
  });

  it('fails alone on S3', async () => {
    await t.put('source/a.txt', 'A');
    s3.faults['list source'] = { status: 403 };
    const job = await t.run('s3:source', 'local:local-1', ['d/', 'a.txt'], { deleteSource: true });
    expect(job).toMatchObject({ completedFiles: 1, error: 'Folder "d/" was not transferred: access was denied' });
    expect(await t.stored()).toEqual({ 'two/a.txt': 'A' });
  });
});

describe('a folder without files', () => {
  it('is moved from a PVC to S3', async () => {
    await fs.mkdir(path.join(mockRoot, 'one/empty'));
    const job = await t.run('local:local-0', 's3:target', ['empty/'], { deleteSource: true });
    expect(job).toMatchObject({ status: 'completed', completedFiles: 1 });
    expect(await exists('one/empty')).toBe(false);
    expect(await t.stored()).toEqual({ 'target/empty/.s3keep': '' });
  });

  it('is moved with its empty subfolders', async () => {
    await fs.mkdir(path.join(mockRoot, 'one/d/e1'), { recursive: true });
    await fs.mkdir(path.join(mockRoot, 'one/d/e2'));
    const job = await t.run('local:local-0', 's3:target', ['d/'], { deleteSource: true });
    expect(job.status).toBe('completed');
    expect(await t.stored()).toEqual({ 'target/d/e1/.s3keep': '', 'target/d/e2/.s3keep': '' });
  });

  it('is moved between PVCs, but not onto itself', async () => {
    await fs.mkdir(path.join(mockRoot, 'one/empty'));
    expect((await t.run('local:local-0', 'local:local-0', ['empty/'], { deleteSource: true })).status).toBe('completed');
    expect(await exists('one/empty')).toBe(true);
    expect((await t.run('local:local-0', 'local:local-1', ['empty/'], { deleteSource: true })).status).toBe('completed');
    expect([await exists('one/empty'), await exists('two/empty')]).toEqual([false, true]);
  });

  it.each([
    ['S3', 's3:target', { 'target/d/.s3keep': '' }],
    ['PVC', 'local:local-1', {}],
  ])('is moved from S3 with its marker: %s', async (_name, destination, expected) => {
    await t.put('source/d/.s3keep', '');
    expect((await t.run('s3:source', destination, ['d/'], { deleteSource: true })).status).toBe('completed');
    expect(await t.stored()).toEqual(expected);
    if (destination.startsWith('local')) expect(await exists('two/d')).toBe(true);
  });

  it('is kept when it holds something that is not transferred', async () => {
    await fs.mkdir(path.join(mockRoot, 'one/d'));
    await fs.symlink('/nowhere', path.join(mockRoot, 'one/d/link'));
    const job = await t.run('local:local-0', 's3:target', ['d/'], { deleteSource: true });
    expect(job.error).toBe('"d/" was copied, but its source could not be removed: the folder is not empty');
    expect(await fs.readdir(path.join(mockRoot, 'one/d'))).toEqual(['link']);
  });
});
