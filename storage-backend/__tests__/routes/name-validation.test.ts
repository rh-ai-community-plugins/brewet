/** Requests whose name is empty, not base64, or stands for the storage location itself (#213) */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import objectsRoutes from '../../src/routes/api/objects/index';
import localRoutes from '../../src/routes/api/local/index';
import { updateLocalStoragePaths, updateS3Config } from '../../src/utils/config';
import { FakeS3 } from '../helpers/fakeS3';

const s3 = new FakeS3();
let app: FastifyInstance;
/** Throwaway directory that holds the storage location */
let sandbox: string;
/** The storage location */
let root: string;

const encode = (name: string) => Buffer.from(name).toString('base64url');

const form = {
  headers: { 'content-type': 'multipart/form-data; boundary=x' },
  payload: '--x\r\nContent-Disposition: form-data; name="file"; filename="f.txt"\r\n\r\ndata\r\n--x--\r\n',
};
const request = (method: 'GET' | 'HEAD' | 'POST' | 'DELETE', url: string, upload = false) =>
  app.inject({ method, url, ...(upload ? form : {}) });

/** Every file and directory of the location */
const tree = async () => (await fs.readdir(root, { recursive: true })).sort();

beforeAll(async () => {
  updateS3Config('test', 'test', 'us-east-1', await s3.start(), '');
  app = Fastify();
  await app.register(multipart);
  await app.register(objectsRoutes, { prefix: '/objects' });
  await app.register(localRoutes, { prefix: '/local' });
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

beforeEach(async () => {
  s3.reset(['keep', 'folder/keep']);
  sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brewet-names-')));
  root = path.join(sandbox, 'pvc');
  await fs.mkdir(path.join(root, 'dir'), { recursive: true });
  await fs.writeFile(path.join(root, 'dir/keep.txt'), 'keep');
  updateLocalStoragePaths([root]);
});

afterEach(async () => {
  await fs.rm(sandbox, { recursive: true, force: true });
});

const TREE = ['dir', 'dir/keep.txt'];

/** Segments that are not base64 */
const NOT_BASE64 = ['!', '!!!!', '%20', '====', 'a', '@@@@', 'a.txt', 'YQ=', 'YWJj!', 'YQ==YQ=='];

describe.each(['', ...NOT_BASE64])('the name "%s"', (segment) => {
  it.each([
    ['DELETE', '', false],
    ['GET', 'view/', false],
    ['GET', 'download/', false],
    ['POST', 'upload/', true],
    ['POST', 'folder/', false],
  ] as const)('is refused by S3 %s %s', async (method, route, upload) => {
    const response = await request(method, `/objects/${route}bucket/${segment}`, upload);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('InvalidObjectName');
    expect(s3.received).toEqual([]);
    expect([...s3.stored]).toEqual(['keep', 'folder/keep']);
  });

  it.each([
    ['DELETE', 'files', false],
    ['GET', 'view', false],
    ['GET', 'download', false],
    ['POST', 'files', true],
    ['POST', 'directories', false],
  ] as const)('is refused by PVC %s %s', async (method, route, upload) => {
    const response = await request(method, `/local/${route}/local-0/${segment}`, upload);

    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBe('A name is required, encoded as base64.');
    expect(await tree()).toEqual(TREE);
  });
});

describe('listing', () => {
  it.each(NOT_BASE64)('refuses the path "%s" instead of listing the root', async (segment) => {
    expect((await request('GET', `/objects/bucket/${segment}`)).statusCode).toBe(400);
    expect(s3.received).toEqual([]);
    expect((await request('GET', `/local/files/local-0/${segment}`)).statusCode).toBe(400);
  });

  it.each(['/objects/bucket', '/objects/bucket/'])('still lists the root of a bucket (%s)', async (url) => {
    const response = await request('GET', url);

    expect(response.statusCode).toBe(200);
    expect(response.json().objects).toHaveLength(2);
  });

  it('still lists the root of a PVC', async () => {
    const response = await request('GET', '/local/files/local-0/');

    expect(response.statusCode).toBe(200);
    expect(response.json().files).toMatchObject([{ name: 'dir' }]);
    expect((await request('HEAD', '/local/files/local-0/')).statusCode).toBe(200);
  });

  it('still lists a folder', async () => {
    const s3Response = await request('GET', `/objects/bucket/${encode('folder/')}`);
    expect(s3Response.json().objects).toEqual([{ Key: 'folder/keep' }]);

    const response = await request('GET', `/local/files/local-0/${encode('dir/')}`);
    expect(response.json().files).toMatchObject([{ name: 'keep.txt' }]);
  });
});

it.each([
  ['standard, padded', 'Pj4+Pw==', '>>>?'],
  ['standard, unpadded', 'Pj4+Pw', '>>>?'],
  ['URL-safe, padded', 'Pj4-Pw==', '>>>?'],
  ['URL-safe, unpadded', 'Pj4-Pw', '>>>?'],
  ['standard with a slash', 'YT8/', 'a??'],
  ['URL-safe with an underscore', 'YT8_', 'a??'],
  ['wrapped by a line break', 'Pj4+\nPw==', '>>>?'],
])('accepts base64 that is %s', async (_label, segment, name) => {
  s3.reset([name, 'keep']);
  await fs.writeFile(path.join(root, name), 'data');
  const encoded = encodeURIComponent(segment);

  expect((await request('GET', `/objects/view/bucket/${encoded}`)).body).toBe('data');
  expect((await request('DELETE', `/objects/bucket/${encoded}`)).statusCode).toBe(200);
  expect([...s3.stored]).toEqual(['keep']);
  expect((await request('DELETE', `/local/files/local-0/${encoded}`)).statusCode).toBe(200);
  expect(await tree()).toEqual(TREE);
});

describe('S3 names that are relative path segments', () => {
  it.each(['.', '..'])('refuses "%s"', async (name) => {
    const responses = [
      await request('DELETE', `/objects/bucket/${encode(name)}`),
      await request('GET', `/objects/view/bucket/${encode(name)}`),
      await request('GET', `/objects/download/bucket/${encode(name)}`),
      await request('POST', `/objects/upload/bucket/${encode(name)}`, true),
      await request('POST', `/objects/folder/bucket/${encode(name)}`),
    ];

    for (const response of responses) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('RelativeObjectName');
    }
    expect(s3.received).toEqual([]);
  });

  it.each(['.', './', '..', '../'])('does not create a folder named "%s"', async (name) => {
    const response = await request('POST', `/objects/folder/bucket/${encode(name)}`);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('RelativeObjectName');
    expect(s3.received).toEqual([]);
  });

  it.each(['../', './', 'a/..', 'a/.', '..a', '...'])('still accepts the longer name "%s"', async (name) => {
    s3.reset([name, 'keep']);

    expect((await request('GET', `/objects/view/bucket/${encode(name)}`)).statusCode).toBe(200);
    expect((await request('DELETE', `/objects/bucket/${encode(name)}`)).statusCode).toBe(200);
    expect([...s3.stored]).toEqual(['keep']);
  });
});

describe('deleting a storage location', () => {
  const remove = (name: string, location = 'local-0') =>
    request('DELETE', `/local/files/${location}/${encode(name)}`);

  it.each(['.', './', './/', './.', 'dir/..', 'dir/../', 'missing/..'])(
    'is refused for the name "%s"',
    async (name) => {
      const response = await remove(name);

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe('A storage location cannot be deleted.');
      expect(await tree()).toEqual(TREE);
    },
  );

  it.each(['%2e', '%2E%2F', 'dir%2F..'])('is not what the literal name "%s" means', async (name) => {
    expect((await remove(name)).statusCode).toBe(404);
    expect(await tree()).toEqual(TREE);
  });

  it.each(['link', 'link/', 'link/link', 'link/dir/..'])(
    'does not happen when a link to it is deleted ("%s")',
    async (name) => {
      await fs.symlink(root, path.join(root, 'link'));

      const response = await remove(name);

      expect(response.json()).toEqual({ deleted: true, itemCount: 1 });
      expect(await tree()).toEqual(TREE);
    },
  );

  it('is refused for a directory that is or holds another location', async () => {
    await fs.mkdir(path.join(root, 'outer/inner'), { recursive: true });
    updateLocalStoragePaths([root, path.join(root, 'outer/inner')]);

    const outer = await remove('outer');
    expect(outer.statusCode).toBe(400);
    expect(outer.json().message).toBe('This folder contains a storage location and cannot be deleted.');
    const inner = await remove('outer/inner');
    expect(inner.statusCode).toBe(400);
    expect(inner.json().message).toBe('A storage location cannot be deleted.');
    expect((await remove('.', 'local-1')).statusCode).toBe(400);
    expect(await tree()).toEqual([...TREE, 'outer', 'outer/inner']);
  });

  it('is refused if another location is configured through a symlink to it', async () => {
    const alias = path.join(sandbox, 'alias');
    await fs.symlink(path.join(root, 'dir'), alias);
    updateLocalStoragePaths([root, alias]);

    expect((await remove('dir')).statusCode).toBe(400);
    expect(await tree()).toEqual(TREE);
  });

  it('does not prevent deleting a directory whose name another location starts with', async () => {
    await fs.mkdir(path.join(root, 'dir-2'));
    updateLocalStoragePaths([root, path.join(root, 'dir-2')]);

    expect((await remove('dir')).statusCode).toBe(200);
    expect(await tree()).toEqual(['dir-2']);
  });

  it('does not show where the location is if the name does not exist', async () => {
    const response = await remove('missing');

    expect(response.statusCode).toBe(404);
    expect(response.json().message).toBe('File not found');
  });

  it.each(['dir', 'dir/', './dir'])('still deletes the directory "%s"', async (name) => {
    await fs.writeFile(path.join(root, 'dir.txt'), 'keep');

    const response = await remove(name);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deleted: true, itemCount: 2 });
    expect(await tree()).toEqual(['dir.txt']);
  });
});

it('still uploads into new folders and creates folders', async () => {
  expect((await request('POST', `/local/files/local-0/${encode('new/sub/f.txt')}`, true)).statusCode).toBe(200);
  expect((await request('POST', `/local/directories/local-0/${encode('made/')}`)).statusCode).toBe(200);
  expect(await tree()).toEqual([...TREE, 'made', 'new', 'new/sub', 'new/sub/f.txt']);

  expect((await request('POST', `/objects/upload/bucket/${encode('new/sub/f.txt')}`, true)).statusCode).toBe(200);
  expect((await request('POST', `/objects/folder/bucket/${encode('made/')}`)).statusCode).toBe(200);
  expect([...s3.stored]).toEqual(['keep', 'folder/keep', 'new/sub/f.txt', 'made/']);
});
