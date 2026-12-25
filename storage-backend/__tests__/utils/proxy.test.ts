import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import * as proxy from '../../src/utils/proxy';

const { INVALID_PROXY, isValidProxy, proxyAgentFor, s3Url } = proxy;
const shouldBypassProxy = (url: string, noProxy?: string) => proxy.shouldBypassProxy(new URL(url), noProxy);

describe('shouldBypassProxy', () => {
  const original = process.env.no_proxy;

  beforeEach(() => {
    delete process.env.no_proxy;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = original;
  });

  it.each([
    'http://localhost:9000',
    'http://LOCALHOST.:9000',
    'https://127.0.0.1',
    'http://127.255.0.9:80/path',
    'http://127.1:9000',
    'http://[::1]:9000',
    'http://[::ffff:127.0.0.1]:9000',
  ])('always skips the proxy for loopback %s', (url) => {
    expect(shouldBypassProxy(url)).toBe(true);
  });

  it.each([
    'http://minio',
    'http://minio.:9000',
    'http://minio.my-project.svc:9000',
    'https://s3.openshift-storage.SVC',
    'http://minio.my-project.svc.cluster.local:9000',
    'http://minio.my-project.svc.cluster.local.:9000',
    'http://pod-0.minio.my-project.svc.cluster.local:9000',
  ])('always skips the proxy for %s, inside the cluster', (url) => {
    expect(shouldBypassProxy(url)).toBe(true);
  });

  it.each([
    'http://example.com',
    'http://localhost.example.com',
    'http://128.0.0.1',
    'http://10.0.0.1',
    'http://[::2]',
    'http://minio.my-project',
    'http://minio.my-project.svc.example.com',
    'http://svc.example.com',
    'http://a.evilsvc',
    'http://minio.my-project.svc.cluster.local.example.com',
    'http://badcluster.local',
    'http://cluster.local.example.com',
    'minio:9000',
  ])('uses the proxy for "%s" without NO_PROXY', (url) => {
    expect(shouldBypassProxy(url)).toBe(false);
  });

  it.each([
    ['example.com', 'http://example.com', true],
    ['example.com', 'https://a.b.EXAMPLE.com.', true],
    ['.example.com', 'http://example.com', true],
    ['.example.com', 'http://a.example.com', true],
    ['*.example.com', 'http://a.example.com', true],
    ['EXAMPLE.com.', 'http://a.example.com', true],
    ['example.com', 'http://badexample.com', false],
    ['a.example.com', 'http://example.com', false],
    ['other, example.com ,more', 'http://example.com', true],
    ['other example.com', 'http://example.com', true],
    ['*', 'https://anything.test', true],
    ['other,*', 'https://anything.test', true],
    ['minio.my-project', 'http://minio.my-project:9000', true],
    ['example.com:8080', 'http://example.com:8080', true],
    ['example.com:8080', 'http://example.com:8081', false],
    ['example.com:80', 'http://example.com', true],
    ['example.com:443', 'https://example.com', true],
    ['example.com:443', 'http://example.com', false],
    ['10.1.2.3', 'http://10.1.2.3', true],
    ['10.1.2.3:9000', 'http://10.1.2.3:9000', true],
    ['10.1.2.3:9000', 'http://10.1.2.3', false],
    ['1.2.3', 'http://10.1.2.3', false],
    ['.2.3', 'http://10.1.2.3', false],
    ['10.0.0.0/8', 'http://10.200.0.1', true],
    ['10.0.0.0/8', 'http://11.0.0.1', false],
    ['10.0.0.0/8', 'http://ten.example.com', false],
    ['10.0.0.0/33', 'http://10.0.0.1', false],
    ['10.0.0.0/', 'http://10.0.0.1', false],
    ['fd00::1', 'http://[fd00:0:0::1]', true],
    ['[fd00::1]', 'http://[fd00::1]:9000', true],
    ['[fd00::1]:9000', 'http://[fd00::1]:9000', true],
    ['[fd00::1]:9000', 'http://[fd00::1]:9001', false],
    ['fd00::/8', 'http://[fd12::5]', true],
    ['fd00::/8', 'http://[fe80::5]', false],
  ])('NO_PROXY=%s and %s', (noProxy, url, expected) => {
    expect(shouldBypassProxy(url, noProxy)).toBe(expected);
  });

  it('adds no_proxy to the list, read on every call', () => {
    expect(shouldBypassProxy('http://lower.test', 'upper.test')).toBe(false);
    process.env.no_proxy = 'lower.test';
    expect(shouldBypassProxy('http://lower.test', 'upper.test')).toBe(true);
    expect(shouldBypassProxy('http://upper.test', 'upper.test')).toBe(true);
    expect(shouldBypassProxy('http://other.test', 'upper.test')).toBe(false);
  });

  it('gives the agent of the proxy, or none for a bypassed URL', () => {
    const proxies = { httpProxy: 'http://a:1', httpsProxy: 'http://b:2' };
    const http = proxyAgentFor('http://example.com', proxies);
    const https = proxyAgentFor('HTTPS://example.com', proxies);
    expect(http).toBeInstanceOf(HttpProxyAgent);
    expect(http!.proxy.host).toBe('a:1');
    expect(https).toBeInstanceOf(HttpsProxyAgent);
    expect(https!.proxy.host).toBe('b:2');

    expect(proxyAgentFor('http://localhost:9000', proxies)).toBeUndefined();
    expect(proxyAgentFor('https://example.com', { ...proxies, noProxy: 'example.com' })).toBeUndefined();
    expect(proxyAgentFor('https://example.com', { ...proxies, httpsProxy: '' })).toBeUndefined();
  });

  it.each([' https://a.test', '\thttps://a.test', '\nhttps://a.test', 'ht\ntps://a.test', 'HTTPS://a.test'])(
    'reads the scheme of %j as the clients do',
    (url) => {
      const agent = proxyAgentFor(url, { httpProxy: 'http://a:1', httpsProxy: 'http://b:2' });
      expect(agent).toBeInstanceOf(HttpsProxyAgent);
      expect(proxyAgentFor(url, { httpProxy: 'http://a:1', httpsProxy: '' })).toBeUndefined();
    },
  );

  it.each(['', 'not a url'])('gives none for "%s", which no request can be sent to', (url) => {
    expect(proxyAgentFor(url, { httpProxy: 'http://a:1', httpsProxy: 'http://b:2' })).toBeUndefined();
  });

  it('refuses an invalid address only for the requests that need it', () => {
    const proxies = { httpProxy: 'http://u:p@host:99999', httpsProxy: 'http://b:2', noProxy: 'exempt.test' };
    expect(() => proxyAgentFor('http://example.com', proxies)).toThrow(new Error(INVALID_PROXY));
    expect(proxyAgentFor('https://example.com', proxies)).toBeDefined();
    expect(proxyAgentFor('http://exempt.test', proxies)).toBeUndefined();
    expect(proxyAgentFor('http://minio:9000', proxies)).toBeUndefined();
  });
});

