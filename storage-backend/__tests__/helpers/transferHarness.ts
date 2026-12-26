/**
 * Runs transfers and imports against an S3 server on a real socket that stores contents, and real
 * folders, so that tests look at which files are left.
 */
import { createHash } from 'crypto';
import Fastify, { FastifyInstance } from 'fastify';
import { mkdtempSync, promises as fs, realpathSync } from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

export interface Fault {
  /** Status to answer instead of the normal one */
  status?: number;
  /** Carry the operation out this much later than the answer; Infinity: never */
  applyAfter?: number;
  /** Do not answer: cut the connection */
  cut?: boolean;
  /** Send half of an object, then nothing */
  stall?: boolean;
  /** Runs before the operation */
  before?: () => Promise<unknown> | void;
}

type Operation = 'head' | 'list' | 'get' | 'put' | 'copy' | 'delete';

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Undoes the chunked signing that the SDK uses for streams */
function decodeBody(body: Buffer, headers: http.IncomingHttpHeaders): Buffer {
  if (!/aws-chunked/.test(headers['content-encoding'] ?? '')) return body;
  const chunks: Buffer[] = [];
  for (let at = 0; ; ) {
    const end = body.indexOf('\r\n', at);
    const size = parseInt(body.subarray(at, end).toString(), 16);
    if (!size) return Buffer.concat(chunks);
    chunks.push(body.subarray(end + 2, end + 2 + size));
    at = end + 4 + size;
  }
}

export class ContentS3 {
  /** "bucket/key" to content */
  objects = new Map<string, string>();
  /** Every request received, as "operation bucket/key" */
  received: string[] = [];
  /** What goes wrong, for example { 'delete bucket/key': { status: 504 } } */
  faults: Record<string, Fault> = {};
  /** Leaves out the ETag in every answer */
  hasNoEtags = false;
  /** "bucket/key" to the second in which it was written; 0 if not set */
  times = new Map<string, number>();
  /** What a delete with If-Match does */
  conditionalDelete: 'checked' | 'ignored' | 'refused' = 'checked';

  readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => this.answer(req, res, Buffer.concat(chunks)));
  });

  private async answer(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> {
    const [rawPath, query = ''] = req.url!.split('?');
    const params = new URLSearchParams(query);
    const id = decodeURIComponent(rawPath).slice(1).replace(/\/$/, params.has('list-type') ? '' : '$&');
    const source = req.headers['x-amz-copy-source'] as string | undefined;
    const operation: Operation = params.has('list-type')
      ? 'list'
      : req.method === 'PUT'
        ? source ? 'copy' : 'put'
        : (req.method!.toLowerCase() as Operation);
    this.received.push(`${operation} ${id}`);
    const fault = this.faults[`${operation} ${id}`] ?? {};
    await fault.before?.();

    const etag = (content: string) =>
      this.hasNoEtags ? '' : `"${createHash('md5').update(content).digest('hex')}"`;
    const headersOf = (content: string) => (this.hasNoEtags ? {} : { etag: etag(content) });
    const missing = () => res.writeHead(404).end(operation === 'head' ? '' : '<Error><Code>NoSuchKey</Code></Error>');
    let reply: () => unknown = missing;
    const apply = () => {
      const stored = this.objects.get(source ? decodeURIComponent(source).replace(/^\//, '') : id);
      const condition = req.headers['if-match'];
      if (operation === 'delete' && condition && this.conditionalDelete === 'refused') {
        reply = () => res.writeHead(501).end('<Error><Code>NotImplemented</Code></Error>');
      } else if (
        operation === 'delete' &&
        condition &&
        this.conditionalDelete === 'checked' &&
        condition !== etag(stored ?? '')
      ) {
        reply = () => res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>');
      } else if (operation === 'delete') {
        this.objects.delete(id);
        reply = () => res.writeHead(204).end();
      } else if (operation === 'put') {
        const content = decodeBody(body, req.headers).toString();
        this.objects.set(id, content);
        reply = () => res.writeHead(200, headersOf(content)).end();
      } else if (operation === 'copy' && stored !== undefined) {
        this.objects.set(id, stored);
        reply = () => res.end(`<CopyObjectResult><ETag>${etag(stored)}</ETag></CopyObjectResult>`);
      } else if (operation === 'list') {
        const prefix = `${id}/${params.get('prefix') ?? ''}`;
        const matches = [...this.objects].filter(([key]) => key.startsWith(prefix)).sort();
        reply = () =>
          res.end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${matches
              .map(([key, c]) => `<Contents><Key>${xml(key.slice(id.length + 1))}</Key><Size>${c.length}</Size></Contents>`)
              .join('')}</ListBucketResult>`,
          );
      } else if (stored !== undefined) {
        reply = () => {
          res.writeHead(200, {
            'content-length': stored.length,
            'last-modified': new Date((this.times.get(id) ?? 0) * 1000).toUTCString(),
            ...headersOf(stored),
          });
          if (fault.stall) res.write(stored.slice(0, stored.length / 2));
          else res.end(operation === 'get' ? stored : undefined);
        };
      }
    };
    if (!fault.applyAfter) apply();
    else if (fault.applyAfter < Infinity) setTimeout(apply, fault.applyAfter);

    if (fault.cut) res.destroy();
    else if (fault.status) res.writeHead(fault.status).end('<Error><Code>Failed</Code><Message>Failed</Message></Error>');
    else reply();
  }
}

export async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** For jest.mock: two local locations, a third inside the first, and an S3 client for `port()` */
export function mockConfig(root: () => string, port: () => number) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { S3Client } = require('@aws-sdk/client-s3');
  let client: unknown;
  return {
    getS3Config: () => ({
      s3Client: (client ??= new S3Client({
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${port()}`,
        forcePathStyle: true,
        credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      })),
    }),
    getMaxConcurrentTransfers: () => 2,
    getHFConfig: () => '',
    getProxyConfig: () => ({ httpProxy: '', httpsProxy: '' }),
    getLocalStoragePaths: () => ['one', 'two', 'one/nested'].map((d) => `${root()}/${d}`),
  };
}

