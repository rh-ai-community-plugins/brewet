import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
}

describe('Rate limits', () => {
  const env = process.env;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });
  let backend: http.Server;
  let bff: http.Server | undefined;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    backend = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.end());
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  });

  afterAll((done) => {
    agent.destroy();
    backend.close(done);
  });

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    process.env = env;
    warn.mockRestore();
    await new Promise((resolve) => (bff ? bff.close(resolve) : resolve(undefined)));
    bff = undefined;
  });

  /** Starts the proxy with its limits read from `settings`. */
  async function startBff(settings: Record<string, string> = {}): Promise<void> {
    const { port } = backend.address() as AddressInfo;
    process.env = { ...env, STORAGE_BACKEND_URL: `http://127.0.0.1:${port}`, ...settings };
    const app = express();
    jest.isolateModules(() => {
      app.use('/api', require('../src/routes/storageProxy').createStorageProxyRouter());
    });
    await new Promise<void>((resolve) => {
      bff = app.listen(0, '127.0.0.1', resolve);
    });
  }

  function send(method: string, path: string, headers = {}, body = ''): Promise<Answer> {
    const { port } = bff!.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = http.request({ port, host: '127.0.0.1', agent, method, path, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const list = (project = 'my-project') => send('GET', `/api/${project}/buckets`);
  const upload = () =>
    send(
      'POST',
      '/api/my-project/objects/upload/bucket/YQ',
      { 'Content-Type': 'multipart/form-data; boundary=x' },
      '--x\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\na\r\n--x--\r\n',
    );

  async function getStatuses(count: number, request: () => Promise<Answer>): Promise<number[]> {
    const answers = await Promise.all(Array.from({ length: count }, request));
    return [...new Set(answers.map(({ status }) => status))];
  }

  it('lets a folder of thousands of small files through', async () => {
    await startBff();

    expect(await getStatuses(3000, upload)).toEqual([200]);
    expect((await list()).status).toBe(200);
  }, 60_000);

  it('lets several users behind one address list and preview files', async () => {
    await startBff();

    expect(await getStatuses(1500, () => list())).toEqual([200]);
  }, 60_000);

  it('uses the configured limits, and says when to try again', async () => {
    await startBff({ RATE_LIMIT_MAX: '2', RATE_LIMIT_UPLOAD_MAX: '3', RATE_LIMIT_WINDOW_MS: '30000' });

    expect(await getStatuses(3, upload)).toEqual([200]);
    const refusedUpload = await upload();
    expect(refusedUpload.status).toBe(429);
    expect(Number(refusedUpload.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(refusedUpload.headers['retry-after'])).toBeLessThanOrEqual(30);

    // Uploads did not use up the other requests
    expect(await getStatuses(2, () => list())).toEqual([200]);
    const refusedList = await list();
    expect(refusedList.status).toBe(429);
    expect(refusedList.headers['retry-after']).toBeDefined();
  });

  it('counts every project apart', async () => {
    await startBff({ RATE_LIMIT_MAX: '1' });

    expect((await list('project-a')).status).toBe(200);
    expect((await list('project-a')).status).toBe(429);
    expect((await list('project-b')).status).toBe(200);
  });

  it('accepts requests again after the time in Retry-After', async () => {
    await startBff({ RATE_LIMIT_UPLOAD_MAX: '1', RATE_LIMIT_WINDOW_MS: '1000' });
    await upload();
    const refused = await upload();
    expect(refused.status).toBe(429);

    await new Promise((resolve) => setTimeout(resolve, Number(refused.headers['retry-after']) * 1000));

    expect((await upload()).status).toBe(200);
  });

  it.each(['0', '-5', '100abc', '1e3', '2.5', 'none'])(
    'reports the unusable limit %p and uses the default',
    async (value) => {
      await startBff({ RATE_LIMIT_MAX: value });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('RATE_LIMIT_MAX must be a whole number'));
      expect((await list()).headers['ratelimit']).toContain('"6000-in-1min"');
      expect((await upload()).headers['ratelimit']).toContain('"30000-in-1min"');
    },
  );

  it('uses the defaults without a warning when nothing is set', async () => {
    await startBff({ RATE_LIMIT_MAX: '', RATE_LIMIT_UPLOAD_MAX: ' ' });

    expect((await list()).headers['ratelimit']).toContain('"6000-in-1min"');
    expect(warn).not.toHaveBeenCalled();
  });
});
