/* eslint-disable @typescript-eslint/no-explicit-any */
import { TextDecoder, TextEncoder } from 'util';

export interface Answer {
  status: number;
  body?: unknown;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/** The part of the Kubernetes API that Brewet uses. It stores the objects, and the backend's settings. */
export class FakeCluster {
  objects = new Map<string, any>();
  requests: Array<{ method: string; path: string; body?: any }> = [];
  /** Values sent to the running storage backend, by path */
  backend: Record<string, any> = {};
  /** Answers instead of the cluster, unless it returns undefined */
  intercept: (method: string, path: string) => Answer | undefined | Promise<Answer | undefined> = () => undefined;
  private version = 100;

  add(path: string, object: any) {
    this.objects.set(path, this.stored(object));
  }

  get(path: string) {
    return clone(this.objects.get(path));
  }

  /** The decoded values of a Secret */
  secret(path: string): Record<string, string> {
    const decode = (value: string) => new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
    return Object.fromEntries(
      Object.entries<string>(this.objects.get(path).data ?? {}).map(([key, value]) => [key, decode(value)]),
    );
  }

  writes() {
    return this.requests.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`);
  }

  private stored(object: any) {
    const { stringData, ...rest } = clone(object);
    if (stringData) {
      rest.data = { ...rest.data };
      for (const [key, value] of Object.entries<string>(stringData)) rest.data[key] = base64(value);
    }
    rest.metadata = { ...rest.metadata, resourceVersion: String(++this.version) };
    return rest;
  }

  async handle(method: string, url: string, body?: any): Promise<Answer> {
    const path = url.split('?')[0].replace(/^\/api\/k8s/, '');
    this.requests.push({ method, path, body });
    const answer = await this.intercept(method, path);
    if (answer) return answer;

    if (path === '/brewet/api/config') return { status: 200, body: { bffNamespace: 'bff' } };
    if (path.startsWith('/brewet/api/')) {
      if (method === 'PUT') this.backend[path.replace('/brewet/api/', '')] = body;
      return { status: 200, body: { settings: {} } };
    }
    const failure = (status: number, message: string) => ({ status, body: { kind: 'Status', status: 'Failure', message } });
    const current = this.objects.get(path);
    if (method === 'GET') {
      if (current) return { status: 200, body: clone(current) };
      if (/\/(secrets|persistentvolumeclaims|projects)$/.test(path)) {
        const items = [...this.objects].filter(([key, { metadata }]) =>
          key.startsWith(`${path}/`) && (!url.includes('labelSelector') || metadata.labels?.['opendatahub.io/dashboard'] === 'true'));
        return { status: 200, body: { items: items.map(([, object]) => clone(object)) } };
      }
      return failure(404, `${path} not found`);
    }
    if (method === 'POST') {
      const target = `${path}/${body.metadata.name}`;
      if (this.objects.has(target)) return failure(409, 'already exists');
      this.objects.set(target, this.stored(body));
      return { status: 201, body: this.get(target) };
    }
    if (method === 'PUT' && path.endsWith('/scale')) {
      const scaled = this.objects.get(path.replace(/\/scale$/, ''));
      if (!scaled) return failure(404, `${path} not found`);
      return this.handle('PUT', path.replace(/\/scale$/, ''), { ...clone(scaled), spec: { ...scaled.spec, replicas: body.spec.replicas } });
    }
    if (method === 'PUT') {
      if (!current) return failure(404, `${path} not found`);
      const { resourceVersion } = body.metadata;
      if (resourceVersion && resourceVersion !== current.metadata.resourceVersion) {
        return failure(409, 'the object has been modified');
      }
      const saved = this.stored(body);
      const { generation } = current.metadata;
      if (generation) {
        const isSame = JSON.stringify(saved.spec) === JSON.stringify(current.spec);
        saved.metadata.generation = isSame ? generation : generation + 1;
        saved.status = clone(current.status);
      }
      this.objects.set(path, saved);
      return { status: 200, body: this.get(path) };
    }
    if (method === 'DELETE') {
      if (!this.objects.delete(path)) return failure(404, `${path} not found`);
      return { status: 200, body: { kind: 'Status', status: 'Success' } };
    }
    return failure(405, 'not supported');
  }

  fetch = async (url: string, init: RequestInit = {}) => {
    const { status, body } = await this.handle(init.method ?? 'GET', url, init.body && JSON.parse(init.body as string));
    init.signal?.throwIfAborted?.();
    return {
      ok: status < 400,
      status,
      statusText: '',
      headers: { get: () => 'application/json' },
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  };
}

export const paths = (ns: string) => ({
  deployment: `/apis/apps/v1/namespaces/${ns}/deployments/brewet-storage-backend`,
  secret: `/api/v1/namespaces/${ns}/secrets/brewet-storage-backend-settings`,
  secrets: `/api/v1/namespaces/${ns}/secrets`,
  service: `/api/v1/namespaces/${ns}/services/brewet-storage-backend`,
  networkPolicy: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/brewet-storage-backend-ingress`,
  pvcs: `/api/v1/namespaces/${ns}/persistentvolumeclaims`,
});

/** A project whose Deployment and Secret were also edited by hand */
export function addProject(cluster: FakeCluster, ns: string) {
  const path = paths(ns);
  const metadata = (name: string) => ({ name, namespace: ns });
  cluster.add(`/apis/project.openshift.io/v1/projects/${ns}`, { metadata: { name: ns }, status: { phase: 'Active' } });
  for (const name of ['models', 'datasets', 'certs']) {
    cluster.add(`${path.pvcs}/${name}`, { metadata: metadata(name), status: { phase: 'Bound' } });
  }
  for (const name of ['s3-one', 's3-two']) {
    cluster.add(`${path.secrets}/${name}`, {
      metadata: {
        ...metadata(name),
        labels: { 'opendatahub.io/dashboard': 'true' },
        annotations: { 'opendatahub.io/connection-type': 's3' },
      },
      stringData: { AWS_S3_ENDPOINT: 'https://s3.example.com' },
    });
  }
  cluster.add(`${path.secrets}/by-hand`, { metadata: metadata('by-hand'), stringData: { EXTRA: 'yes' } });
  cluster.add(path.secret, {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { ...metadata('brewet-storage-backend-settings'), labels: { app: 'x', team: 'ml' }, annotations: { note: 'keep' } },
    type: 'Opaque',
    stringData: {
      HF_TOKEN: `hf_${ns}`,
      HTTP_PROXY: 'http://us\u00e9r:p@proxy:8080',
      HTTPS_PROXY: '',
      MAX_CONCURRENT_TRANSFERS: '7',
      MAX_FILES_PER_PAGE: '250',
      ALLOWED_FILE_EXTENSIONS: '.bin',
      BLOCKED_FILE_EXTENSIONS: '',
      MAX_FILE_SIZE_GB: '50',
    },
  });
  cluster.add(path.deployment, {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      ...metadata('brewet-storage-backend'),
      labels: { app: 'brewet-storage-backend', team: 'ml' },
      annotations: { 'deployment.kubernetes.io/revision': '3', note: 'keep' },
      managedFields: [{ manager: 'kubectl' }],
      generation: 4,
    },
    spec: {
      replicas: 1,
      revisionHistoryLimit: 2,
      strategy: { type: 'Recreate' },
      selector: { matchLabels: { app: 'brewet-storage-backend' } },
      template: {
        metadata: { labels: { app: 'brewet-storage-backend' }, annotations: { 'sidecar.istio.io/inject': 'false' } },
        spec: {
          nodeSelector: { disk: 'ssd' },
          tolerations: [{ key: 'gpu', operator: 'Exists' }],
          imagePullSecrets: [{ name: 'pull' }],
          serviceAccountName: 'brewet',
          initContainers: [{ name: 'init', image: 'init:1', volumeMounts: [{ name: 'scratch', mountPath: '/s' }] }],
          containers: [
            { name: 'sidecar', image: 'sidecar:1', volumeMounts: [{ name: 'scratch', mountPath: '/s' }] },
            {
              name: 'storage-backend',
              image: 'quay.io/old:0.0.1',
              ports: [{ containerPort: 8888 }],
              resources: { limits: { memory: '4Gi' } },
              livenessProbe: { httpGet: { path: '/healthz', port: 8888 } },
              env: [
                { name: 'MAX_FILE_SIZE_GB', value: '80' },
                { name: 'LOCAL_STORAGE_PATHS', value: '/mnt/models,/scratch' },
                { name: 'FROM_FIELD', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
              ],
              envFrom: [
                { configMapRef: { name: 'ca' } },
                { secretRef: { name: 's3-one' } },
                { secretRef: { name: 'by-hand' } },
                { secretRef: { name: 'brewet-storage-backend-settings' } },
              ],
              volumeMounts: [
                { name: 'scratch', mountPath: '/scratch' },
                { name: 'pvc-models', mountPath: '/mnt/models', subPath: 'sub' },
                { name: 'certs', mountPath: '/etc/certs', readOnly: true },
              ],
            },
          ],
          volumes: [
            { name: 'scratch', emptyDir: {} },
            { name: 'pvc-models', persistentVolumeClaim: { claimName: 'models' } },
            { name: 'certs', persistentVolumeClaim: { claimName: 'certs' } },
          ],
        },
      },
    },
    status: { replicas: 1, updatedReplicas: 1, readyReplicas: 1, observedGeneration: 4 },
  });
}
