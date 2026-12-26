/**
 * Where requests really go: a recording proxy and recording servers, all local.
 *
 * Every host name resolves to this machine, so a direct request to any of them
 * reaches the recording server. Nothing leaves the machine.
 */
import { ListBucketsCommand } from '@aws-sdk/client-s3';
import fastifyMultipart from '@fastify/multipart';
import axios from 'axios';
import dns from 'dns';
import { EventEmitter } from 'events';
import Fastify, { FastifyInstance } from 'fastify';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import objectRoutes from '../../src/routes/api/objects/index';
import settingsRoutes from '../../src/routes/api/settings/index';
import * as config from '../../src/utils/config';
import { transferQueue } from '../../src/utils/transferQueue';

const PROXY_VARIABLES = ['http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'].flatMap((name) => [
  name,
  name.toUpperCase(),
]);
const originalEnv = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]));
const clearProxyEnv = () => PROXY_VARIABLES.forEach((name) => delete process.env[name]);

const BUCKETS =
  '<ListAllMyBucketsResult><Owner><ID>o</ID></Owner><Buckets></Buckets></ListAllMyBucketsResult>';

/** Requests received by the proxy, as "METHOD url" */
const proxied: string[] = [];
/** Requests received by the server, as "METHOD host/path" */
const served: string[] = [];
/** Host names looked up. With a proxy, only the proxy knows the target */
const resolved: string[] = [];
/** Paths that the server answers with a redirect */
const redirects = new Map<string, string>();

let port: number;

/** A forwarding proxy. CONNECT is recorded and refused, so no TLS server is needed */
const proxy = http.createServer((req, res) => {
  proxied.push(`${req.method} ${req.url}`);
  const { pathname, search } = new URL(req.url!);
  const forward = http.request(
    { host: '127.0.0.1', port, path: pathname + search, method: req.method, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    },
  );
  forward.on('error', () => res.writeHead(502).end());
  req.pipe(forward);
});
proxy.on('connect', (req, socket: net.Socket) => {
  proxied.push(`CONNECT ${req.url}`);
  socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
});

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url!, 'http://server');
  served.push(`${req.method} ${req.headers.host}${pathname}`);
  req.resume();
  const location = redirects.get(pathname);
  if (location) {
    res.writeHead(302, { Location: location }).end();
    return;
  }
  const body = pathname.startsWith('/json') ? '{"gated":false,"siblings":[{"rfilename":"f"}]}' : BUCKETS;
  req.on('end', () => res.writeHead(200, { 'Content-Length': body.length }).end(body));
});

const listen = (target: http.Server, host?: string) =>
  new Promise<number>((resolve) => {
    target.listen(0, host, () => resolve((target.address() as AddressInfo).port));
  });
const close = (target: http.Server) =>
  new Promise((resolve) => {
    target.closeAllConnections();
    target.close(resolve);
  });

let proxyUrl: string;
let app: FastifyInstance;

const useEndpoint = (endpoint: string) => config.updateS3Config('key', 'secret', 'us-east-1', endpoint, '');
const listBuckets = () => config.getS3Config().s3Client.send(new ListBucketsCommand({}));

beforeAll(async () => {
  clearProxyEnv();
  proxyUrl = `http://127.0.0.1:${await listen(proxy, '127.0.0.1')}`;
  // No host: IPv4 and IPv6, as "localhost" may resolve to either
  port = await listen(server);
  app = Fastify();
  await app.register(settingsRoutes, { prefix: '/settings' });
  await app.register(objectRoutes, { prefix: '/objects' });
});

beforeEach(() => {
  clearProxyEnv();
  config.updateProxyConfig('', '', '');
  for (const list of [proxied, served, resolved]) list.length = 0;
  redirects.clear();
  // Another test file may have left a connection open, which would be used without a lookup
  https.globalAgent.destroy();
  jest.spyOn(dns, 'lookup').mockImplementation(((host: string, options: any, callback: any) => {
    resolved.push(host);
    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
  }) as any);
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  clearProxyEnv();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value !== undefined) process.env[name] = value;
  }
  config.getS3Config().s3Client.destroy();
  await app.close();
  await Promise.all([close(proxy), close(server)]);
});

