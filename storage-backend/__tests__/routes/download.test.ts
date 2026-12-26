/**
 * Downloads and views through the assembled application, over real connections, from real files
 * and from an S3 server that stores contents (#215). `inject()` hides some of these failures:
 * nothing is cut, and nobody waits for the bytes that a Content-Length announced.
 */
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import Fastify, { FastifyInstance } from 'fastify';
import { initializeApp } from '../../src/app';
import { getCorsConfig } from '../../src/config/cors';
import { updateLocalStoragePaths, updateS3Config } from '../../src/utils/config';
import { attachmentDisposition } from '../../src/utils/sanitize';
import { FakeS3 } from '../helpers/fakeS3';

jest.setTimeout(60000);

const MIB = 1024 * 1024;
const s3 = new FakeS3();
let app: FastifyInstance;
let port: number;
/** The PVC */
let dir: string;

const file = (name: string) => path.join(dir, name);
const encode = (name: string) => Buffer.from(name).toString('base64url');
const pvcUrl = (name: string, route = 'download') => `/api/local/${route}/local-0/${encode(name)}`;
const s3Url = (name: string, route = 'download') => `/api/objects/${route}/bucket/${encode(name)}`;
const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex');

/** Puts an object in the bucket */
function store(key: string, content: Buffer): void {
  s3.stored.add(key);
  s3.contents.set(key, content);
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** Whether the client can tell that it got everything */
  complete: boolean;
}

