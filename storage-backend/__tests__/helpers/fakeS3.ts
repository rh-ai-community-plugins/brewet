import http from 'http';
import { AddressInfo } from 'net';

type Operation = 'create' | 'part' | 'complete' | 'abort' | 'put';

/** An S3 server that keeps what it is sent in memory, including unfinished multipart uploads. */
export class FakeS3 {
  readonly objects = new Map<string, Buffer>();
  readonly unfinished = new Map<string, Map<number, Buffer>>();
  readonly calls: Operation[] = [];
  partSizes: number[] = [];
  /** Answers an operation with an S3 error, when it returns the status and code of one */
  fail: (operation: Operation) => [number, string] | undefined = () => undefined;

  private nextId = 1;
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => this.answer(req, Buffer.concat(chunks), res));
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<unknown> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }

  reset(): void {
    this.objects.clear();
    this.unfinished.clear();
    this.calls.length = 0;
    this.partSizes = [];
    this.fail = () => undefined;
  }

  private answer(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse): void {
    const url = new URL(req.url!, 'http://s3');
    const key = decodeURIComponent(url.pathname.slice(1));
    const uploadId = url.searchParams.get('uploadId') ?? '';
    const parts = this.unfinished.get(uploadId);
    const xml = (status: number, content: string) => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0"?>${content}`);
    };

    const operation: Operation | undefined =
      req.method === 'POST' ? (uploadId ? 'complete' : 'create')
      : req.method === 'PUT' ? (uploadId ? 'part' : 'put')
      : req.method === 'DELETE' && uploadId ? 'abort'
      : undefined;
    if (!operation) return xml(501, '<Error><Code>NotImplemented</Code></Error>');

    this.calls.push(operation);
    const failure = this.fail(operation);
    if (failure) return xml(failure[0], `<Error><Code>${failure[1]}</Code></Error>`);
    if (uploadId && !parts) return xml(404, '<Error><Code>NoSuchUpload</Code></Error>');

    switch (operation) {
      case 'create': {
        const id = `upload-${this.nextId++}`;
        this.unfinished.set(id, new Map());
        return xml(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      case 'part': {
        const number = Number(url.searchParams.get('partNumber'));
        parts!.set(number, body);
        this.partSizes[number - 1] = body.length;
        res.setHeader('etag', `"${number}"`);
        res.end();
        return;
      }
      case 'complete':
        this.objects.set(key, Buffer.concat([...parts!].sort(([a], [b]) => a - b).map(([, part]) => part)));
        this.unfinished.delete(uploadId);
        return xml(200, '<CompleteMultipartUploadResult/>');
      case 'abort':
        this.unfinished.delete(uploadId);
        res.writeHead(204).end();
        return;
      case 'put':
        this.objects.set(key, body);
        res.setHeader('etag', '"put"');
        res.end();
    }
  }
}