const IN_CLUSTER = ['127.0.0.1', 'localhost', 'minio', 'minio.ns.svc', 'minio.ns.svc.cluster.local'];

describe('S3 client', () => {
  const start = (env: Record<string, string>): typeof config => {
    Object.assign(process.env, env);
    let fresh!: typeof config;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      fresh = require('../../src/utils/config');
    });
    for (const name of Object.keys(env)) delete process.env[name];
    return fresh;
  };

  it.each([
    ['loopback', '127.0.0.1', {}, false],
    ['a service of the cluster', 'minio.ns.svc.cluster.local', {}, false],
    ['a host in NO_PROXY', 's3.example.test', { NO_PROXY: '.example.test' }, false],
    ['a host in no_proxy', 's3.example.test', { no_proxy: '.example.test' }, false],
    ['another host', 's3.example.test', { NO_PROXY: 'other.test' }, true],
  ])('with the proxy set at startup, reaches %s the right way', async (_name, host, env, viaProxy) => {
    const url = `http://${host}:${port}`;
    const fresh = start({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, AWS_S3_ENDPOINT: url, ...env });
    const { s3Client } = fresh.getS3Config();

    await s3Client.send(new ListBucketsCommand({}));
    s3Client.destroy();

    expect(served).toEqual([`GET ${host}:${port}/`]);
    expect(proxied).toEqual(viaProxy ? [expect.stringContaining(`GET ${url}/`)] : []);
  });

  it.each(IN_CLUSTER)('reaches %s directly with a proxy saved at runtime', async (host) => {
    useEndpoint(`http://${host}:${port}`);
    config.updateProxyConfig(proxyUrl, proxyUrl);

    await listBuckets();

    expect(served).toEqual([`GET ${host}:${port}/`]);
    expect(proxied).toEqual([]);
  });

  it('follows changes of the endpoint and of the list at once', async () => {
    config.updateProxyConfig(proxyUrl, '');
    useEndpoint(`http://s3.example.test:${port}`);
    await listBuckets();
    expect(proxied).toHaveLength(1);

    config.updateProxyConfig(proxyUrl, '', `s3.example.test:${port}`);
    await listBuckets();
    expect(proxied).toHaveLength(1);

    useEndpoint(`http://other.example.test:${port}`);
    await listBuckets();
    expect(proxied).toHaveLength(2);

    useEndpoint(`http://minio:${port}`);
    await listBuckets();
    expect(proxied).toHaveLength(2);
    expect(served).toHaveLength(4);
  });

  it('applies the list to the endpoint of the SDK variable, used without one of our own', async () => {
    process.env.AWS_ENDPOINT_URL = `http://s3.example.test:${port}`;
    try {
      useEndpoint('');
      config.updateProxyConfig(proxyUrl, proxyUrl);
      await listBuckets();
      expect(proxied).toHaveLength(1);
      config.updateProxyConfig(proxyUrl, proxyUrl, '.example.test');
      await listBuckets();
      expect(proxied).toHaveLength(1);
      expect(served).toHaveLength(2);
    } finally {
      delete process.env.AWS_ENDPOINT_URL;
    }
  });
});

