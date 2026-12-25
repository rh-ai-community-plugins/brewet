/** What deleting an S3 object or folder removes (#212) */
import Fastify, { FastifyInstance } from 'fastify';
import objectsRoutes from '../../src/routes/api/objects/index';
import { updateS3Config } from '../../src/utils/config';
import { FakeS3 } from '../helpers/fakeS3';

const s3 = new FakeS3();
let app: FastifyInstance;

const BUCKET = [
  'report',
  'report.pdf',
  'report-2025/a.txt',
  'report/inside.txt',
  'folder/',
  'folder/a.txt',
  'folder/sub/',
  'folder/sub/b & c.txt',
  'folder2/c.txt',
  'folder.txt',
  'my file',
  'my file (copy).txt',
  'отчёт',
  'отчёт за год.pdf',
  '报告',
  '报告/一.txt',
];

const remove = (key: string) =>
  app.inject({ method: 'DELETE', url: `/objects/bucket/${Buffer.from(key).toString('base64url')}` });
const left = () => [...s3.stored].sort();
const without = (...keys: string[]) => BUCKET.filter((k) => !keys.includes(k)).sort();

beforeAll(async () => {
  updateS3Config('test', 'test', 'us-east-1', await s3.start(), '');
  app = Fastify();
  await app.register(objectsRoutes, { prefix: '/objects' });
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

beforeEach(() => s3.reset(BUCKET));

describe('deleting an object', () => {
  it.each(['report', 'my file', 'отчёт', '报告', 'folder.txt', 'folder/a.txt', 'folder/sub/b & c.txt'])(
    'removes only "%s"',
    async (key) => {
      const response = await remove(key);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Object deleted successfully', count: 1 });
      expect(left()).toEqual(without(key));
    },
  );

  it.each(['rep', 'folder', 'folder2', 'missing'])(
    'removes nothing if "%s" is only the start of other names',
    async (key) => {
      expect((await remove(key)).statusCode).toBe(200);
      expect(left()).toEqual(without());
    },
  );
});

describe('deleting a folder', () => {
  const FOLDER = ['folder/', 'folder/a.txt', 'folder/sub/', 'folder/sub/b & c.txt'];

  it.each([1000, 1, 3])('removes it with its marker and nothing beside it (pages of %d)', async (pageSize) => {
    s3.pageSize = pageSize;

    const response = await remove('folder/');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ message: 'Successfully deleted 4 object(s)', count: 4 });
    expect(left()).toEqual(without(...FOLDER));
  });

  it('keeps the object of the same name', async () => {
    await remove('report/');
    expect(left()).toEqual(without('report/inside.txt'));
  });

  it('removes an empty folder', async () => {
    s3.reset(['empty/', 'empty.txt']);
    expect((await remove('empty/')).statusCode).toBe(200);
    expect(left()).toEqual(['empty.txt']);
  });

  it('answers count 0 if there is nothing in it', async () => {
    expect((await remove('missing/')).json()).toEqual({ message: 'Successfully deleted 0 object(s)', count: 0 });
    expect(left()).toEqual(without());
  });

  it.each([
    ['AccessDenied', 'Access denied'],
    ['SomethingElse', 'SomethingElse'],
    ['', 'unknown error'],
  ])('says how much was deleted if S3 refuses one object (code "%s")', async (code, reason) => {
    s3.locked.set('folder/a.txt', code);

    const response = await remove('folder/');

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: 'DeleteIncomplete',
      message: `3 of 4 objects were deleted. 1 could not be deleted: ${reason}.`,
      count: 3,
    });
    expect(left()).toEqual(without(...FOLDER.filter((k) => k !== 'folder/a.txt')));
  });
});

describe('deleting a folder of more than 1000 objects', () => {
  const MANY = Array.from({ length: 2001 }, (_, i) => `many/${String(i).padStart(4, '0')}`);

  beforeEach(() => s3.reset([...MANY, 'many.txt']));

  it('removes all of them', async () => {
    const response = await remove('many/');

    expect(response.json()).toEqual({ message: 'Successfully deleted 2001 object(s)', count: 2001 });
    expect(left()).toEqual(['many.txt']);
  });

  it('reports errors from every request', async () => {
    s3.locked.set('many/0000', 'AccessDenied').set('many/2000', 'AccessDenied');

    const response = await remove('many/');

    expect(response.statusCode).toBe(500);
    expect(response.json().message).toBe(
      '1999 of 2001 objects were deleted. 2 could not be deleted: Access denied.',
    );
    expect(left()).toEqual(['many.txt', 'many/0000', 'many/2000']);
  });

  it('says how much was deleted if a later request fails as a whole', async () => {
    s3.failingBatch = 2;

    const response = await remove('many/');

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: 'DeleteIncomplete',
      message: '1000 of 2001 objects were deleted. 1001 could not be deleted: Access denied.',
      count: 1000,
    });
    expect(s3.stored.size).toBe(1002);
  });

  it('passes the error on if nothing was deleted', async () => {
    s3.failingBatch = 1;

    const response = await remove('many/');

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'AccessDenied', message: 'Access denied' });
    expect(s3.stored.size).toBe(2002);
  });
});
