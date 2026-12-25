import { FakeCluster, paths } from '~/app/__tests__/fakeCluster';
import type { ContainerConfig } from '~/app/types/k8s';
import { buildNetworkPolicy, buildService, buildSettingsSecret } from '../k8sResources';
import { setUpContainer } from '../setupContainer';

const path = paths('ns');
const all = [path.secret, path.service, path.networkPolicy, path.deployment];
const config: ContainerConfig = { dataConnection: null, pvcMounts: [], settings: { httpProxy: 'http://new:1' } };
const refused = { status: 403, body: { message: 'refused' } };

let cluster: FakeCluster;
const setUp = () => setUpContainer('ns', config, 'bff');
const existing = () => all.filter((object) => cluster.objects.has(object));
const errors = (results: Awaited<ReturnType<typeof setUp>>) =>
  results.filter(({ success }) => !success).map(({ resource, error }) => `${resource}: ${error}`).join('; ');
/** What an earlier setup left behind, also edited by hand since */
const addLeftovers = () => {
  const secret = buildSettingsSecret('ns', { hfToken: 'hf_old', httpProxy: 'http://old:1' });
  cluster.add(path.secret, { ...secret, stringData: { ...secret.stringData, EXTRA: 'kept' } });
  const service = buildService('ns');
  cluster.add(path.service, { ...service, spec: { ...service.spec, clusterIP: '10.0.0.1', sessionAffinity: 'None' } });
  const policy = buildNetworkPolicy('ns', 'bff');
  policy.spec.ingress[0].from.push({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } } });
  cluster.add(path.networkPolicy, policy);
};

beforeEach(() => {
  cluster = new FakeCluster();
  global.fetch = cluster.fetch as unknown as typeof fetch;
});

