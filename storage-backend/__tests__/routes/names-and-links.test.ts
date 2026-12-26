/**
 * How a name in a request becomes a file or an S3 object (#216), and what happens to symbolic
 * links (#226). Real files, a real HTTP connection, and the real S3 client against a fake S3.
 */
import { promises as fs, unlinkSync, writeFileSync } from 'fs';
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import objectsRoutes from '../../src/routes/api/objects/index';
import localRoutes from '../../src/routes/api/local/index';
import transferRoutes from '../../src/routes/api/transfer/index';
import { updateLocalStoragePaths, updateS3Config } from '../../src/utils/config';
import { deleteFileOrDirectory, validateEntryPath } from '../../src/utils/localStorage';
import * as transferPaths from '../../src/utils/transferPaths';
import { forgetWrites } from '../../src/utils/transferWrites';
import { TransferJob, transferQueue } from '../../src/utils/transferQueue';
import { FakeS3 } from '../helpers/fakeS3';

const s3 = new FakeS3();
let app: FastifyInstance;
let port: number;
/** Throwaway directory. The locations are deep in it, so that nothing below can lead out of it. */
let sandbox: string;
/** The locations local-0 and local-1 */
let root: string;
let other: string;

const encode = (name: string) => Buffer.from(name).toString('base64url');

interface Answer {
  status: number;
  body: string;
  json: any;
  headers: http.IncomingHttpHeaders;
}

/** Sends the URL exactly as given, over a real connection */
const request = (method: string, url: string, body?: { type: string; content: string }): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: body && { 'content-type': body.type } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            // Not every answer is JSON
          }
          resolve({ status: res.statusCode as number, body: text, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end(body?.content);
  });

const form = (content: string) => ({
  type: 'multipart/form-data; boundary=x',
  content: `--x\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n\r\n${content}\r\n--x--\r\n`,
});

const pvc = {
  list: (name: string) => request('GET', `/local/files/local-0/${encode(name)}`),
  view: (name: string) => request('GET', `/local/view/local-0/${encode(name)}`),
  download: (name: string) => request('GET', `/local/download/local-0/${encode(name)}`),
  upload: (name: string, content: string) =>
    request('POST', `/local/files/local-0/${encode(name)}`, form(content)),
  mkdir: (name: string) => request('POST', `/local/directories/local-0/${encode(name)}`),
  remove: (name: string) => request('DELETE', `/local/files/local-0/${encode(name)}`),
};

const transferRequest = (url: string, body: object) =>
  request('POST', url, { type: 'application/json', content: JSON.stringify(body) });