function request(url: string, options: http.RequestOptions = {}, onData?: () => void): Promise<Answer> {
  return new Promise((resolve, reject) => {
    // As from a proxy: on a connection that ends anyway, a short answer would be noticed without help
    const headers = { Connection: 'keep-alive', ...options.headers };
    const req = http.request({ host: '127.0.0.1', port, path: url, agent: false, ...options, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => {
        if (chunks.push(chunk) === 1) onData?.();
      });
      res.on('error', () => undefined); // a cut connection shows as complete: false
      res.on('close', () =>
        resolve({
          status: res.statusCode as number,
          headers: res.headers,
          body: Buffer.concat(chunks),
          complete: res.complete,
        }),
      );
    });
    // Without this, waiting for announced bytes that never come would only end the whole test
    req.setTimeout(10000, () => req.destroy(new Error('The answer never ended')));
    req.on('error', reject);
    req.end();
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(condition()).toBe(true);
}

/** How many descriptors of this process are open on a file */
const openCount = (name: string) =>
  fs.readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`) === file(name);
    } catch {
      return false; // closed while listing
    }
  }).length;

/** Makes the reads of opened files behave otherwise, from the given number on */
async function patchReads(from: number, read: () => Promise<{ bytesRead: number; buffer?: Buffer }>): Promise<void> {
  const probe = await fs.promises.open(__filename);
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  let reads = 0;
  jest.spyOn(proto, 'read').mockImplementation(function (this: unknown, ...args: unknown[]) {
    return ++reads >= from ? read() : original.apply(this, args);
  });
}

/** File permissions do not apply to root, so requests are then made as another user */
async function asUser<T>(action: () => Promise<T>): Promise<T> {
  if (process.getuid?.() !== 0) return action();
  process.seteuid?.(65534);
  try {
    return await action();
  } finally {
    process.seteuid?.(0);
  }
}

beforeAll(async () => {
  updateS3Config('test', 'test', 'us-east-1', await s3.start(), '');
  app = Fastify({ routerOptions: { maxParamLength: 2048 } });
  await app.register(cors, getCorsConfig());
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(multipart);
  await app.register(initializeApp);
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await s3.stop();
});

beforeEach(() => {
  s3.reset([]);
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brewet-download-')));
  fs.chmodSync(dir, 0o755);
  updateLocalStoragePaths([dir]);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each(['download', 'view'])('PVC %s', (route) => {
  it.each([1, 64 * 1024, 3 * MIB + 17])('sends a whole file of %d bytes', async (size) => {
    const content = randomBytes(size);
    fs.writeFileSync(file('data.bin'), content);

    const answer = await request(pvcUrl('data.bin', route));

    expect(answer.status).toBe(200);
    expect(answer.headers['content-length']).toBe(String(size));
    expect(sha256(answer.body)).toBe(sha256(content));
    expect(answer.complete).toBe(true);
    await until(() => openCount('data.bin') === 0);
  });

  it('sends an empty file', async () => {
    fs.writeFileSync(file('empty'), '');

    const answer = await request(pvcUrl('empty', route));

    expect(answer).toMatchObject({ status: 200, complete: true });
    expect(answer.headers['content-length']).toBe('0');
    expect(answer.body.length).toBe(0);
    await until(() => openCount('empty') === 0);
  });

  it('refuses what is not a readable file, without showing where it is', async () => {
    fs.mkdirSync(file('folder'));
    fs.writeFileSync(file('secret'), 'content', { mode: 0o000 });
    execFileSync('mkfifo', [file('pipe')]);
    fs.writeFileSync(file('huge'), '');
    fs.truncateSync(file('huge'), 21 * 1024 * MIB); // sparse, takes no space

    const expected: [string, number, string][] = [
      ['missing', 404, 'File not found'],
      ['folder', 400, 'This is a folder, not a file.'],
      ['pipe', 400, 'This is not a regular file.'],
      ['secret', 403, 'Permission denied'],
      ['huge', 413, 'File too large: 21.00GB exceeds limit of 20.00GB'],
    ];
    // Opening a pipe waits for a writer unless told otherwise, and could then never be given up
    let waited = false;
    const writer = setTimeout(() => {
      waited = true;
      fs.closeSync(fs.openSync(file('pipe'), fs.constants.O_RDWR));
    }, 8000);
    try {
      for (const [name, status, message] of expected) {
        const answer = await asUser(() => request(pvcUrl(name, route)));
        expect({ name, status: answer.status, message: JSON.parse(answer.body.toString()).message }).toEqual({
          name,
          status,
          message,
        });
        expect(answer.body.toString()).not.toContain(dir);
        expect(answer.headers['content-disposition']).toBeUndefined();
        expect(openCount(name)).toBe(0);
      }
      expect(waited).toBe(false);
    } finally {
      clearTimeout(writer);
    }
  });

  it('refuses a socket', async () => {
    const server = net.createServer().listen(file('socket'));
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      expect((await request(pvcUrl('socket', route))).status).toBe(400);
    } finally {
      server.close();
    }
  });

  it('cuts the connection when reading fails part-way', async () => {
    fs.writeFileSync(file('broken'), randomBytes(MIB));
    await patchReads(3, () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })));

    const answer = await request(pvcUrl('broken', route));

    expect(answer.status).toBe(200);
    expect(answer.body.length).toBeLessThan(MIB);
    expect(answer.complete).toBe(false);
    await until(() => openCount('broken') === 0);
  });

  it('answers 500 when nothing can be read', async () => {
    fs.writeFileSync(file('broken'), randomBytes(MIB));
    await patchReads(1, () => Promise.reject(Object.assign(new Error(`EIO ${dir}`), { code: 'EIO' })));

    const answer = await request(pvcUrl('broken', route));

    expect(answer).toMatchObject({ status: 500, complete: true });
    expect(JSON.parse(answer.body.toString()).message).toBe('The file could not be read (EIO)');
    await until(() => openCount('broken') === 0);
  });

  it('cuts the connection when the file becomes shorter meanwhile', async () => {
    const size = 32 * MIB;
    fs.writeFileSync(file('shrinking'), Buffer.alloc(size, 'a'));

    const answer = await request(pvcUrl('shrinking', route), {}, () => fs.truncateSync(file('shrinking'), MIB));

    expect(answer.headers['content-length']).toBe(String(size));
    expect(answer.body.length).toBeLessThan(size);
    expect(answer.complete).toBe(false);
    await until(() => openCount('shrinking') === 0);
  });

  it('sends only the announced size when the file grows meanwhile', async () => {
    const size = 32 * MIB + 17; // Not a multiple of the read size
    fs.writeFileSync(file('growing'), Buffer.alloc(size, 'a'));

    // Both requests share a connection, so surplus bytes would land in front of the second answer
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET ${pvcUrl('growing', route)} HTTP/1.1\r\nHost: localhost\r\n\r\n` +
            'GET /api HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
        );
      });
      socket.on('data', (chunk: Buffer) => {
        if (chunks.push(chunk) === 1) fs.appendFileSync(file('growing'), Buffer.alloc(MIB, 'b'));
      });
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });

    const start = received.indexOf('\r\n\r\n') + 4;
    expect(received.subarray(0, start).toString()).toContain(`content-length: ${size}\r\n`);
    expect(received.subarray(start, start + size).equals(Buffer.alloc(size, 'a'))).toBe(true);
    expect(received.subarray(start + size, start + size + 15).toString()).toBe('HTTP/1.1 200 OK');
  });

  it('closes the file when the client goes away', async () => {
    fs.writeFileSync(file('large'), '');
    fs.truncateSync(file('large'), 256 * MIB);

    let openDuring = 0;
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: pvcUrl('large', route), agent: false }, (res) => {
        res.once('data', () => {
          openDuring = openCount('large');
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
    });

    expect(openDuring).toBe(1);
    await until(() => openCount('large') === 0);
  });

  it('closes the file when the client went away before the answer', async () => {
    fs.writeFileSync(file('late'), randomBytes(MIB));
    const open = fs.promises.open;
    let opened = false;
    const gone = new Promise<void>((resolve) => {
      app.server.once('request', (_req, res) => res.once('close', () => resolve()));
    });
    jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      req.destroy();
      await gone;
      opened = true;
      return handle;
    });
    const req = http.get({ host: '127.0.0.1', port, path: pvcUrl('late', route), agent: false });
    req.on('error', () => undefined);

    await until(() => opened);
    await until(() => openCount('late') === 0);
  });

  it('answers HEAD with the size, without reading on, and ignores Range and If-None-Match', async () => {
    const content = randomBytes(MIB);
    fs.writeFileSync(file('data.bin'), content);

    const head = await request(pvcUrl('data.bin', route), { method: 'HEAD' });
    expect(head).toMatchObject({ status: 200, complete: true });
    expect(head.headers['content-length']).toBe(String(MIB));
    expect(head.body.length).toBe(0);
    await until(() => openCount('data.bin') === 0);

    const ranged = await request(pvcUrl('data.bin', route), {
      headers: { Range: 'bytes=10-19', 'If-None-Match': '*' },
    });
    expect(ranged.status).toBe(200);
    expect(ranged.headers['accept-ranges']).toBeUndefined();
    expect(sha256(ranged.body)).toBe(sha256(content));
  });
});