export const testRoot = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'brewet-transfer-')));

export class Harness {
  readonly s3 = new ContentS3();
  readonly app: FastifyInstance = Fastify();

  constructor(readonly root: string) {}

  async reset(): Promise<void> {
    this.s3.objects.clear();
    this.s3.received.length = 0;
    this.s3.faults = {};
    this.s3.hasNoEtags = false;
    this.s3.times.clear();
    this.s3.conditionalDelete = 'checked';
    for (const dir of ['one', 'two']) await fs.rm(path.join(this.root, dir), { recursive: true, force: true });
    await fs.mkdir(path.join(this.root, 'one/nested'), { recursive: true });
    await fs.mkdir(path.join(this.root, 'two'));
  }

  async stop(): Promise<void> {
    await this.app.close();
    await close(this.s3.server);
    await fs.rm(this.root, { recursive: true, force: true });
  }

  /** @param place - "bucket/key", or "one/file" or "two/file" for a local file */
  async put(place: string, content: string): Promise<void> {
    if (!/^(one|two)\//.test(place)) {
      this.s3.objects.set(place, content);
      return;
    }
    await fs.mkdir(path.dirname(path.join(this.root, place)), { recursive: true });
    await fs.writeFile(path.join(this.root, place), content);
  }

  /** Everything that is stored, with hidden and temporary files */
  async stored(): Promise<Record<string, string>> {
    const entries = await fs.readdir(this.root, { recursive: true, withFileTypes: true });
    const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
    const local = await Promise.all(
      files.map(async (f) => [path.relative(this.root, f), await fs.readFile(f, 'utf8')]),
    );
    return { ...Object.fromEntries(this.s3.objects), ...Object.fromEntries(local) };
  }

  async call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
    const response = await this.app.inject({ method, url: `/api/transfer${url}`, payload });
    return { code: response.statusCode, ...response.json() };
  }

  progress = (id: string) => this.call('GET', `/${id}`);
  cancel = (id: string) => this.call('DELETE', `/${id}`);
  cleanup = (id: string) => this.call('POST', `/${id}/cleanup`);

  /** Starts a copy, unless told otherwise. Names that end with a slash are folders. */
  async start(source: string, destination: string, names: string[], options: object = {}): Promise<string> {
    const items = names.map((name) => ({
      path: name.replace(/\/$/, ''),
      type: name.endsWith('/') ? 'directory' : 'file',
    }));
    const response = await this.call('POST', '', { source, destination, items, deleteSource: false, ...options });
    if (!response.jobId) throw new Error(JSON.stringify(response));
    return response.jobId;
  }

  async finished(id: string) {
    await until(async () => !['queued', 'active'].includes((await this.progress(id)).status));
    return this.progress(id);
  }

  async run(source: string, destination: string, names: string[], options: object = {}) {
    return this.finished(await this.start(source, destination, names, options));
  }
}

export async function until(check: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out');
}