describe('isValidProxy', () => {
  it.each(['', 'http://proxy:8080', 'https://user:p%40ss@proxy', 'http://[fd00::1]:3128/', '  ', ' http://proxy:8080 ', 'http://proxy:8080/path', 'http://u%40x:p%2Fw@proxy:8080/'])('accepts "%s"', (a) => {
    expect(isValidProxy(a)).toBe(true);
  });

  it.each(['proxy', 'proxy:8080', 'socks5://proxy:1080', 'http://', 'http://u:p@host:99999', 'http://us3r:s3cr3t', 'http://u:100%@proxy', 'http://us3r:1234#x@proxy:3128', 'http://us3r:1234/x@proxy:3128', 'http://us3r:1234?x@proxy:3128', 'http://us3r:1234\\x@proxy:3128', 'http://u%E2:%82%AC@proxy', 'http://proxy:8080\\path', 'tcp://proxy:8080'])(
    'refuses "%s"',
    (a) => expect(isValidProxy(a)).toBe(false),
  );
});

describe('s3Url', () => {
  const NAMES = ['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3'];
  const original = NAMES.map((name) => process.env[name]);

  beforeEach(() => NAMES.forEach((name) => delete process.env[name]));
  afterAll(() =>
    NAMES.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    }),
  );

  it('is that of the variables of the SDK, if there is no endpoint', () => {
    process.env.AWS_ENDPOINT_URL = ' http://all:1 ';
    expect(s3Url('', 'us-east-1')).toBe('http://all:1');
    process.env.AWS_ENDPOINT_URL_S3 = 'http://s3:2';
    expect(s3Url('', 'us-east-1')).toBe('http://s3:2');
    expect(s3Url('http://minio:9000', 'us-east-1')).toBe('http://minio:9000');
  });

  it('is the endpoint, or the one of AWS if there is none', () => {
    expect(s3Url('http://minio:9000', 'us-east-1')).toBe('http://minio:9000');
    expect(s3Url('', 'eu-west-1')).toBe('https://s3.eu-west-1.amazonaws.com');
    expect(s3Url('', 'cn-north-1')).toBe('https://s3.cn-north-1.amazonaws.com.cn');
  });
});
