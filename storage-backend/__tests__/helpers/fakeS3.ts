/**
 * A small S3 server that really stores keys, so that tests use the real S3 client and see
 * which objects are left afterwards. Bucket names are not looked at.
 */
import http from 'http';
import { AddressInfo } from 'net';

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unxml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export class FakeS3 {
  stored = new Set<string>();
  /** Contents of the stored keys. Only these keys have a size in listings; the others hold "data". */
  contents = new Map<string, string | Buffer>();
  /** Every continuation token received */
  tokens: string[] = [];
  /** Answers the reading of a stored object, in place of this server */
  answerObject?: (res: http.ServerResponse, content: Buffer) => void;
  /** Every request received, as "METHOD /bucket/key" */
  received: string[] = [];
  /** Keys that a bulk delete refuses, with the error code it answers */
  locked = new Map<string, string>();
  /** Listings are paged by this many keys */
  pageSize = 1000;
  /** Number of the bulk delete request from which they are refused as a whole */
  failingBatch = Infinity;
  private batches = 0;

  private server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => this.answer(req, res, Buffer.concat(chunks).toString()));
  });

  reset(keys: string[]): void {
    this.stored = new Set(keys);
    this.contents = new Map();
    this.tokens = [];
    this.answerObject = undefined;
    this.received = [];
    this.locked = new Map();
    this.pageSize = 1000;
    this.failingBatch = Infinity;
    this.batches = 0;
  }

  /** @returns The endpoint */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    // Not `new URL()`, which would resolve `.` and `..`
    const [rawPath, query = ''] = (req.url as string).split('?');
    const params = new URLSearchParams(query);
    const path = decodeURIComponent(rawPath);
    const key = path.split('/').slice(2).join('/');
    this.received.push(`${req.method} ${path}`);
    res.setHeader('ETag', '"etag"');

    if (params.get('list-type') === '2') {
      const prefix = params.get('prefix') ?? '';
      const after = params.get('continuation-token') ?? '';
      if (after) this.tokens.push(after);
      const size = (k: string) =>
        this.contents.has(k) ? `<Size>${Buffer.byteLength(this.contents.get(k) as string | Buffer)}</Size>` : '';
      const matches = [...this.stored].sort().filter((k) => k.startsWith(prefix) && k > after);
      const page = matches.slice(0, this.pageSize);
      const truncated = matches.length > page.length;
      res.end(
        `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>` +
          page.map((k) => `<Contents><Key>${xml(k)}</Key>${size(k)}</Contents>`).join('') +
          (truncated ? `<NextContinuationToken>${xml(page[page.length - 1])}</NextContinuationToken>` : '') +
          '</ListBucketResult>',
      );
    } else if (params.has('delete')) {
      const keys = [...body.matchAll(/<Key>(.*?)<\/Key>/gs)].map((m) => unxml(m[1]));
      if (++this.batches >= this.failingBatch || keys.length > 1000) {
        res.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>no</Message></Error>');
        return;
      }
      keys.filter((k) => !this.locked.has(k)).forEach((k) => this.stored.delete(k));
      const errors = keys.filter((k) => this.locked.has(k));
      res.end(
        `<DeleteResult>${errors
          .map((k) => `<Error><Key>${xml(k)}</Key><Code>${this.locked.get(k)}</Code></Error>`)
          .join('')}</DeleteResult>`,
      );
    } else if (req.method === 'DELETE') {
      this.stored.delete(key);
      this.contents.delete(key);
      res.writeHead(204).end();
    } else if (req.method === 'PUT' && req.headers['x-amz-copy-source']) {
      const source = decodeURIComponent(req.headers['x-amz-copy-source'] as string);
      const sourceKey = source.split('/').slice(1).join('/');
      this.stored.add(key);
      this.contents.set(key, this.contents.get(sourceKey) ?? `no object ${sourceKey}`);
      res.end('<CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>');
    } else if (req.method === 'PUT') {
      this.stored.add(key);
      this.contents.set(key, body);
      res.end();
    } else if (this.stored.has(key)) {
      const content = Buffer.from(this.contents.get(key) ?? 'data');
      if (this.answerObject) this.answerObject(res, content);
      else res.setHeader('Content-Length', content.length).end(content);
    } else {
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
    }
  }
}
