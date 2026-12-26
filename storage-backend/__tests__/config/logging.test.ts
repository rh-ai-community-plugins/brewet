import http from 'http';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import Fastify, { FastifyInstance } from 'fastify';
import { RequestLogController } from '../../src/config/logging';

let app: FastifyInstance;
let source: Readable;
const lines: { level: number; msg: string; err?: { message: string } }[] = [];

beforeEach(async () => {
  lines.length = 0;
  app = Fastify({
    logger: { stream: { write: (line: string) => void lines.push(JSON.parse(line)) } },
    logController: new RequestLogController(),
  });
  app.get('/file', async (_req, reply) => {
    source = new Readable({ read: () => undefined });
    source.push('start');
    return reply.send(source);
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  lines.length = 0;
});

afterEach(() => app.close());

/** Requests the file, and calls back at its first data. Settles when the connection is over. */
const get = (path: string, onData: (req: http.ClientRequest) => void = () => undefined) =>
  new Promise<void>((resolve) => {
    const { port } = app.server.address() as AddressInfo;
    const req = http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      res.once('data', () => onData(req)).on('data', () => undefined);
      res.on('error', () => undefined).on('close', resolve);
    });
    req.on('error', () => resolve());
  });

it('tells why an answer was cut short', async () => {
  await get('/file', () => source.destroy(new Error('storage lost')));

  expect(lines).toEqual([
    expect.objectContaining({ level: 40, err: expect.objectContaining({ message: 'storage lost' }) }),
  ]);
});

it('does not log a client that goes away, nor each request', async () => {
  const closed = new Promise((resolve) => {
    void get('/file', (req) => {
      source.once('close', resolve);
      req.destroy();
    });
  });
  await closed;
  await get('/nothing');

  expect(lines).toEqual([]);
});
