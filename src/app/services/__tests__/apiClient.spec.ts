import { apiClient, ApiError } from '../apiClient';

describe('apiClient', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe('get', () => {
    it('should call fetch with correct URL', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({ data: 'test' }),
      });

      const result = await apiClient.get('my-ns', '/buckets');
      expect(result).toEqual({ data: 'test' });
      expect(global.fetch).toHaveBeenCalledWith('/brewet/api/my-ns/buckets', { signal: undefined });
    });

    it('should encode namespace in URL', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({}),
      });

      await apiClient.get('ns with spaces', '/buckets');
      expect(global.fetch).toHaveBeenCalledWith(
        '/brewet/api/ns%20with%20spaces/buckets',
        expect.any(Object),
      );
    });

    it('should pass abort signal', async () => {
      const controller = new AbortController();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({}),
      });

      await apiClient.get('ns', '/test', controller.signal);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.any(String),
        { signal: controller.signal },
      );
    });
  });

  describe('post', () => {
    it('should send JSON body', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({ created: true }),
      });

      const result = await apiClient.post('ns', '/buckets', { bucketName: 'test' });
      expect(result).toEqual({ created: true });
      expect(global.fetch).toHaveBeenCalledWith(
        '/brewet/api/ns/buckets',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucketName: 'test' }),
        }),
      );
    });
  });

  describe('delete', () => {
    it('should send DELETE request', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({}),
      });

      await apiClient.delete('ns', '/buckets/my-bucket');
      expect(global.fetch).toHaveBeenCalledWith(
        '/brewet/api/ns/buckets/my-bucket',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  describe('error handling', () => {
    it('should throw ApiError on 401', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: () => Promise.resolve(''),
      });

      await expect(apiClient.get('ns', '/test')).rejects.toThrow(ApiError);
      await expect(apiClient.get('ns', '/test')).rejects.toThrow('Unauthorized');
    });

    it('should throw ApiError with 503 message', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: () => Promise.resolve(''),
      });

      await expect(apiClient.get('ns', '/test')).rejects.toThrow('Brewet is not running');
    });

    it.each([
      [
        'says that Brewet is not running when the BFF cannot reach it',
        { error: 'Storage backend is unreachable', detail: 'Start the Brewet container first.' },
        'Brewet is not running. Start Brewet to access storage.',
      ],
      [
        'shows the reason when the storage backend answers 503',
        { error: 'SlowDown', message: 'An S3 service error occurred' },
        'An S3 service error occurred',
      ],
    ])('%s', async (_name, body, message) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: () => Promise.resolve(JSON.stringify(body)),
      });

      const upload = apiClient.uploadFile('ns', '/local/files/local-0/YQ', new File(['a'], 'a'));

      await expect(upload).rejects.toMatchObject({ message, status: 503 });
      await expect(apiClient.get('ns', '/test')).rejects.toMatchObject({ message, status: 503 });
    });

    it('should throw ApiError with response body for other errors', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: () => Promise.resolve('Something went wrong'),
      });

      await expect(apiClient.get('ns', '/test')).rejects.toThrow('Something went wrong');
    });
  });

  describe('uploadFile', () => {
    it('should throw the message of a refused upload', async () => {
      const message = 'File too large: the maximum upload size is 20.00 GB';
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 413,
        statusText: 'Payload Too Large',
        text: () => Promise.resolve(JSON.stringify({ error: 'Payload Too Large', message })),
      });

      const upload = apiClient.uploadFile('ns', '/local/files/local-0/YQ', new File(['a'], 'a'));

      await expect(upload).rejects.toMatchObject({ message, status: 413 });
    });
  });

  describe('getDownloadUrl', () => {
    it('should return the full URL', () => {
      const url = apiClient.getDownloadUrl('ns', '/api/objects/download/bucket/key');
      expect(url).toBe('/brewet/api/ns/api/objects/download/bucket/key');
    });
  });
});