describe('AWS, used without an endpoint', () => {
  const AWS = 's3.us-east-1.amazonaws.com:443';
  const clients: [string, () => Promise<unknown>][] = [
    ['S3 client', () => listBuckets().catch((): void => undefined)],
    [
      'test-s3',
      () =>
        app.inject({
          method: 'POST',
          url: '/settings/test-s3',
          payload: { accessKeyId: 'k', secretAccessKey: 's', region: 'us-east-1', endpoint: '' },
        }),
    ],
  ];

  it.each(clients)('%s: through the proxy, or directly if in NO_PROXY', async (_name, send) => {
    // Direct HTTPS connections go to the recording server, without TLS. Proxy agents are not affected
    const direct: string[] = [];
    jest.spyOn(https.Agent.prototype as any, 'createConnection').mockImplementation((options: any) => {
      direct.push(`${options.host}:${options.port}`);
      return net.connect(port, '127.0.0.1');
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    useEndpoint('');
    config.updateProxyConfig('', proxyUrl);
    await send();
    expect(proxied).toContain(`CONNECT ${AWS}`);
    expect(direct).toEqual([]);

    proxied.length = 0;
    config.updateProxyConfig('', proxyUrl, '.amazonaws.com');
    await send();
    expect(proxied).toEqual([]);
    expect(direct).toEqual([AWS]);
    expect(served).toHaveLength(1);
  });
});

describe('an https endpoint with stray blanks', () => {
  const testS3 = (endpoint: string) =>
    app.inject({
      method: 'POST',
      url: '/settings/test-s3',
      payload: { accessKeyId: 'k', secretAccessKey: 's', region: 'us-east-1', endpoint },
    });
  const viaClient = (endpoint: string) => {
    useEndpoint(endpoint);
    return listBuckets().catch((): void => undefined);
  };
  const viaVariable = (send: (endpoint: string) => Promise<unknown>) => async (endpoint: string) => {
    process.env.AWS_ENDPOINT_URL = endpoint;
    try {
      await send('');
    } finally {
      delete process.env.AWS_ENDPOINT_URL;
    }
  };
  const senders: [string, (endpoint: string) => Promise<unknown>][] = [
    ['S3 client', viaClient],
    ['test-s3', testS3],
    ['S3 client with AWS_ENDPOINT_URL', viaVariable(viaClient)],
    ['test-s3 with AWS_ENDPOINT_URL', viaVariable(testS3)],
  ];
  const blanks = [' https://s3.a.test', '\thttps://s3.a.test', 'ht\ntps://s3.a.test\n'];

  it.each(senders.flatMap(([name, send]) => blanks.map((url) => [name, url, send] as const)))(
    '%s, %j: goes through a tunnel, never in clear',
    async (_name, endpoint, send) => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      config.updateProxyConfig(proxyUrl, proxyUrl);

      await send(endpoint);

      expect(new Set(proxied)).toEqual(new Set(['CONNECT s3.a.test:443']));
      expect([...served, ...resolved]).toEqual([]);
    },
  );

  it('is saved and read without them, as are proxy addresses', async () => {
    useEndpoint(' http://minio:9000\n');
    expect(config.getS3Config().endpoint).toBe('http://minio:9000');

    const proxies = { httpProxy: ` ${proxyUrl} `, httpsProxy: '   ' };
    const saved = await app.inject({ method: 'PUT', url: '/settings/proxy', payload: proxies });
    expect(saved.statusCode).toBe(200);
    expect(config.getProxyConfig()).toMatchObject({ httpProxy: proxyUrl, httpsProxy: '' });

    Object.assign(process.env, { HTTP_PROXY: '  ', HTTPS_PROXY: ` ${proxyUrl}\n`, AWS_S3_ENDPOINT: ' http://minio:9000 ' });
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fresh: typeof config = require('../../src/utils/config');
      expect(fresh.getProxyConfig()).toMatchObject({ httpProxy: '', httpsProxy: proxyUrl });
      expect(fresh.getS3Config().endpoint).toBe('http://minio:9000');
    });
    delete process.env.AWS_S3_ENDPOINT;

    const testUrl = `http://s3.example.test:${port}/`;
    const tested = await app.inject({
      method: 'POST',
      url: '/settings/test-proxy',
      payload: { ...proxies, testUrl },
    });
    expect(tested.statusCode).toBe(200);
    expect(proxied).toEqual([`GET ${testUrl}`]);

    const untested = await app.inject({
      method: 'POST',
      url: '/settings/test-proxy',
      payload: { httpProxy: '  ', testUrl },
    });
    expect(untested.statusCode).toBe(200);
    expect(proxied).toHaveLength(1);
  });
});