/** Runs a transfer to its end */
async function transfer(body: object): Promise<any> {
  const started = await transferRequest('/transfer', body);
  if (started.status !== 200) return started;
  for (;;) {
    const { json } = await request('GET', `/transfer/${started.json.jobId}`);
    if (json.status === 'completed' || json.status === 'failed') return json;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const file = (name: string) => ({ path: name, type: 'file' });
const folder = (name: string) => ({ path: name, type: 'directory' });

const read = (...parts: string[]) => fs.readFile(path.join(...parts), 'utf8');
const names = async (directory = root) => (await fs.readdir(directory)).sort();
const link = (target: string, name: string) => fs.symlink(target, path.join(root, name));

async function write(name: string, content: string, base = root): Promise<void> {
  await fs.mkdir(path.dirname(path.join(base, name)), { recursive: true });
  await fs.writeFile(path.join(base, name), content);
}

beforeAll(async () => {
  updateS3Config('test', 'test', 'us-east-1', await s3.start(), '');
  app = Fastify({ routerOptions: { maxParamLength: 2048 } });
  await app.register(multipart);
  await app.register(objectsRoutes, { prefix: '/objects' });
  await app.register(localRoutes, { prefix: '/local' });
  await app.register(transferRoutes, { prefix: '/transfer' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

/** Files next to the locations, which nothing may read, change or delete */
const OUTSIDE = ['outside/secret.txt', 'one/two/secret.txt', 'one/two/pvc-secret/secret.txt'];

beforeEach(async () => {
  s3.reset([]);
  // A new folder can get the inode of a removed one, and with it what is known about its files
  const { jobs } = transferQueue as unknown as { jobs: Map<string, TransferJob> };
  forgetWrites(new Set([...jobs.values()].flatMap((job) => job.files)));
  jobs.clear();
  sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brewet-literal-')));
  root = path.join(sandbox, 'one/two/pvc');
  other = path.join(sandbox, 'one/two/other');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(other);
  for (const name of OUTSIDE) await write(name, 'secret', sandbox);
  updateLocalStoragePaths([root, other]);
});

afterEach(async () => {
  const outside = await Promise.all(OUTSIDE.map((name) => read(sandbox, name).catch(() => 'gone')));
  const beside = [await names(path.join(sandbox, 'one/two')), await names(path.join(sandbox, 'outside'))];
  await fs.rm(sandbox, { recursive: true });
  expect(outside).toEqual(['secret', 'secret', 'secret']);
  expect(beside).toEqual([['other', 'pvc', 'pvc-secret', 'secret.txt'], ['secret.txt']]);
});

const COMPOSED = 'caf\u00e9.txt';
const DECOMPOSED = 'cafe\u0301.txt';

describe('PVC names are taken literally', () => {
  // Each name, and the other one that it was, or could be, mistaken for
  const PAIRS = [
    ['a%20b.txt', 'a b.txt'],
    ['a%2520b.txt', 'a%20b.txt'],
    ['100%.txt', '100.txt'],
    ['dir%2Ff.txt', 'dir/f.txt'],
    ['%2e%2e.txt', '...txt'],
    ['a+b.txt', 'a b.txt'],
    [COMPOSED, DECOMPOSED],
    [DECOMPOSED, COMPOSED],
    ['\uff0e\uff0e.txt', '...txt'], // Full-width dots
    ['v1..2.txt', 'v1.2.txt'],
    ['tab\there.txt', 'tab here.txt'],
    ['line\nbreak.txt', 'line break.txt'],
    ['\u0001\u007f.txt', '.txt'],
    ['a?b#c&d.txt', 'a'],
  ];

  it.each(PAIRS)('%j is not %j', async (name, twin) => {
    await write(twin, 'twin');

    expect((await pvc.view(name)).status).toBe(404);
    expect((await pvc.remove(name)).status).toBe(404);
    expect((await pvc.upload(name, 'mine')).status).toBe(200);
    expect((await pvc.view(name)).body).toBe('mine');
    expect((await pvc.view(twin)).body).toBe('twin');
    expect((await pvc.download(name)).body).toBe('mine');
    expect((await pvc.list('')).json.files.map((f: any) => f.name)).toContain(name);

    expect((await pvc.remove(name)).json).toEqual({ deleted: true, itemCount: 1 });
    expect(await read(root, twin)).toBe('twin');
    expect(await names()).toEqual([twin.split('/')[0]]);
  });

  it.each(PAIRS)('the folder %j is not %j', async (name, twin) => {
    await write(`${twin}/f.txt`, 'twin');

    expect((await pvc.mkdir(`${name}/sub/`)).status).toBe(200);
    expect((await pvc.upload(`${name}/f.txt`, 'mine')).status).toBe(200);
    expect((await pvc.list(`${name}/`)).json.files.map((f: any) => f.path)).toEqual([
      `${name}/sub`,
      `${name}/f.txt`,
    ]);
    expect((await pvc.view(`${name}/f.txt`)).body).toBe('mine');

    expect((await pvc.remove(`${name}/`)).json).toEqual({ deleted: true, itemCount: 3 });
    expect(await read(root, twin, 'f.txt')).toBe('twin');
  });

  it.each(PAIRS)('%j is transferred, and not %j', async (name, twin) => {
    await write(name, 'mine');
    await write(twin, 'the twin');
    const move = { items: [file(name)], deleteSource: true };

    const check = await transferRequest('/transfer/check-conflicts', {
      source: 'local:local-0',
      destination: 'local:local-1',
      items: [file(name)],
    });
    expect(check.json).toMatchObject({ conflicts: [], nonConflicting: [name] });

    await transfer({ source: 'local:local-0', destination: 'local:local-1', ...move });
    expect(await names(other)).toEqual([name]);
    await transfer({ source: 'local:local-1', destination: 's3:bucket/in', ...move });
    expect([...s3.contents]).toEqual([[`in/${name}`, 'mine']]);
    await transfer({ source: 's3:bucket/in', destination: 'local:local-0/back', ...move });
    expect(await names(path.join(root, 'back'))).toEqual([name]);
    expect(await read(root, 'back', name)).toBe('mine');
    expect(await read(root, twin)).toBe('the twin');
    expect(s3.stored.size).toBe(0);
    expect(await names(other)).toEqual([]);
  });

  it('reports the size and the conflict of the right file', async () => {
    await write('a%20b.txt', 'four', root);
    await write('a b.txt', 'much longer', root);
    await write('a%20b.txt', 'xx', other);
    await write('a b.txt', 'much longer', other);

    const { json } = await transferRequest('/transfer/check-conflicts', {
      source: 'local:local-0',
      destination: 'local:local-1',
      items: [file('a%20b.txt')],
    });

    expect(json.conflicts).toEqual([{ path: 'a%20b.txt', sourceSize: 4, destinationSize: 2 }]);
  });

  it.each(['a\0b.txt', 'a.txt\0', 'a\\b.txt', '..\\secret.txt'])('refuses the name %j', async (name) => {
    await write('a.txt', 'keep');
    for (const answer of [
      await pvc.view(name),
      await pvc.list(name),
      await pvc.mkdir(name),
      await pvc.remove(name),
    ]) {
      expect(answer.status).toBe(403);
    }
    expect(await names()).toEqual(['a.txt']);
  });

  it('does not delete a file that has replaced a folder', async () => {
    await write('was-folder', 'keep');
    expect((await pvc.remove('was-folder/')).status).toBe(404);
    expect(await names()).toEqual(['was-folder']);
  });
});

describe('paths that lead out of the location', () => {
  /** Every request that takes a path, with one that would reach a file next to the location */
  const attempts = (name: string) => [
    pvc.view(name),
    pvc.download(name),
    pvc.list(name),
    pvc.upload(name, 'changed'),
    pvc.mkdir(`${name}/new`),
    pvc.remove(name),
  ];

  it.each([
    '../secret.txt',
    './../secret.txt',
    'dir/../../secret.txt',
    'missing/../../secret.txt',
    '../pvc-secret/secret.txt', // Starts with the path of the location
    '../../../outside/secret.txt',
    '..%2Fsecret.txt',
    '%2e%2e/secret.txt',
    '%2E%2E%2Fsecret.txt',
    '.%2e/secret.txt',
    'dir%2F..%2F..%2Fsecret.txt',
    'dir/..%2F../secret.txt',
    'dir/../../100%.txt', // Cannot be URL-decoded
  ])('are refused: %j', async (name) => {
    await write('dir/f.txt', 'keep');
    for (const answer of await Promise.all(attempts(name))) {
      expect(answer.status).toBe(403);
      expect(answer.body).not.toContain(sandbox);
    }
  });

  it('are refused if they are absolute', async () => {
    const target = path.join(sandbox, 'outside/secret.txt');
    for (const name of [target, `/${target}`, target.replace(/\//g, '%2F')]) {
      for (const answer of await Promise.all(attempts(name))) expect(answer.status).toBe(403);
    }
  });

  it.each([
    '%252e%252e/secret.txt',
    '%252e%252e%252fsecret.txt',
    '%25252e%25252e%25252fsecret.txt',
    '\uff0e\uff0e/secret.txt', // Full-width dots
    '\u2025/secret.txt', // Two dot leader
    '.\u200b./secret.txt', // Zero-width space between the dots
    '..\uff0fsecret.txt', // Full-width slash
    '..\u2215secret.txt', // Division slash
    '.\u0338./secret.txt', // Combining slash
  ])('are not what %j means, which is only an odd name', async (name) => {
    expect((await pvc.view(name)).status).toBe(404);
    expect((await pvc.remove(name)).status).toBe(404);
    expect((await pvc.upload(name, 'inside')).status).toBe(200);
    expect(await read(root, name)).toBe('inside');
  });

  it.each(['to-folder/secret.txt', 'to-folder/new.txt', 'inside/to-folder/secret.txt'])(
    'are refused through a link to a folder: %j',
    async (name) => {
      await link('../../../outside', 'to-folder');
      await link('.', 'inside');
      const answers = [
        await pvc.view(name),
        await pvc.download(name),
        await pvc.list(name),
        await pvc.upload(name, 'changed'),
        await pvc.mkdir(`${path.dirname(name)}/new`),
      ];
      for (const answer of answers) expect(answer.status).toBe(403);
    },
  );

  it.each(['to-folder/secret.txt', 'inside/to-folder/secret.txt', 'to-folder/missing.txt'])(
    'are refused by delete behind a link: %j',
    async (name) => {
      await link('../../../outside', 'to-folder');
      await link('.', 'inside');
      expect((await pvc.remove(name)).status).toBe(403);
      expect(await names()).toEqual(['inside', 'to-folder']);
    },
  );

  it.each(['link', 'to-folder/secret.txt', '../secret.txt', '..%2Fsecret.txt'])(
    'are not transferred: %j',
    async (name) => {
      await link('../../../outside', 'to-folder');
      await link('../secret.txt', 'link');
      s3.contents.set('k', 'changed');
      s3.stored.add('k');

      for (const destination of ['s3:bucket', 'local:local-1']) {
        const job = await transfer({
          source: 'local:local-0',
          destination,
          items: [file(name)],
          deleteSource: true,
        });
        expect(job).toMatchObject({ status: 'failed', completedFiles: 0 });
      }

      expect([...s3.stored]).toEqual(['k']);
      expect(await names(other)).toEqual([]);
      expect(await names()).toEqual(['link', 'to-folder']);
    },
  );

  it('are not a transfer destination', async () => {
    await link('../../../outside', 'to-folder');
    s3.contents.set('secret.txt', 'changed');
    s3.stored.add('secret.txt');

    for (const folderPath of ['..', '%2e%2e', '../../../outside', 'to-folder', 'x/../../pvc-secret']) {
      const job = await transfer({
        source: 's3:bucket',
        destination: `local:local-0/${folderPath}`,
        items: [file('secret.txt')],
      });
      expect(job.status).toBe('failed');
    }
  });

  it('are not reached if the item becomes a link after it was checked', async () => {
    await write('folder/f.txt', 'mine');
    const checked = await validateEntryPath('local-0', 'folder/');
    await fs.rename(path.join(root, 'folder'), path.join(root, 'moved'));
    await link('../../../outside', 'folder');

    expect(await deleteFileOrDirectory(checked)).toBe(1);

    expect(await names()).toEqual(['moved']);
  });
});

describe('deleting a link', () => {
  it.each([
    ['a file', 'target.txt'],
    ['a folder', 'folder'],
    ['the folder that holds it', '.'],
    ['nothing', 'missing'],
    ['itself', 'link'],
    ['a file outside', '../secret.txt'],
    ['a folder outside', '../../../outside'],
    ['nothing outside', '../missing'],
    ['another storage location', '../other'],
  ])('to %s removes only the link', async (_label, target) => {
    await write('target.txt', 'keep');
    await write('folder/sub/f.txt', 'keep');
    await write('f.txt', 'keep', other);

    for (const name of ['link', 'link/']) {
      await link(target, 'link');
      expect((await pvc.remove(name)).json).toEqual({ deleted: true, itemCount: 1 });
      expect(await names()).toEqual(['folder', 'target.txt']);
    }

    expect(await read(root, 'target.txt')).toBe('keep');
    expect(await read(root, 'folder/sub/f.txt')).toBe('keep');
    expect(await read(other, 'f.txt')).toBe('keep');
  });

  it('works in a folder that is reached through a link', async () => {
    await write('folder/target.txt', 'keep');
    await link('target.txt', 'folder/link');
    await link('folder', 'alias');

    expect((await pvc.remove('alias/link')).json).toEqual({ deleted: true, itemCount: 1 });
    expect(await names(path.join(root, 'folder'))).toEqual(['target.txt']);
    expect((await pvc.remove('alias/target.txt')).json).toEqual({ deleted: true, itemCount: 1 });
    expect(await names()).toEqual(['alias', 'folder']);
  });

  it('is refused if the link is the path of a storage location', async () => {
    await write('folder/f.txt', 'keep');
    await link('folder', 'location');
    updateLocalStoragePaths([root, path.join(root, 'location')]);

    expect((await pvc.remove('location')).status).toBe(400);
    expect((await pvc.remove('folder')).status).toBe(400);
    expect(await names()).toEqual(['folder', 'location']);
  });
});

describe('deleting a folder that holds links', () => {
  it('neither follows nor counts what they point to', async () => {
    await write('target/f.txt', 'keep');
    await write('folder/f.txt', 'gone');
    await write('folder/sub/f.txt', 'gone');
    await link('../target', 'folder/to-folder');
    await link('../target/f.txt', 'folder/sub/to-file');
    await link('../../../../outside', 'folder/to-outside');
    await link('missing', 'folder/broken');

    expect((await pvc.remove('folder/')).json).toEqual({ deleted: true, itemCount: 8 });
    expect(await names()).toEqual(['target']);
    expect(await read(root, 'target/f.txt')).toBe('keep');
  });

  it('does not hang if they form a loop', async () => {
    await write('folder/f.txt', 'gone');
    for (const name of ['a', 'b', 'c']) await link('.', `folder/${name}`);
    await link('..', 'folder/up');

    expect((await pvc.remove('folder')).json).toEqual({ deleted: true, itemCount: 6 });
    expect(await names()).toEqual([]);
  }, 10_000);
});

it('lists links as such, also those that lead nowhere', async () => {
  await write('target.txt', 'content');
  await link('target.txt', 'link');
  await link('missing', 'broken');
  await link('loop', 'loop');

  const { files, totalCount } = (await pvc.list('')).json;

  expect(totalCount).toBe(4);
  expect(files.map((f: any) => [f.name, f.type, f.size])).toEqual([
    ['broken', 'symlink', undefined],
    ['link', 'symlink', 7],
    ['loop', 'symlink', undefined],
    ['target.txt', 'file', 7],
  ]);
  expect((await pvc.view('broken')).status).toBe(404);
});

describe('links inside the location', () => {
  beforeEach(async () => {
    await write('folder/target.txt', 'content');
    await link('folder/target.txt', 'to-file');
    await link('folder', 'to-folder');
  });

  it.each(['to-file', 'to-folder/target.txt'])('can still be read (%s)', async (name) => {
    expect((await pvc.view(name)).body).toBe('content');
  });

  it('can still be opened and written through', async () => {
    expect((await pvc.list('to-folder/')).json.files).toMatchObject([{ name: 'target.txt' }]);
    expect((await pvc.upload('to-folder/new.txt', 'new')).status).toBe(200);
    expect(await read(root, 'folder/new.txt')).toBe('new');
  });

  it.each(['s3:bucket', 'local:local-1'])('are moved to %s as a copy, and keep their target', async (destination) => {
    const job = await transfer({
      source: 'local:local-0',
      destination,
      items: [file('to-file')],
      deleteSource: true,
    });

    expect(job.status).toBe('completed');
    const copy = destination.startsWith('s3') ? s3.contents.get('to-file') : await read(other, 'to-file');
    expect(copy).toBe('content');
    expect(await names()).toEqual(['folder', 'to-folder']);
    expect(await read(root, 'folder/target.txt')).toBe('content');
  });

  it('are copied without removing anything', async () => {
    await transfer({ source: 'local:local-0', destination: 'local:local-1', items: [file('to-file')] });

    expect(await read(other, 'to-file')).toBe('content');
    expect(await names()).toEqual(['folder', 'to-file', 'to-folder']);
  });

  it.each(['s3:bucket', 'local:local-1'])('to a folder are not transferred to %s as a file', async (destination) => {
    const job = await transfer({
      source: 'local:local-0',
      destination,
      items: [file('to-folder')],
      deleteSource: true,
    });

    expect(job.error).toBe('"to-folder" was not transferred: it is a folder, or a link to one');
    expect(await names()).toEqual(['folder', 'to-file', 'to-folder']);
    expect(await names(other)).toEqual([]);
    expect(s3.received).toEqual([]);
  });

  it.each(['to-folder', 'to-folder/', 'to-folder/.', './to-folder'])(
    'to a folder can be copied, but not moved, as a folder (%s)',
    async (name) => {
      const body = { source: 'local:local-0', destination: 'local:local-1/copy', items: [folder(name)] };

      const refused = await transfer({ ...body, deleteSource: true });
      expect(refused.status).toBe(400);
      expect(refused.json.message).toBe(`"${name}" is a link to a folder: it can be copied, but not moved`);
      expect(await names(other)).toEqual([]);

      expect((await transfer({ ...body, items: [folder('to-folder')] })).status).toBe('completed');
      expect(await read(other, 'copy/to-folder/target.txt')).toBe('content');
      expect(await names(path.join(root, 'folder'))).toEqual(['target.txt']);
    },
  );

  it('are still left out of a folder transfer, which does not hang on loops', async () => {
    await link('.', 'folder/a');
    await link('.', 'folder/b');
    await link('../to-file', 'folder/link');

    const job = await transfer({
      source: 'local:local-0',
      destination: 'local:local-1',
      items: [folder('folder')],
      deleteSource: true,
    });

    expect(job).toMatchObject({ status: 'completed', totalFiles: 1 });
    expect(await names(path.join(other, 'folder'))).toEqual(['target.txt']);
    expect(await names(path.join(root, 'folder'))).toEqual(['a', 'b', 'link']);
  }, 10_000);
});

describe('links at the destination of a transfer', () => {
  const isLink = async (name: string) => (await fs.lstat(path.join(root, name))).isSymbolicLink();
  const start = (body: object) => transfer({ destination: 'local:local-0', ...body });

  beforeEach(async () => {
    s3.reset(['link', 'target.txt', 'new.txt']);
    s3.contents = new Map([
      ['link', 'for the link'],
      ['target.txt', 'for the target'],
      ['new.txt', 'new'],
    ]);
    await write('target.txt', 'content');
    await link('target.txt', 'link');
  });

  it('are written through by a move, and stay', async () => {
    await write('link', 'moved', other);
    const job = await start({ source: 'local:local-1', items: [file('link')], deleteSource: true });

    expect(job.status).toBe('completed');
    expect(await read(root, 'target.txt')).toBe('moved');
    expect(await isLink('link')).toBe(true);
    expect(await names(other)).toEqual([]);
  });

  describe.each([
    ['a link onto its target', 'alias/target.txt', 'target.txt'],
    ['a file onto a link to it', 'target.txt', 'alias/target.txt'],
  ])('moving %s', (_label, from, to) => {
    const move = (conflictResolution: string) => {
      const at = (name: string) => path.dirname(name).replace(/^\.$/, '');
      return transfer({
        source: `local:local-0/${at(from)}`.replace(/\/$/, ''),
        destination: `local:local-0/${at(to)}`.replace(/\/$/, ''),
        items: [file('target.txt')],
        deleteSource: true,
        conflictResolution,
      });
    };
    beforeEach(async () => {
      await write('alias/keep.txt', 'keep');
      await link('../target.txt', 'alias/target.txt');
    });

    it.each(['overwrite', 'skip'])('changes nothing (%s)', async (resolution) => {
      const job = await move(resolution);
      expect(job.status).toBe(resolution === 'skip' ? 'completed' : 'failed');
      expect(await read(root, 'target.txt')).toBe('content');
      expect(await isLink('alias/target.txt')).toBe(true);
    });

    it('leaves one renamed file with the content (rename)', async () => {
      expect((await move('rename')).status).toBe('completed');
      const renamed = (await names(path.join(root, path.dirname(to)))).filter((n) => /^target_\d+/.test(n));
      expect(renamed).toHaveLength(1);
      expect(await read(root, path.dirname(to), renamed[0])).toBe('content');
      await expect(fs.lstat(path.join(root, from))).rejects.toThrow('ENOENT');
    });
  });

  it('do not let one moved file replace another', async () => {
    const job = await start({
      source: 's3:bucket',
      items: [file('link'), file('target.txt')],
      deleteSource: true,
    });

    expect(job).toMatchObject({ status: 'failed', completedFiles: 1, failedFiles: 1 });
    expect(job.error).toMatch(/was not transferred: it would replace another file of this transfer/);
    const contents = [await read(root, 'target.txt'), ...s3.contents.values()];
    expect(contents.sort()).toEqual(['for the link', 'for the target', 'new']);
  });

  it('do not lose the content when a link and its target are moved together', async () => {
    await transfer({
      source: 'local:local-0',
      destination: 'local:local-1',
      items: [file('target.txt'), file('link')],
      deleteSource: true,
    });
    expect(await read(other, 'target.txt')).toBe('content');
  });

  it('are not followed by a cleanup', async () => {
    const job = await start({ source: 's3:bucket', items: [file('link'), file('missing')] });
    expect(await read(root, 'target.txt')).toBe('for the link');

    const { json } = await request('POST', `/transfer/${job.jobId}/cleanup`);

    // The transfer replaced the content of the target, which was there before
    expect(json).toMatchObject({ cleaned: 0, replaced: 1, remaining: 0, errors: 0 });
    expect(await names()).toEqual(['link', 'target.txt']);
    expect(await isLink('link')).toBe(true);
    expect(await read(root, 'target.txt')).toBe('for the link');
  });

  it('are not followed by a cleanup if they came later', async () => {
    const job = await start({ source: 's3:bucket', items: [file('new.txt'), file('missing')] });
    await fs.unlink(path.join(root, 'new.txt'));
    await link('target.txt', 'new.txt');

    await request('POST', `/transfer/${job.jobId}/cleanup`);

    expect(await read(root, 'target.txt')).toBe('content');
  });

  it('can be moved away without ending the cleanup of their target', async () => {
    await fs.unlink(path.join(root, 'target.txt')); // So that the job adds it
    const job = await start({ source: 's3:bucket', items: [file('target.txt'), file('missing')] });
    await transfer({
      source: 'local:local-0',
      destination: 'local:local-1',
      items: [file('link')],
      deleteSource: true,
    });

    expect((await request('POST', `/transfer/${job.jobId}/cleanup`)).json).toMatchObject({ cleaned: 1 });
    expect(await names()).toEqual([]);
    expect(await names(other)).toEqual(['link']);
  });

  it.each([
    ['destination', { source: 's3:bucket', destination: 'local:local-0' }, false],
    ['source', { source: 'local:local-0', destination: 's3:bucket/to' }, true],
  ])('are looked at again if they change before the %s is locked', async (_label, places, deleteSource) => {
    const folderKey = (await transferPaths.pathKey({ type: 'local', locationId: 'local-0', path: 'x' })).slice(0, -1);
    const { withPaths } = transferPaths;
    const locked: string[][] = [];
    const spy = jest.spyOn(transferPaths, 'withPaths').mockImplementation((keys, fn) => {
      if (locked.push(keys) === 1) {
        // A real file takes the place of the link
        unlinkSync(path.join(root, 'link'));
        writeFileSync(path.join(root, 'link'), 'a real file');
      }
      return withPaths(keys, fn);
    });

    const job = await transfer({ ...places, items: [file('link')], deleteSource });
    spy.mockRestore();

    expect(job.status).toBe('completed');
    expect(locked[0]).toContain(`${folderKey}target.txt`);
    expect(locked[locked.length - 1]).toContain(`${folderKey}link`);
    expect(await read(root, 'target.txt')).toBe('content');
  });

  describe.each([
    ['moved away', () => transfer({
      source: 'local:local-0', destination: 'local:local-1', items: [file('link')], deleteSource: true,
    })],
    ['deleted in the UI', () => pvc.remove('link')],
    ['removed by another program', () => fs.unlink(path.join(root, 'link'))],
  ])('that are %s', (_label, removeLink) => {
    it.each(['s3:bucket/later', 'local:local-1/later'])(
      'give their name to a file moved from %s, which an older cleanup leaves alone',
      async (source) => {
        const job = await start({ source: 's3:bucket', items: [file('link'), file('missing')] });
        await removeLink();
        await write('later/link', 'the only copy', other);
        s3.stored.add('later/link');
        s3.contents.set('later/link', 'the only copy');
        expect((await start({ source, items: [file('link')], deleteSource: true })).status).toBe('completed');

        await request('POST', `/transfer/${job.jobId}/cleanup`);

        expect(await read(root, 'link')).toBe('the only copy');
      },
    );
  });

  describe.each(['s3:bucket/in', 'local:local-1/in'])('to a missing file, in a move from %s', (source) => {
    // Every name leads to "missing.txt", through one link, two, or a linked folder
    const NAMES = ['missing.txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt'];
    beforeEach(async () => {
      await write('real/deep/keep', 'keep');
      await link('real/deep', 'folder');
      await link('missing.txt', 'a.txt');
      await link('a.txt', 'b.txt');
      await link('folder/../../missing.txt', 'c.txt');
      await link(path.join(root, 'missing.txt'), 'd.txt');
      for (const name of NAMES) {
        await write(`in/${name}`, `for ${name}`, other);
        s3.stored.add(`in/${name}`);
        s3.contents.set(`in/${name}`, `for ${name}`);
      }
    });
    const kept = async () => {
      const inFolder = async (dir: string) =>
        Promise.all((await names(dir)).map((name) => read(dir, name).catch(() => '')));
      const sources = source.startsWith('s3') ? [...s3.contents.values()] : await inFolder(path.join(other, 'in'));
      return [...sources, ...(await inFolder(root))];
    };

    it.each([
      ['overwrite', NAMES],
      ['overwrite', [...NAMES].reverse()],
      ['rename', NAMES],
      ['skip', NAMES],
    ])('no content is lost (%s, %j)', async (conflictResolution, items) => {
      await start({ source, items: items.map(file), deleteSource: true, conflictResolution });
      expect(await kept()).toEqual(expect.arrayContaining(NAMES.map((name) => `for ${name}`)));
    });

    it.each(NAMES.slice(1))('no content is lost when %s and the missing file are moved', async (name) => {
      await start({ source, items: [file(name), file('missing.txt')], deleteSource: true });
      expect(await kept()).toEqual(expect.arrayContaining([`for ${name}`, 'for missing.txt']));
    });
  });

  it.each([
    ['the same', 'target.txt'],
    ['another', 'elsewhere.txt'],
  ])('to %s deleted file do not let an older cleanup remove a moved file', async (_label, target) => {
    const job = await start({ source: 's3:bucket', items: [file('link'), file('missing')] });
    await pvc.remove('target.txt');
    await pvc.remove('link');
    await link(target, 'link');
    await write('link', 'the only copy', other);
    await start({ source: 'local:local-1', items: [file('link')], deleteSource: true });

    await request('POST', `/transfer/${job.jobId}/cleanup`);

    const places = [path.join(root, 'link'), path.join(root, target), path.join(other, 'link')];
    expect(await Promise.all(places.map((name) => read(name).catch(() => '')))).toContain('the only copy');
  });

  it.each(['S3', 'a PVC'])('to a missing folder do not stop a move from %s, which replaces them', async (from) => {
    await link('no folder/x', 'nowhere');
    await write('nowhere', 'content of the file', other);
    s3.contents.set('nowhere', 'content of the file');
    s3.stored.add('nowhere');

    const source = from === 'S3' ? 's3:bucket' : 'local:local-1';
    const job = await start({ source, items: [file('nowhere')], deleteSource: true });

    expect(job.status).toBe('completed');
    expect(await read(root, 'nowhere')).toBe('content of the file');
    expect(await isLink('nowhere')).toBe(false);
  });

  it('that lead in a circle fail, and the source stays', async () => {
    await link('circle', 'circle');
    s3.stored.add('circle');
    const job = await start({ source: 's3:bucket', items: [file('circle')], deleteSource: true });
    expect(job.status).toBe('failed');
    expect(s3.stored).toContain('circle');
  });

  it.each(['target.txt', 'missing'])('are not replaced by an upload (link to %s)', async (target) => {
    await link(target, 'taken.txt');
    expect((await pvc.upload('taken.txt', 'changed')).status).toBe(409);
    expect(await names()).toEqual(['link', 'taken.txt', 'target.txt']);
    expect(await isLink('taken.txt')).toBe(true);
    expect(await read(root, 'target.txt')).toBe('content');
  });
});

it.each([
  ['move', true],
  ['copy', false],
])('S3 names that are the same name on a PVC do not replace each other in a %s', async (_kind, deleteSource) => {
  s3.reset(['x/a/f', 'x/a//f']);
  s3.contents.set('x/a/f', 'one').set('x/a//f', 'two');

  const job = await transfer({
    source: 's3:bucket',
    destination: 'local:local-0',
    items: [folder('x')],
    deleteSource,
  });

  expect(job).toMatchObject({ completedFiles: 1, failedFiles: 1 });
  expect(job.error).toMatch(/it would replace another file of this transfer/);
  if (deleteSource) {
    expect([await read(root, 'x/a/f'), ...s3.contents.values()].sort()).toEqual(['one', 'two']);
  }
});

it('says that a missing file was not found, without its place on the server', async () => {
  for (const answer of [await pvc.view('missing'), await pvc.download('missing'), await pvc.remove('missing')]) {
    expect(answer.status).toBe(404);
    expect(answer.json.message).toBe('File not found');
  }
});

it.each(['target.txt/x', 'target.txt/x/y'])('answers that %s is not found when target.txt is a file', async (name) => {
  await write('target.txt', 'content');
  for (const answer of [await pvc.view(name), await pvc.download(name), await pvc.list(name), await pvc.remove(name)]) {
    expect(answer.status).toBe(404);
    expect(answer.body).not.toContain(root);
  }
  expect(await read(root, 'target.txt')).toBe('content');
});

it.each([
  ['link \u00e9%41.txt', 'target.txt'],
  ['a%41.txt', undefined],
])('downloads %j under its own name', async (name, target) => {
  await write(target ?? name, 'content');
  if (target) await link(target, name);
  const answer = await pvc.download(name);
  expect(answer.body).toBe('content');
  expect(answer.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
});

it('deletes a folder that holds names which are not valid UTF-8', async () => {
  const invalid = (prefix: string) => Buffer.concat([Buffer.from(path.join(root, prefix)), Buffer.from([0xff])]);
  await write('folder/ok.txt', 'ok');
  await write('beside.txt', 'keep');
  await fs.mkdir(invalid('folder/sub'));
  await fs.writeFile(Buffer.concat([invalid('folder/sub'), Buffer.from('/file')]), 'content');
  await fs.writeFile(invalid('folder/file'), 'content');

  expect((await pvc.remove('folder')).status).toBe(200);
  expect(await names()).toEqual(['beside.txt']);
});

it('says so when a folder could not be deleted completely', async () => {
  await write('folder/ok.txt', 'ok');
  const rm = jest.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  expect((await pvc.remove('folder')).status).toBe(500);
  rm.mockRestore();
  expect(await names(path.join(root, 'folder'))).toEqual(['ok.txt']);
});

describe('S3 names that contain ".."', () => {
  const FOLDERS = ['v1..2/', 'a../b/', '..a/', '.../', 'a/../b/', '../x/', 'a//b/', './a/'];

  it.each(FOLDERS)('work for the folder %j', async (prefix) => {
    s3.reset(['b/f.txt', 'f.txt', 'a/b/f.txt']);
    const before = [...s3.stored];
    const url = (route: string, key: string) => `/objects/${route}bucket/${encode(key)}`;

    expect((await request('POST', url('folder/', prefix))).status).toBe(200);
    expect((await request('POST', url('upload/', `${prefix}f.txt`), form('mine'))).status).toBe(200);
    const listing = await request('GET', url('', prefix));
    expect(listing.json.objects.map((o: any) => o.Key)).toEqual([prefix, `${prefix}f.txt`]);
    expect((await request('GET', url('view/', `${prefix}f.txt`))).body).toBe('mine');
    expect((await request('GET', url('download/', `${prefix}f.txt`))).body).toBe('mine');
    expect((await request('DELETE', url('', prefix))).json.count).toBe(2);
    expect([...s3.stored]).toEqual(before);
  });

  it.each(FOLDERS)('are kept by a move between buckets from and to %j', async (prefix) => {
    const start = [['b/f.txt', 'b'], ['f.txt', 'root'], ['a/b/f.txt', 'ab'], [`${prefix}f.txt`, 'mine']];
    s3.reset(start.map(([key]) => key));
    s3.contents = new Map(start as [string, string][]);
    const base = prefix.slice(0, -1);
    const rest = () => [...s3.contents].slice(0, 3);

    const first = await transfer({
      source: `s3:bucket/${base}`,
      destination: 's3:bucket/target',
      items: [file('f.txt')],
      deleteSource: true,
    });
    expect(first.status).toBe('completed');
    expect([...s3.contents].slice(3)).toEqual([['target/f.txt', 'mine']]);
    expect(rest()).toEqual(start.slice(0, 3));

    await transfer({
      source: 's3:bucket',
      destination: `s3:bucket/${base}`,
      items: [folder('target')],
      deleteSource: true,
    });
    expect([...s3.contents].slice(3)).toEqual([[`${prefix}target/f.txt`, 'mine']]);
    expect(rest()).toEqual(start.slice(0, 3));
  });

  it('are found by the conflict check', async () => {
    s3.reset(['a/../b/f.txt']);
    s3.contents.set('a/../b/f.txt', 'four');
    const check = async (destination: string) =>
      (
        await transferRequest('/transfer/check-conflicts', {
          source: 's3:bucket/a/../b',
          destination,
          items: [file('f.txt')],
        })
      ).json;

    expect((await check('s3:bucket/a/../b')).conflicts).toEqual([
      { path: 'f.txt', sourceSize: 4, destinationSize: 4 },
    ]);
    expect((await check('s3:bucket/b')).conflicts).toEqual([]);
  });

  it('are kept by a move from a PVC, and by its cleanup', async () => {
    s3.reset(['b/f.txt']);
    s3.contents.set('b/f.txt', 'keep');
    await write('f.txt', 'mine');

    // One file is missing: only a failed job can be cleaned up
    const job = await transfer({
      source: 'local:local-0',
      destination: 's3:bucket/a/../b',
      items: [file('f.txt'), file('missing.txt')],
    });
    expect(Object.fromEntries(s3.contents)).toEqual({ 'b/f.txt': 'keep', 'a/../b/f.txt': 'mine' });

    const cleanup = await request('POST', `/transfer/${job.jobId}/cleanup`);
    expect(cleanup.json).toMatchObject({ cleaned: 1, errors: 0 });
    expect(Object.fromEntries(s3.contents)).toEqual({ 'b/f.txt': 'keep' });
  });

  it('do not overwrite another file of a PVC', async () => {
    s3.reset(['x/a/../../f.txt', 'x/v1..2/g.txt']);
    s3.contents.set('x/a/../../f.txt', 'changed').set('x/v1..2/g.txt', 'g');
    await write('f.txt', 'keep');

    const job = await transfer({
      source: 's3:bucket',
      destination: 'local:local-0',
      items: [folder('x')],
      deleteSource: true,
    });

    expect(job.error).toBe(
      '"x/a/../../f.txt" was not transferred: a name with ".." cannot be used on a PVC',
    );
    expect(await read(root, 'f.txt')).toBe('keep');
    expect(await read(root, 'x/v1..2/g.txt')).toBe('g');
    expect([...s3.stored]).toEqual(['x/a/../../f.txt']);
  });
});

describe('a HuggingFace import', () => {
  const MODEL: Record<string, string> = {
    'a%20b.txt': 'percent',
    'a b.txt': 'space',
    'v1..2/a?b#c.txt': 'reserved',
    [`sub/${DECOMPOSED}`]: 'decomposed',
    [`sub/${COMPOSED}`]: 'composed',
  };
  const huggingFace = http.createServer((req, res) => {
    const url = (req.url as string).split('?')[0];
    if (url.startsWith('/o/m/resolve/main/')) {
      // As the real server, which redirects to where the content is
      res.writeHead(302, { Location: url.replace('/o/m/resolve/main/', '/cdn/') }).end();
    } else if (url === '/api/models/o/m') {
      res.end(JSON.stringify({ siblings: Object.keys(MODEL).map((rfilename) => ({ rfilename })) }));
    } else {
      const content = MODEL[decodeURIComponent(url).replace('/cdn/', '')];
      res.writeHead(content ? 200 : 404).end(content);
    }
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => huggingFace.listen(0, '127.0.0.1', resolve));
    const hfPort = (huggingFace.address() as AddressInfo).port;
    jest
      .spyOn(https, 'request')
      .mockImplementation(((options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) =>
        http.request({ host: '127.0.0.1', port: hfPort, path: options.path }, callback)) as typeof https.request);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise((resolve) => huggingFace.close(resolve));
  });

  const run = async (body: object) => {
    const started = await transferRequest('/objects/huggingface-import', { modelId: 'o/m', ...body });
    for (;;) {
      const { json } = await request('GET', `/transfer/${started.json.jobId}`);
      if (json.status === 'completed' || json.status === 'failed') return json.status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('gets every file under its own name on a PVC', async () => {
    const localPath = 'x%20y/v1..2/';
    expect(await run({ destinationType: 'local', localLocationId: 'local-0', localPath })).toBe('completed');

    for (const [name, content] of Object.entries(MODEL)) {
      expect(await read(root, 'x%20y/v1..2/o/m', name)).toBe(content);
    }
    expect(await names()).toEqual(['x%20y']);
  });

  it('writes through a link of the PVC, which stays', async () => {
    await write('target.txt', 'old');
    await link('.', 'o');
    await link('.', 'm');
    await link('target.txt', 'a b.txt');
    expect(await run({ destinationType: 'local', localLocationId: 'local-0' })).toBe('completed');
    expect(await read(root, 'target.txt')).toBe('space');
    expect((await fs.lstat(path.join(root, 'a b.txt'))).isSymbolicLink()).toBe(true);
  });

  it('is not cleaned up where a moved file took the place of a link', async () => {
    await write('target.txt', 'old');
    await fs.mkdir(path.join(root, 'o/m'), { recursive: true });
    await link('../../target.txt', 'o/m/a b.txt');
    MODEL.missing = ''; // Is answered with 404
    const { json } = await transferRequest('/objects/huggingface-import', {
      modelId: 'o/m', destinationType: 'local', localLocationId: 'local-0',
    });
    delete MODEL.missing;
    while (!['completed', 'failed'].includes((await request('GET', `/transfer/${json.jobId}`)).json.status)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await read(root, 'target.txt')).toBe('space');
    await pvc.remove('o/m/a b.txt');
    await write('a b.txt', 'the only copy', other);
    await transfer({
      source: 'local:local-1', destination: 'local:local-0/o/m', items: [file('a b.txt')], deleteSource: true,
    });

    expect((await request('POST', `/transfer/${json.jobId}/cleanup`)).status).toBe(200);

    expect(await read(root, 'o/m/a b.txt')).toBe('the only copy');
  });

  it.each(['.', './'])('puts the files at the root of the bucket (prefix %s)', async (prefix) => {
    expect(await run({ destinationType: 's3', bucketName: 'bucket', prefix })).toBe('completed');
    expect([...s3.contents.keys()].sort()).toEqual(Object.keys(MODEL).sort());
  });

  it.each(['v1..2/x%20y', 'a/../b', 'a//b/'])('gets every file under its own name in S3 (%s)', async (prefix) => {
    const withPaths = jest.spyOn(transferPaths, 'withPaths').mockClear();
    expect(await run({ destinationType: 's3', bucketName: 'bucket', prefix })).toBe('completed');

    const base = prefix.replace(/\/$/, '');
    const locked = withPaths.mock.calls.flatMap(([keys]) => keys);
    expect(locked.sort()).toEqual(Object.keys(MODEL).map((name) => `s3:bucket/${base}/${name}`).sort());
    expect(Object.fromEntries(s3.contents)).toEqual(
      Object.fromEntries(Object.entries(MODEL).map(([name, content]) => [`${base}/${name}`, content])),
    );
  });
});

it.each([
  ['spaces and accents', 'dir with space/caf\u00e9'],
  ['dots', 'v1..2/a'],
  ['reserved characters', 'a+b&c=d%20?#"\\'],
  ['other scripts', '\u62a5\u544a'],
  ['1000 bytes', 'k'.repeat(1000)],
  ['1000 bytes of other scripts', '\u62a5'.repeat(333)],
])('lists the next page when the continuation token holds %s', async (_label, start) => {
  const keys = [1, 2, 3].map((n) => `${start}${n}`);
  s3.reset(keys);
  s3.pageSize = 1;

  const found: string[] = [];
  let token = '';
  do {
    const query = new URLSearchParams(token ? { continuationToken: token } : {});
    const { status, json } = await request('GET', `/objects/bucket?${query}`);
    expect(status).toBe(200);
    found.push(...json.objects.map((o: any) => o.Key));
    token = json.nextContinuationToken;
  } while (token);

  expect(found).toEqual(keys);
  expect(s3.tokens).toEqual(keys.slice(0, 2));
});
