/** Uploads to a PVC over real connections, into a real directory. */
import { randomBytes, randomUUID } from 'crypto';
import fs from 'fs';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import Fastify, { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import localRoutes from '../../src/routes/api/local/index';
import { updateLocalStoragePaths, updateMaxFileSizeGB } from '../../src/utils/config';
import { publishNewFile } from '../../src/utils/localStorage';
import { checksum, encodeName, MiB, startUpload, UploadOptions, waitFor } from '../helpers/upload';

const LIMIT = 2 * MiB;

let app: FastifyInstance;
let port: number;
let root: string;
let dir: string;

const setLimit = (bytes: number) => updateMaxFileSizeGB(bytes / (1024 * MiB));
const start = (name: string, content: Buffer, options?: UploadOptions) =>
  startUpload(port, `/api/local/files/local-0/${encodeName(name)}`, content, options);
const upload = (name: string, content: Buffer, options?: UploadOptions) =>
  start(name, content, options).response;
const stored = (name: string) => checksum(fs.readFileSync(path.join(dir, name)));
const listed = async (): Promise<string[]> => {
  const listing = (await app.inject({ url: '/api/local/files/local-0/' })).json();
  expect(listing.totalCount).toBe(listing.files.length);
  return listing.files.map((file: { name: string }) => file.name);
};
const failWith = (code: string) => Object.assign(new Error(code), { code });

beforeAll(async () => {
  app = Fastify();
  await app.register(multipart);
  await app.register(localRoutes, { prefix: '/api/local' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(() => app.close());

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brewet-upload-test-')));
  dir = path.join(root, 'data');
  fs.mkdirSync(dir);
  updateLocalStoragePaths([dir]);
  setLimit(LIMIT);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each([
  ['with a content length', false],
  ['without a content length', true],
])('size limit, %s', (_label, chunked) => {
  it.each([
    ['empty', 0],
    ['just over 1 MiB', MiB + 1],
    ['exactly at the limit', LIMIT],
  ])('stores every byte of a file %s', async (_name, size) => {
    const content = randomBytes(size);

    const response = await upload('nested/big.bin', content, { chunked });

    expect(response).toEqual({ status: 200, body: { uploaded: true, path: 'nested/big.bin' } });
    expect(stored('nested/big.bin')).toBe(checksum(content));
    expect(fs.readdirSync(path.join(dir, 'nested'))).toEqual(['big.bin']);
  });

  it.each([
    ['one byte', LIMIT + 1],
    ['far', 30 * MiB],
  ])('answers 413 and stores nothing %s over the limit', async (_name, size) => {
    const response = await upload('big.bin', randomBytes(size), { chunked });

    expect(response).toEqual({
      status: 413,
      body: { error: 'Payload Too Large', message: 'File too large: the maximum upload size is 2.00 MB' },
    });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

it('refuses a file that is over the limit within the first chunk of the body', async () => {
  setLimit(100);

  const responses = await Promise.all(
    Array.from({ length: 50 }, (_, i) => upload(`${i}.bin`, randomBytes(101))),
  );

  expect(new Set(responses.map(({ status }) => status))).toEqual(new Set([413]));
  expect(fs.readdirSync(dir)).toEqual([]);
});

it('reads the limit on every request', async () => {
  const content = randomBytes(LIMIT + 1);
  expect((await upload('big.bin', content)).status).toBe(413);

  setLimit(LIMIT + 1);

  expect((await upload('big.bin', content)).status).toBe(200);
  expect(stored('big.bin')).toBe(checksum(content));
});

it('gives a new file the default permissions', async () => {
  fs.writeFileSync(path.join(root, 'reference'), '');

  await upload('file.bin', randomBytes(10));

  expect(fs.statSync(path.join(dir, 'file.bin')).mode).toBe(
    fs.statSync(path.join(root, 'reference')).mode,
  );
});

it('stores a file whose name is as long as the filesystem allows', async () => {
  const name = `${'n'.repeat(251)}.bin`;

  expect((await upload(name, randomBytes(10))).status).toBe(200);

  expect(fs.readdirSync(dir)).toEqual([name]);
});

describe('a name that is taken', () => {
  it.each([
    ['within the limit', 10],
    ['over the limit', LIMIT + 1],
  ])('keeps the existing file when an upload is %s', async (_label, size) => {
    fs.writeFileSync(path.join(dir, 'file.bin'), 'original');

    const response = await upload('file.bin', randomBytes(size));

    expect(response).toMatchObject({ status: 409, body: { message: 'File already exists' } });
    expect(fs.readFileSync(path.join(dir, 'file.bin'), 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['file.bin']);
  });

  it('lets only one of two parallel uploads succeed', async () => {
    const contents = [randomBytes(MiB + 1), randomBytes(MiB + 2)];

    const responses = await Promise.all(contents.map((content) => upload('same.bin', content)));

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = contents[responses.findIndex(({ status }) => status === 200)];
    expect(stored('same.bin')).toBe(checksum(winner));
    expect(fs.readdirSync(dir)).toEqual(['same.bin']);
  });

  it('keeps a file that appears while the upload is running', async () => {
    const { createWriteStream } = jest.requireActual('fs');
    jest.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      fs.writeFileSync(path.join(dir, 'file.bin'), 'original');
      return createWriteStream(...args);
    });

    expect((await upload('file.bin', randomBytes(MiB + 1))).status).toBe(409);

    expect(fs.readFileSync(path.join(dir, 'file.bin'), 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['file.bin']);
  });

  it('does not write through a symlink that points outside the location', async () => {
    fs.symlinkSync(path.join(root, 'outside.bin'), path.join(dir, 'link.bin'));

    expect((await upload('link.bin', randomBytes(10))).status).toBe(409);

    expect(fs.existsSync(path.join(root, 'outside.bin'))).toBe(false);
  });
});

describe('an upload that does not arrive completely', () => {
  it('is hidden while it runs, and leaves nothing behind when the client goes away', async () => {
    const { socket } = start('aborted.bin', randomBytes(1.5 * MiB), {
      contentLength: 2 * MiB,
      unterminated: true,
    });
    await waitFor(() =>
      fs.readdirSync(dir).some((name) => fs.statSync(path.join(dir, name)).size > MiB),
    );
    expect(await listed()).toEqual([]);

    socket.destroy();

    await waitFor(() => fs.readdirSync(dir).length === 0);
  });

  it('leaves nothing behind when the client goes away after passing the limit', async () => {
    const { socket } = start('aborted.bin', randomBytes(LIMIT + MiB), {
      contentLength: 100 * MiB,
      unterminated: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    socket.destroy();

    await waitFor(() => fs.readdirSync(dir).length === 0);
  });

  it.each([1, 4])(
    'leaves nothing behind when the client goes away %i bytes before the end and the disk is slow',
    async (withheld) => {
      // Holds back the first write, so that the end of the file waits in the parser
      let openGate = () => undefined as void;
      const gate = new Promise<void>((resolve) => (openGate = resolve));
      let output!: fs.WriteStream;
      const { createWriteStream } = jest.requireActual<typeof fs>('fs');
      jest.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
        const write = (...args: Parameters<typeof fs.write>) =>
          void gate.then(() => fs.write(...args));
        const slowFs = { open: fs.open, close: fs.close, write };
        output = createWriteStream(file, { ...(options as object), highWaterMark: 1, fs: slowFs });
        return output;
      });
      const { socket } = start('cut.bin', randomBytes(100_000), { withheld });
      await waitFor(() => fs.readdirSync(dir).length === 1);
      // Lets the rest of the body arrive
      await new Promise((resolve) => setTimeout(resolve, 200));

      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      openGate();

      await waitFor(() => fs.readdirSync(dir).length === 0);
      expect(output.closed).toBe(true);
    },
  );

  it.each([
    ['short', 10],
    ['long', MiB + 1],
  ])('is refused when a %s body stops too early', async (_label, size) => {
    const response = await upload('cut.bin', randomBytes(size), { unterminated: true });

    expect(response).toMatchObject({ status: 400, body: { message: expect.stringContaining('incomplete') } });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

it.each([
  ['ENOSPC', 507, 'Disk full'],
  ['EDQUOT', 507, 'Disk full'],
  ['EIO', 500, 'An unexpected error occurred while processing the request.'],
])('leaves nothing behind when writing fails with %s', async (code, status, message) => {
  jest.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    fs.writeFileSync(file, 'partial');
    return new Writable({
      write: (_chunk, _encoding, callback) => callback(failWith(code)),
    }) as fs.WriteStream;
  });

  const response = await upload('file.bin', randomBytes(30 * MiB));

  expect(response).toMatchObject({ status, body: { message } });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it.each([true, false])(
  'answers a refusal to a client that is still sending (connection closed after it: %s)',
  async (close) => {
    setLimit(64 * MiB);
    fs.writeFileSync(path.join(dir, 'file.bin'), 'original');
    const content = randomBytes(30 * MiB);

    expect((await upload('file.bin', content, { close })).status).toBe(409);
    expect((await upload('file.exe', content, { close })).status).toBe(400);
    expect((await upload('../file.bin', content, { close })).status).toBe(403);
  },
  30_000, // Tens of MB: too much for the default 5 s on a busy machine
);

it('lists a temporary file that a crash left behind, but not one that is in use', async () => {
  const [recent, stale] = [randomUUID(), randomUUID()].map((id) => `.brewet-upload-${id}.tmp`);
  for (const name of [recent, stale, '.brewet-upload-notes.tmp']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  const twoHoursAgo = Date.now() / 1000 - 2 * 60 * 60;
  fs.utimesSync(path.join(dir, stale), twoHoursAgo, twoHoursAgo);

  expect((await listed()).sort()).toEqual([stale, '.brewet-upload-notes.tmp'].sort());
});

describe('on a filesystem without hard links', () => {
  beforeEach(() => {
    jest.spyOn(fs.promises, 'link').mockRejectedValue(failWith('EPERM'));
  });

  it('stores an uploaded file', async () => {
    const content = randomBytes(MiB + 1);

    expect((await upload('file.bin', content)).status).toBe(200);

    expect(stored('file.bin')).toBe(checksum(content));
    expect(fs.readdirSync(dir)).toEqual(['file.bin']);
  });

  it('gives the name to only one of two files that finish together', async () => {
    const target = path.join(dir, 'file.bin');
    const temps = ['a', 'b'].map((content) => {
      fs.writeFileSync(path.join(dir, content), content);
      return path.join(dir, content);
    });

    const published = await Promise.all(temps.map((temp) => publishNewFile(temp, target)));

    expect([...published].sort()).toEqual([false, true]);
    expect(fs.readFileSync(target, 'utf8')).toBe(published[0] ? 'a' : 'b');
  });

  it('leaves no empty file behind when the rename fails', async () => {
    jest.spyOn(fs.promises, 'rename').mockRejectedValue(failWith('EIO'));

    expect((await upload('file.bin', randomBytes(100))).status).toBe(500);

    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