it('stops reading a PVC file when only its headers are asked for', async () => {
  fs.writeFileSync(file('large'), '');
  fs.truncateSync(file('large'), 256 * MIB);
  let reads = 0;
  await patchReads(1, async () => {
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { bytesRead: 1, buffer: Buffer.alloc(1) };
  });

  await request(pvcUrl('large'), { method: 'HEAD' });
  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(openCount('large')).toBe(0);
  expect(reads).toBeLessThan(10);
});

describe('PVC listing', () => {
  const list = (name: string) => asUser(() => request(pvcUrl(name, 'files')));

  it('reports a folder that cannot be listed without showing where it is', async () => {
    fs.mkdirSync(file('locked'), { mode: 0o000 });
    fs.writeFileSync(file('a.txt'), 'content');

    const expected: [string, number, string][] = [
      ['locked', 403, 'Permission denied'],
      ['missing', 404, 'Folder not found'],
      ['a.txt', 400, 'This is a file, not a folder.'],
    ];
    for (const [name, status, message] of expected) {
      const answer = await list(name);
      expect({ status: answer.status, message: JSON.parse(answer.body.toString()).message }).toEqual({
        status,
        message,
      });
      expect(answer.body.toString()).not.toContain(dir);
    }
  });
});

describe.each(['download', 'view'])('S3 %s', (route) => {
  /** Resolves when the storage backend has closed its connection to S3 */
  let released: Promise<boolean>;

  /** Sends the start of an object, then nothing more */
  const sendStart = (then?: (res: http.ServerResponse) => void) => {
    released = new Promise((resolve) => {
      s3.answerObject = (res, content) => {
        res.socket?.once('close', () => resolve(true));
        res.setHeader('Content-Length', content.length);
        // With a checksum, the S3 client puts a stream of its own between
        res.setHeader('x-amz-checksum-crc32', 'AAAAAA==');
        res.write(content.subarray(0, content.length / 2));
        then?.(res);
      };
    });
  };

  it.each([0, 1, 3 * MIB + 17])('sends a whole object of %d bytes', async (size) => {
    const content = randomBytes(size);
    store('data.bin', content);

    const answer = await request(s3Url('data.bin', route));

    expect(answer).toMatchObject({ status: 200, complete: true });
    expect(sha256(answer.body)).toBe(sha256(content));
  });

  it('answers 404 for a missing object', async () => {
    const answer = await request(s3Url('missing', route));

    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.body.toString()).message).toBe('Object not found');
  });

  it('cuts the connection when S3 is lost part-way', async () => {
    store('data.bin', randomBytes(MIB));
    sendStart((res) => setTimeout(() => res.destroy(), 50));

    const answer = await request(s3Url('data.bin', route));

    expect(answer.status).toBe(200);
    expect(answer.body.length).toBeGreaterThan(0);
    expect(answer.complete).toBe(false);
  });

  it('cuts the connection when the content does not match its checksum', async () => {
    const content = randomBytes(MIB);
    store('data.bin', content);
    sendStart((res) => res.end(content.subarray(content.length / 2)));

    expect((await request(s3Url('data.bin', route))).complete).toBe(false);
  });

  it('closes the S3 connection when the client goes away', async () => {
    store('data.bin', randomBytes(MIB));
    sendStart();

    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: s3Url('data.bin', route), agent: false }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
    });

    expect(await released).toBe(true);
  });

  it('closes the S3 connection when the client went away before S3 answered', async () => {
    store('data.bin', randomBytes(MIB));
    sendStart();
    const answerObject = s3.answerObject;
    const gone = new Promise<void>((resolve) => {
      app.server.once('request', (_req, res) => res.once('close', () => resolve()));
    });
    s3.answerObject = (res, content) => {
      req.destroy();
      gone.then(() => answerObject?.(res, content));
    };
    const req = http.get({ host: '127.0.0.1', port, path: s3Url('data.bin', route), agent: false });
    req.on('error', () => undefined);

    expect(await released).toBe(true);
  });

  it('answers HEAD without a body and ignores Range', async () => {
    const content = randomBytes(1000);
    store('data.bin', content);

    const head = await request(s3Url('data.bin', route), { method: 'HEAD' });
    expect(head).toMatchObject({ status: 200, complete: true });
    expect(head.body.length).toBe(0);

    const ranged = await request(s3Url('data.bin', route), { headers: { Range: 'bytes=10-19' } });
    expect(ranged.status).toBe(200);
    expect(sha256(ranged.body)).toBe(sha256(content));
  });
});