describe('settings routes', () => {
  const testS3 = (host: string) =>
    app.inject({
      method: 'POST',
      url: '/settings/test-s3',
      payload: { accessKeyId: 'k', secretAccessKey: 's', region: 'us-east-1', endpoint: `http://${host}:${port}` },
    });

  it.each(IN_CLUSTER)('test-s3 reaches %s directly', async (host) => {
    config.updateProxyConfig(proxyUrl, proxyUrl);

    expect((await testS3(host)).statusCode).toBe(200);

    expect(served).toEqual([`GET ${host}:${port}/`]);
    expect(proxied).toEqual([]);
  });

  it('PUT /proxy changes the list, and keeps it if it is not sent', async () => {
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/settings/proxy', payload });
    const proxies = { httpProxy: proxyUrl, httpsProxy: proxyUrl };

    await put(proxies);
    await testS3('s3.example.test');
    expect(proxied).toHaveLength(1);

    expect((await put({ ...proxies, noProxy: 'other.test example.test' })).statusCode).toBe(200);
    await testS3('s3.example.test');
    expect(proxied).toHaveLength(1);

    await put(proxies);
    await testS3('s3.example.test');
    expect(proxied).toHaveLength(1);

    await put({ ...proxies, noProxy: '' });
    await testS3('s3.example.test');
    expect(proxied).toHaveLength(2);

    expect((await put({ ...proxies, noProxy: ['example.test'] })).statusCode).toBe(400);
  });

  it.each(['s3.example.test', '127.0.0.1', 'minio.ns.svc'])(
    'test-proxy sends the request for %s through the proxy, whatever NO_PROXY says',
    async (host) => {
      config.updateProxyConfig('', '', '*');
      const testUrl = `http://${host}:${port}/`;

      const response = await app.inject({
        method: 'POST',
        url: '/settings/test-proxy',
        payload: { httpProxy: proxyUrl, httpsProxy: '', testUrl },
      });

      expect(response.statusCode).toBe(200);
      expect(proxied).toEqual([`GET ${testUrl}`]);
    },
  );
});

describe('Hugging Face', () => {
  const testToken = () =>
    app.inject({ method: 'POST', url: '/settings/test-huggingface', payload: { hfToken: 't' } });
  const importModel = () =>
    app.inject({
      method: 'POST',
      url: '/objects/huggingface-import',
      payload: { modelId: 'org/model', bucketName: 'bucket', destinationType: 's3' },
    });

  it.each([
    ['token test', testToken],
    ['import', importModel],
  ])('%s: through the proxy, or directly if in NO_PROXY', async (_name, send) => {
    config.updateProxyConfig('', proxyUrl);
    await send();
    expect(proxied).toEqual(['CONNECT huggingface.co:443']);
    expect(resolved).toEqual([]);

    proxied.length = 0;
    config.updateProxyConfig('', proxyUrl, 'huggingface.co');
    await send();
    expect(proxied).toEqual([]);
    expect(resolved).toEqual(['huggingface.co']);
  });

  /** Answers the requests to https://huggingface.co with a redirect. The rest is real */
  const redirectHuggingFace = (location: string) =>
    jest.spyOn(https, 'request').mockImplementation(((_options: unknown, callback: any) => {
      const request: any = new EventEmitter();
      Object.assign(request, { destroy: jest.fn(), setTimeout: jest.fn(), write: jest.fn() });
      request.end = () => {
        const response: any = new http.IncomingMessage(new net.Socket());
        response.statusCode = 302;
        response.headers = { location };
        process.nextTick(() => {
          if (callback) callback(response);
          else request.emit('response', response);
        });
      };
      return request;
    }) as any);

  it('import: decides again for each redirect, of the model information and of the files', async () => {
    const external = `http://cdn.example.test:${port}`;
    const exempt = `http://mirror.internal.test:${port}`;
    redirects.set('/1', `${exempt}/2`);
    redirects.set('/2', `http://minio.ns.svc:${port}/3`);
    redirects.set('/3', `${external}/json`);
    redirectHuggingFace(`${external}/1`);
    useEndpoint(`http://minio:${port}`);
    config.updateProxyConfig(proxyUrl, proxyUrl, '.internal.test');
    const queue = jest.spyOn(transferQueue, 'queueJob').mockReturnValue('job');

    const hops = ['cdn.example.test', 'mirror.internal.test', 'minio.ns.svc', 'cdn.example.test'].map(
      (host, i) => `GET ${host}:${port}/${['1', '2', '3', 'json'][i]}`,
    );
    const expectedAtProxy = [`GET ${external}/1`, `GET ${external}/json`];

    expect((await importModel()).statusCode).toBe(200);
    expect(served).toEqual(hops);
    expect(proxied).toEqual(expectedAtProxy);

    served.length = 0;
    proxied.length = 0;
    const [, [file], download] = queue.mock.calls[0];
    // The upload that follows needs a real S3 server, as does the check before for an existing file
    await download(file, new AbortController().signal, () => undefined).catch(() => undefined);
    expect(served.filter((request) => request.startsWith('GET ')).slice(0, 4)).toEqual(hops);
    expect(proxied).toEqual(expectedAtProxy);
  });
});

