import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { addProject, FakeCluster, paths } from '../../__tests__/fakeCluster';
import { BrewetProvider } from '../../context/BrewetContext';
import { useBrewetContainer } from '../useBrewetContainer';
import { useProjects } from '../useProjects';

jest.mock('../useProjects');

function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(MemoryRouter, null, React.createElement(BrewetProvider, null, children));
}

const mockDeployment = {
  metadata: { name: 'brewet-storage-backend', namespace: 'test-ns' },
  spec: { replicas: 1 },
  status: { readyReplicas: 1 },
};

describe('useBrewetContainer', () => {
  beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
    (useProjects as jest.Mock).mockReturnValue({
      projects: [],
      loading: false,
      error: null,
      refresh: jest.fn().mockResolvedValue([]),
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(mockDeployment),
    });
  });

  it('should provide lifecycle actions', () => {
    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    expect(result.current.startContainer).toBeDefined();
    expect(result.current.stopContainer).toBeDefined();
    expect(result.current.deleteContainer).toBeDefined();
    expect(result.current.createContainer).toBeDefined();
    expect(result.current.updateContainer).toBeDefined();
    expect(result.current.isActioning).toBe(false);
  });

  it('should start container by scaling to 1', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ...mockDeployment,
          spec: { replicas: 0 },
          status: { readyReplicas: 0 },
        }),
      })
      .mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('stopped');
    });

    await act(async () => {
      result.current.startContainer();
    });

    const scaleCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string]) => call[0].includes('/scale'),
    );
    expect(scaleCalls).toHaveLength(1);

    const body = JSON.parse(scaleCalls[0][1].body);
    expect(body.spec.replicas).toBe(1);
  });

  it('should stop container by scaling to 0', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(mockDeployment),
      })
      .mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('running');
    });

    await act(async () => {
      result.current.stopContainer();
    });

    const scaleCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string]) => call[0].includes('/scale'),
    );
    expect(scaleCalls).toHaveLength(1);

    const body = JSON.parse(scaleCalls[0][1].body);
    expect(body.spec.replicas).toBe(0);
  });

  it('should start as many pods as there were before the stop', async () => {
    const cluster = new FakeCluster();
    addProject(cluster, 'one');
    global.fetch = cluster.fetch as unknown as typeof fetch;
    localStorage.setItem('brewet.selected-project', 'one');
    const { deployment: path } = paths('one');
    const scaleByHand = (replicas: number) => {
      const deployment = cluster.get(path);
      deployment.spec.replicas = replicas;
      deployment.status = { observedGeneration: deployment.metadata.generation, replicas, updatedReplicas: replicas, readyReplicas: replicas };
      cluster.add(path, deployment);
    };
    const { result } = renderHook(() => useBrewetContainer(), { wrapper });
    const stopAndStart = async (replicas: number) => {
      scaleByHand(replicas);
      await act(async () => result.current.refreshContainerStatus());
      expect(result.current.containerInfo?.replicas).toBe(replicas);
      const before = cluster.get(path);
      await act(async () => result.current.stopContainer());
      expect(cluster.get(path).spec).toEqual({ ...before.spec, replicas: 0 });
      await act(async () => result.current.refreshContainerStatus());
      await act(async () => result.current.startContainer());
      expect(cluster.get(path).spec).toEqual(before.spec);
      expect(cluster.get(path).metadata.annotations).toMatchObject({ note: 'keep' });
    };
    await stopAndStart(1);
    await stopAndStart(2);
    // The number noted before is not used again
    await stopAndStart(1);
    await stopAndStart(3);
  });

  describe('with a note of the number of pods', () => {
    const { deployment: path } = paths('one');
    let cluster: FakeCluster;
    const open = async (replicas: number, note?: string) => {
      cluster = new FakeCluster();
      addProject(cluster, 'one');
      const deployment = cluster.get(path);
      deployment.spec.replicas = replicas;
      if (note !== undefined) deployment.metadata.annotations = { 'brewet/replicas-before-stop': note };
      cluster.add(path, deployment);
      global.fetch = cluster.fetch as unknown as typeof fetch;
      localStorage.setItem('brewet.selected-project', 'one');
      const { result } = renderHook(() => useBrewetContainer(), { wrapper });
      await waitFor(() => expect(result.current.containerInfo?.replicas).toBe(replicas));
      return result;
    };

    it.each([['3', 3], ['0', 1], ['-4', 1], ['3abc', 1], ['', 1], ['1e9', 1], ['100000', 1], ['9999999999', 1]])(
      'starts from the note "%s" with %i',
      async (note, expected) => {
        const result = await open(0, note);
        await act(async () => result.current.startContainer());
        expect(cluster.get(path).spec.replicas).toBe(expected);
      },
    );

    it('stops without the note if the user may only scale', async () => {
      const result = await open(3);
      global.fetch = ((url: string, init?: RequestInit) =>
        init?.method === 'PUT' && url.endsWith('/brewet-storage-backend')
          ? Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve('forbidden') } as Response)
          : cluster.fetch(url, init)) as unknown as typeof fetch;
      await act(async () => result.current.stopContainer());
      expect(cluster.get(path).spec.replicas).toBe(0);
    });

    it('keeps the note if someone else has stopped it already', async () => {
      const result = await open(3, '3');
      const deployment = cluster.get(path);
      deployment.spec.replicas = 0;
      cluster.add(path, deployment);
      await act(async () => result.current.stopContainer());
      expect(cluster.get(path).metadata.annotations).toEqual({ 'brewet/replicas-before-stop': '3' });
    });
  });

  it('should delete all four resources including settings secret', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(mockDeployment),
      })
      .mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ kind: 'Status' }) });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('running');
    });

    await act(async () => {
      result.current.deleteContainer();
    });

    const deleteCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'DELETE',
    );
    expect(deleteCalls).toHaveLength(4);
    expect(deleteCalls[0][0]).toContain('networkpolicies');
    expect(deleteCalls[1][0]).toContain('services');
    expect(deleteCalls[2][0]).toContain('deployments');
    expect(deleteCalls[3][0]).toContain('secrets');
  });

  it('should not take a login page for a deleted object', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(new Error('not JSON')) });
    const { result } = renderHook(() => useBrewetContainer(), { wrapper });
    let success = true;
    await act(async () => { success = await result.current.deleteContainer(); });
    expect(success).toBe(false);
    expect((global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  });

  it('should create secret, deployment, service, and network policy', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => Promise.resolve(
      url === '/brewet/api/config'
        ? { ok: true, status: 200, json: () => Promise.resolve({ bffNamespace: 'bff' }) }
        : init?.method === 'POST'
        ? { ok: true, status: 201, json: () => Promise.resolve({ metadata: { resourceVersion: '1' } }) }
        : { ok: false, status: 404, text: () => Promise.resolve('') },
    ));

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('none');
    });

    let results: Array<{ resource: string; success: boolean }> = [];
    await act(async () => {
      results = await result.current.createContainer({
        dataConnection: null,
        pvcMounts: [],
      });
    });

    expect(results).toHaveLength(4);
    expect(results.every((r) => r.success)).toBe(true);

    const postCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'POST',
    );
    expect(postCalls).toHaveLength(4);
  });

  it('should rollback on partial create failure', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    let callCount = 0;
    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/brewet/api/config') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ bffNamespace: 'bff' }) });
      }
      if (!init?.method || init.method === 'GET') {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}), text: () => Promise.resolve('') });
      }
      if (init.method === 'POST') {
        callCount++;
        if (callCount === 2) {
          return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('error') });
        }
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ metadata: { resourceVersion: '1' } }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ kind: 'Status' }) });
    });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('none');
    });

    let results: Array<{ resource: string; success: boolean }> = [];
    await act(async () => {
      results = await result.current.createContainer({
        dataConnection: null,
        pvcMounts: [],
      });
    });

    const failedResource = results.find((r) => !r.success);
    expect(failedResource).toBeDefined();

    const deleteCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'DELETE',
    );
    expect(deleteCalls.length).toBeGreaterThan(0);
  });

  it('should not replace or delete objects that someone else creates at the same time (409)', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/brewet/api/config') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ bffNamespace: 'bff' }) });
      }
      if (!init?.method || init.method === 'GET') {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}), text: () => Promise.resolve('') });
      }
      if (init.method === 'POST') {
        return Promise.resolve({ ok: false, status: 409, text: () => Promise.resolve('AlreadyExists') });
      }
      if (init.method === 'PUT') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ kind: 'Status' }) });
    });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('none');
    });

    let results: Array<{ resource: string; success: boolean }> = [];
    await act(async () => {
      results = await result.current.createContainer({
        dataConnection: null,
        pvcMounts: [],
      });
    });

    expect(results.some((r) => !r.success)).toBe(true);
    const writes = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => ['PUT', 'DELETE'].includes(call[1]?.method as string),
    );
    expect(writes).toEqual([]);
  });

  it('should PUT settings secret and PUT deployment for update', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    const currentDeployment = {
      ...mockDeployment,
      metadata: { ...mockDeployment.metadata, resourceVersion: '12345' },
      spec: { replicas: 1, template: { spec: { containers: [{ name: 'storage-backend' }] } } },
    };

    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(currentDeployment),
      })
      .mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(currentDeployment) });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('running');
    });

    await act(async () => {
      await result.current.updateContainer({
        dataConnection: null,
        pvcMounts: [],
        settings: { maxFilesPerPage: 50 },
        edited: { settings: ['maxFilesPerPage'] },
        dataConnectionNames: [],
      });
    });

    const secretPutCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'PUT' && call[0].includes('secrets'),
    );
    expect(secretPutCalls).toHaveLength(1);

    const deployGetCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => (!call[1]?.method || call[1]?.method === 'GET') && call[0].includes('deployments/brewet-storage-backend'),
    );
    expect(deployGetCalls.length).toBeGreaterThanOrEqual(1);

    const deployPutCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'PUT' && call[0].includes('deployments'),
    );
    expect(deployPutCalls).toHaveLength(1);
    expect(deployPutCalls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(deployPutCalls[0][1].body as string);
    expect(body.metadata.resourceVersion).toBe('12345');
  });

  it('should report the failure and rollback if a request ends without an answer during create', async () => {
    localStorage.setItem('brewet.selected-project', 'test-ns');

    let abortCalled = false;
    const abortError = Object.assign(new Error('AbortError'), { name: 'AbortError' });

    let postCallCount = 0;
    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/brewet/api/config') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ bffNamespace: 'bff' }) });
      }
      if (!init?.method || init.method === 'GET') {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}), text: () => Promise.resolve('') });
      }
      if (init.method === 'POST') {
        postCallCount++;
        if (postCallCount === 1) {
          return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ metadata: { resourceVersion: '1' } }) });
        }
        // Second POST (Service) throws AbortError
        abortCalled = true;
        return Promise.reject(abortError);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ kind: 'Status' }) });
    });

    const { result } = renderHook(() => useBrewetContainer(), { wrapper });

    await waitFor(() => {
      expect(result.current.containerStatus).toBe('none');
    });

    let results: Array<{ resource: string; success: boolean; error?: string }> = [];
    await act(async () => {
      results = await result.current.createContainer({
        dataConnection: null,
        pvcMounts: [],
      });
    });

    expect(abortCalled).toBe(true);

    const failure = results.find((r) => !r.success);
    expect(failure?.resource).toBe('Service');
    expect(failure?.error).toContain('AbortError');

    // Secret was created before abort — rollback DELETE should be issued
    const deleteCalls = (global.fetch as jest.Mock).mock.calls.filter(
      (call: [string, RequestInit]) => call[1]?.method === 'DELETE',
    );
    expect(deleteCalls.length).toBeGreaterThan(0);
    expect(deleteCalls.some((call: [string]) => call[0].includes('secrets'))).toBe(true);
  });
});