describe('Content-Disposition', () => {
  const names: [string, string, string][] = [
    ['a plain name', 'data.bin', 'data.bin'],
    ['another script', '\u6587\u4ef6.txt', '__.txt'],
    ['accents, in Latin-1', 'r\u00e9sum\u00e9.txt', 'r_sum_.txt'],
    ['quotes and semicolons', 'a "b"; c.txt', 'a _b__ c.txt'],
    ['characters RFC 8187 reserves', "it's (1)*.txt", "it's (1)*.txt"],
    ['line breaks', 'a\r\nX-Injected: 1\r\n\r\nb.txt', 'a__X-Injected: 1____b.txt'],
    ['control characters', 'a\u0001\t\u007f\u0085b', 'a____b'],
    ['an emoji', 'a\u{1f600}b.txt', 'a_b.txt'],
    ['a right-to-left mark', 'a\u202egnp.exe', 'a_gnp.exe'],
    ['a long name', '\u6587'.repeat(82) + '.bin', '_'.repeat(82) + '.bin'],
  ];

  const check = (answer: Answer, name: string, fallback: string) => {
    expect(answer).toMatchObject({ status: 200, complete: true });
    expect(answer.body.toString()).toBe('content');
    expect(answer.headers['content-type']).toBe('application/octet-stream');
    expect(answer.headers['x-injected']).toBeUndefined();
    const header = String(answer.headers['content-disposition']);
    // The second part allows only the characters of RFC 8187
    const parts = /^attachment; filename="([\x20-\x7e]*)"; filename\*=UTF-8''((?:%[0-9A-F]{2}|[\w!#$&+.^`|~-])*)$/.exec(
      header,
    );
    expect(parts?.[1]).toBe(fallback);
    expect(decodeURIComponent(parts?.[2] as string)).toBe(name);
  };

  it.each(names)('keeps the name of a PVC file: %s', async (_label, name, fallback) => {
    fs.writeFileSync(file(name), 'content');
    check(await request(pvcUrl(name)), name, fallback);
  });

  it.each([...names, ['a backslash', 'a\\b.txt', 'a_b.txt'], ['a percent sign', 'a%22b.txt', 'a_22b.txt']])(
    'keeps the name of an S3 object: %s',
    async (_label, name, fallback) => {
      store(`folder/${name}`, Buffer.from('content'));
      check(await request(s3Url(`folder/${name}`)), name, fallback);
    },
  );

  it('keeps the longest S3 name', async () => {
    const name = `${'\u6587'.repeat(340)}.txt`; // 1024 bytes
    store(name, Buffer.from('content'));
    check(await request(s3Url(name)), name, '_'.repeat(255));
  });

  it('escapes every character that could end the header or the quotes', () => {
    for (let code = 0; code < 0x300; code++) {
      expect(attachmentDisposition(String.fromCharCode(code))).toMatch(
        /^attachment; filename="[^"\\\x00-\x1f\x7f-\uffff]"; filename\*=UTF-8''[\w!%~.-]+$/,
      );
    }
  });
});