describe('setUpContainer', () => {
  it('should create the Deployment last', async () => {
    expect(errors(await setUp())).toBe('');
    expect(cluster.writes().map((write) => write.split('/').pop())).toEqual(['secrets', 'services', 'networkpolicies', 'deployments']);
    expect(existing()).toEqual(all);
  });

  it('should change nothing if Brewet is already set up', async () => {
    addLeftovers();
    cluster.add(path.deployment, { metadata: { name: 'brewet-storage-backend' }, spec: { mine: true } });
    const before = new Map(cluster.objects);
    expect(errors(await setUp())).toMatch(/already set up.*Edit Brewet configuration/);
    expect(cluster.writes()).toEqual([]);
    expect(cluster.objects).toEqual(before);
  });

  it('should use what an earlier setup left, and set only the entered settings in the Secret', async () => {
    addLeftovers();
    const [service, policy, values] = [cluster.get(path.service), cluster.get(path.networkPolicy), cluster.secret(path.secret)];
    const results = await setUp();
    expect(errors(results)).toBe('');
    expect(results.filter(({ existed }) => existed).map(({ resource }) => resource)).toEqual(['Secret', 'Service', 'NetworkPolicy']);
    expect(cluster.get(path.service)).toEqual(service);
    expect(cluster.get(path.networkPolicy)).toEqual(policy);
    expect(cluster.secret(path.secret)).toEqual({ ...values, HTTP_PROXY: 'http://new:1' });
  });

  it('should not delete what an earlier setup left when it fails', async () => {
    addLeftovers();
    cluster.intercept = (method, requested) => (method === 'POST' && requested.endsWith('/deployments') ? refused : undefined);
    expect(errors(await setUp())).toMatch(/refused/);
    expect(existing()).toEqual([path.secret, path.service, path.networkPolicy]);
    expect(cluster.secret(path.secret)).toMatchObject({ HF_TOKEN: 'hf_old', EXTRA: 'kept' });
  });

  it.each([
    ['a Secret of someone else', () => cluster.add(path.secret, { metadata: { name: 'x' }, stringData: { A: 'b' } })],
    ['a Service to another port', () => {
      const service = buildService('ns');
      cluster.add(path.service, { ...service, spec: { ...service.spec, ports: [{ port: 1 }] } });
    }],
    ['a NetworkPolicy for another namespace', () => cluster.add(path.networkPolicy, buildNetworkPolicy('ns', 'old'))],
  ])('should stop before any change because of %s', async (_name, add) => {
    add();
    const before = new Map(cluster.objects);
    expect(errors(await setUp())).toMatch(/already exists in this project, but does not fit.*oc delete (secret|service|networkpolicy) brewet-storage-backend.* -n ns/);
    expect(cluster.writes()).toEqual([]);
    expect(cluster.objects).toEqual(before);
  });

  it('should stop before any change if the project cannot be read', async () => {
    cluster.intercept = (method, requested) => (method === 'GET' && requested === path.networkPolicy ? refused : undefined);
    expect(errors(await setUp())).toMatch(/NetworkPolicy: 403: refused\. Nothing was changed/);
    expect(cluster.writes()).toEqual([]);
  });

  it.each(['secrets', 'services', 'networkpolicies', 'deployments'])('should remove what it created if %s fails, and work again', async (kind) => {
    for (const lost of [false, true]) {
      cluster.intercept = (method, requested) => {
        if (method !== 'POST' || !requested.endsWith(`/${kind}`)) return undefined;
        if (lost) throw new Error('connection lost');
        return refused;
      };
      expect(errors(await setUp())).toMatch(lost ? /connection lost/ : /refused/);
      expect(existing()).toEqual([]);
    }
    cluster.intercept = () => undefined;
    expect(errors(await setUp())).toBe('');
    expect(existing()).toEqual(all);
  });

  it('should go on if an object was created although the connection was lost', async () => {
    cluster.intercept = (method, requested) => {
      if (method !== 'POST' || !requested.endsWith('/deployments')) return undefined;
      cluster.add(path.deployment, { metadata: { name: 'brewet-storage-backend' } });
      return { status: 500, body: { message: 'Kubernetes request failed' } };
    };
    expect(errors(await setUp())).toBe('');
    expect(existing()).toEqual(all);
  });

  it('should leave everything in place if it is not known whether the Deployment exists', async () => {
    cluster.intercept = (method, requested) => {
      if (method === 'POST' && requested.endsWith('/deployments')) {
        cluster.intercept = () => { throw new Error('offline'); };
        throw new Error('connection lost');
      }
      return undefined;
    };
    expect(errors(await setUp())).toMatch(/connection lost.*not known whether it was created/);
    expect(existing()).toEqual([path.secret, path.service, path.networkPolicy]);
    cluster.intercept = () => undefined;
    expect(errors(await setUp())).toBe('');
  });

  it('should tell what could not be removed again, and use it the next time', async () => {
    cluster.intercept = (method, requested) =>
      ((method === 'POST' && requested.endsWith('/deployments')) || (method === 'DELETE' && requested === path.secret) ? refused : undefined);
    const message = errors(await setUp());
    expect(message).toMatch(/Deployment: 403: refused/);
    expect(message).toMatch(/Secret: created before, and not removed again.*oc delete secret brewet-storage-backend-settings -n ns/);
    expect(message).not.toMatch(/was removed again/);
    expect(existing()).toEqual([path.secret]);
    cluster.intercept = () => undefined;
    expect(errors(await setUp())).toBe('');
  });

  it('should not remove anything if a Deployment exists by then, or if that is not known', async () => {
    for (const isKnown of [true, false]) {
      cluster.objects.clear();
      cluster.intercept = (method, requested) => {
        if (method !== 'POST' || !requested.endsWith('/networkpolicies')) return undefined;
        cluster.add(path.deployment, { metadata: {} });
        cluster.intercept = (_method, other) => (!isKnown && other === path.deployment ? refused : undefined);
        return refused;
      };
      expect(errors(await setUp())).toMatch(isKnown ? /Someone else.*nothing was removed/ : /Secret, Service: created before, and left in place/);
      expect(existing()).toEqual([path.secret, path.service, path.deployment]);
    }
  });

  it('should not take a login page for a created object, and tell what may be left', async () => {
    cluster.intercept = (method, requested) => {
      if (method === 'POST' && requested.endsWith('/services')) return refused;
      if (method !== 'POST' || !requested.endsWith('/secrets')) return undefined;
      cluster.add(path.secret, buildSettingsSecret('ns'));
      return { status: 200, body: '<html>Log in</html>' };
    };
    expect(errors(await setUp())).toMatch(/Secret: created before, and not removed again/);
    cluster.objects.clear();
    cluster.intercept = (method) => (method === 'POST' ? { status: 200, body: '<html>Log in</html>' } : undefined);
    expect(errors(await setUp())).toMatch(/Secret: Unexpected answer.*Nothing was created/);
  });

  it('should leave the objects to someone who sets up Brewet at the same time', async () => {
    cluster.intercept = (method, requested) => {
      if (method === 'POST' && requested.endsWith('/deployments')) cluster.add(path.deployment, { metadata: {} });
      return undefined;
    };
    expect(errors(await setUp())).toMatch(/Someone else/);
    expect(existing()).toEqual(all);
  });
});