describe('redirects of the Hugging Face token test', () => {
  it('decides again for each redirect', async () => {
    const external = `http://cdn.example.test:${port}`;
    redirects.set('/a', `http://mirror.internal.test:${port}/b`);
    redirects.set('/b', `${external}/json`);
    config.updateProxyConfig(proxyUrl, proxyUrl, '.internal.test');
    const { get } = axios;
    // Only the start of the chain is replaced, as it needs the certificate of huggingface.co
    jest.spyOn(axios, 'get').mockImplementation((_url, options) => get(`${external}/a`, options));

    const response = await app.inject({
      method: 'POST',
      url: '/settings/test-huggingface',
      payload: { hfToken: 't' },
    });

    expect(response.statusCode).toBe(200);
    expect(served.map((line) => line.split('/')[1])).toEqual(['a', 'b', 'json']);
    // The first request got the agent of https://huggingface.co, which does not apply to http
    expect(proxied).toEqual([`GET ${external}/json`]);
  });
});

describe('with a proxy address that is not valid', () => {
  const BAD = 'http://us3r:s3cr3t@proxy.example.test:99999';
  const MESSAGE = 'The proxy address is not valid';
  const s3Settings = (host: string) => ({
    accessKeyId: 'k',
    secretAccessKey: 's',
    region: 'us-east-1',
    endpoint: `http://${host}:${port}`,
  });
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    logged = (['log', 'warn', 'error'] as const).map((name) =>
      jest.spyOn(console, name).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    // No part of the address is logged
    expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toMatch(/us3r|s3cr3t/);
  });

  it('starts, fails the requests that need the proxy, and works once corrected', async () => {
    Object.assign(process.env, { HTTP_PROXY: BAD, HTTPS_PROXY: BAD, AWS_ACCESS_KEY_ID: 'k' });
    process.env.AWS_S3_ENDPOINT = `http://s3.example.test:${port}`;
    const fresh = Fastify();
    let freshConfig!: typeof config;
    /* eslint-disable @typescript-eslint/no-require-imports */
    jest.isolateModules(() => {
      freshConfig = require('../../src/utils/config');
      fresh.register(require('../../src/routes/api/settings/index').default, { prefix: '/settings' });
      fresh.register(require('../../src/routes/api/buckets/index').default, { prefix: '/buckets' });
    });
    /* eslint-enable @typescript-eslint/no-require-imports */
    delete process.env.AWS_S3_ENDPOINT;
    const buckets = () => fresh.inject({ method: 'GET', url: '/buckets' });

    const failed = await buckets();
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: 'InvalidProxy', message: MESSAGE });
    expect([...served, ...proxied]).toEqual([]);

    await fresh.inject({ method: 'PUT', url: '/settings/s3', payload: s3Settings('minio.ns.svc') });
    expect((await buckets()).statusCode).toBe(200);
    expect(proxied).toEqual([]);

    await fresh.inject({ method: 'PUT', url: '/settings/s3', payload: s3Settings('s3.example.test') });
    await fresh.inject({ method: 'PUT', url: '/settings/proxy', payload: { httpProxy: proxyUrl } });
    expect((await buckets()).statusCode).toBe(200);
    expect(proxied.length).toBeGreaterThan(0);

    freshConfig.getS3Config().s3Client.destroy();
    await fresh.close();
  });

  it.each([
    ['test-s3', '/settings/test-s3', () => s3Settings('s3.example.test')],
    ['test-huggingface', '/settings/test-huggingface', () => ({ hfToken: 't' })],
    ['import', '/objects/huggingface-import', () => ({ modelId: 'o/m', bucketName: 'bucket', destinationType: 's3' })],
  ])('%s fails and says why, without sending anything', async (_name, url, payload) => {
    config.updateProxyConfig(BAD, BAD);

    const response = await app.inject({ method: 'POST', url, payload: payload() });

    expect(response.statusCode).toBe(500);
    expect(response.json().message).toContain(MESSAGE);
    expect(response.payload).not.toMatch(/us3r|s3cr3t/);
    expect([...served, ...proxied, ...resolved]).toEqual([]);
  });

  it('an upload fails and says why', async () => {
    config.updateProxyConfig(BAD, BAD);
    useEndpoint(`http://s3.example.test:${port}`);
    const form = new FormData();
    form.append('file', new Blob(['text']), 'a.txt');
    const { headers, body } = new Request('http://x', { method: 'POST', body: form });
    const uploads = Fastify();
    await uploads.register(fastifyMultipart);
    await uploads.register(objectRoutes, { prefix: '/objects' });

    const response = await uploads.inject({
      method: 'POST',
      url: `/objects/upload/bucket/${Buffer.from('a.txt').toString('base64')}`,
      headers: { 'content-type': headers.get('content-type')! },
      payload: Buffer.from(await new Response(body).arrayBuffer()),
    });
    await uploads.close();

    expect(response.json()).toEqual({ error: 'InvalidProxy', message: MESSAGE });
    expect([...served, ...proxied, ...resolved]).toEqual([]);
  });

  it('test-huggingface says why when only a redirect needs the proxy', async () => {
    redirects.set('/a', `http://cdn.example.test:${port}/b`);
    config.updateProxyConfig(BAD, '');
    const { get } = axios;
    jest.spyOn(axios, 'get').mockImplementation((_url, options) => get(`http://minio.ns.svc:${port}/a`, options));

    const response = await app.inject({
      method: 'POST',
      url: '/settings/test-huggingface',
      payload: { hfToken: 't' },
    });

    expect(response.json()).toEqual({ error: 'InvalidProxy', message: MESSAGE });
    expect(served).toHaveLength(1);
  });

  it('test-s3 still reaches a host that needs no proxy', async () => {
    config.updateProxyConfig(BAD, BAD);
    const response = await app.inject({
      method: 'POST',
      url: '/settings/test-s3',
      payload: s3Settings('minio.ns.svc'),
    });
    expect(response.statusCode).toBe(200);
  });

  it.each([{ httpProxy: BAD }, { httpsProxy: BAD }, { httpProxy: 'proxy:8080' }])(
    'PUT /proxy and test-proxy refuse %j',
    async (proxies) => {
      config.updateProxyConfig(proxyUrl, '');

      const saved = await app.inject({ method: 'PUT', url: '/settings/proxy', payload: proxies });
      const tested = await app.inject({
        method: 'POST',
        url: '/settings/test-proxy',
        payload: { ...proxies, testUrl: 'http://example.test' },
      });

      for (const response of [saved, tested]) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: 'InvalidProxy', message: MESSAGE });
      }
      expect(config.getProxyConfig().httpProxy).toBe(proxyUrl);
    },
  );
});
