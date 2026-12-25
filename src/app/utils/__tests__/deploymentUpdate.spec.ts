import type { ContainerUpdate, Deployment, PvcMount } from '~/app/types/k8s';
import { buildDeployment } from '../k8sResources';
import { startsNewPod, updateDeployment } from '../deploymentUpdate';

const mount = (name: string, mountPath: string): PvcMount => ({ pvc: { metadata: { name, namespace: 'ns' } }, mountPath });
const dc = (name: string) => ({ metadata: { name, namespace: 'ns' } });
const built = (pvcMounts: PvcMount[], dataConnection: string | null = null) =>
  buildDeployment('ns', { pvcMounts, dataConnection: dataConnection ? dc(dataConnection) : null }) as unknown as Deployment;
const update = (deployment: Deployment, change: Partial<ContainerUpdate>, missing: string[] = []) =>
  updateDeployment(deployment, {
    dataConnection: null, pvcMounts: [], edited: {}, dataConnectionNames: ['s3-one', 's3-two'], ...change,
  }, missing);
const container = (deployment: Deployment) => deployment.spec.template.spec.containers[0];

describe('updateDeployment', () => {
  it('should give the same result as a new Deployment for any choice of PVCs', () => {
    const choices = [
      [],
      [mount('a', '/a')],
      [mount('a', '/b')],
      [mount('a', '/a'), mount('b', '/b')],
      [mount('a', '/b'), mount('b', '/a')],
      [mount('b', '/a')],
    ];
    for (const from of choices) {
      for (const to of choices) {
        const result = update(built(from), { pvcMounts: to, edited: { pvcs: ['b', 'a'] } });
        const sorted = (deployment: Deployment) => {
          const { env = [], volumeMounts = [] } = container(deployment);
          return {
            paths: env.map(({ name, value }) => [name, value?.split(',').sort()]),
            mounts: volumeMounts.map(({ name, mountPath }) => `${name} ${mountPath}`).sort(),
            volumes: deployment.spec.template.spec.volumes?.map((volume) => JSON.stringify(volume)).sort(),
          };
        };
        expect(sorted(result)).toEqual(sorted(built(to)));
      }
    }
  });

  it('should not change the Deployment it is given', () => {
    const deployment = built([mount('a', '/a')], 's3-one');
    const before = JSON.stringify(deployment);
    update(deployment, { edited: { pvcs: ['a'], dataConnection: true } });
    expect(JSON.stringify(deployment)).toBe(before);
  });

  it('should add, replace and remove the Data Connection', () => {
    const names = (deployment: Deployment) => container(deployment).envFrom?.map(({ secretRef }) => secretRef?.name);
    const choose = (from: string | null, to: string | null) =>
      names(update(built([], from), { dataConnection: to ? dc(to) : null, edited: { dataConnection: true } }));
    const settings = 'brewet-storage-backend-settings';
    expect(choose(null, 's3-one')).toEqual(['s3-one', settings]);
    expect(choose('s3-one', 's3-two')).toEqual(['s3-two', settings]);
    expect(choose('s3-one', 's3-one')).toEqual(['s3-one', settings]);
    expect(choose('s3-one', null)).toEqual([settings]);
    // Not a listed Data Connection: kept, and the chosen one wins over it
    expect(choose('unknown', 's3-one')).toEqual(['unknown', 's3-one', settings]);
  });

  it('should refer to the settings Secret again if that was removed', () => {
    const deployment = built([]);
    container(deployment).envFrom = undefined;
    expect(container(update(deployment, {})).envFrom).toEqual([{ secretRef: { name: 'brewet-storage-backend-settings' } }]);
  });

  it('should keep a volume that another container uses, and use it again', () => {
    const deployment = built([mount('a', '/a')]);
    const { containers, volumes } = deployment.spec.template.spec;
    containers.push({ name: 'sidecar', volumeMounts: [{ name: 'pvc-a', mountPath: '/x' }] });
    const removed = update(deployment, { edited: { pvcs: ['a'] } });
    expect(removed.spec.template.spec.volumes).toEqual(volumes);
    expect(container(removed).volumeMounts).toEqual([]);
    const added = update(removed, { pvcMounts: [mount('a', '/b')], edited: { pvcs: ['a'] } });
    expect(added.spec.template.spec.volumes).toEqual(volumes);
    expect(container(added).volumeMounts).toEqual([{ name: 'pvc-a', mountPath: '/b' }]);
  });

  it('should not mount a PVC twice at the same path', () => {
    const deployment = built([mount('a', '/a')]);
    container(deployment).env = [];
    const result = container(update(deployment, { pvcMounts: [mount('a', '/a')], edited: { pvcs: ['a'] } }));
    expect(result.volumeMounts).toHaveLength(1);
    expect(result.env).toEqual([{ name: 'LOCAL_STORAGE_PATHS', value: '/a' }]);
  });

  it('should give each volume its own name', () => {
    const [first, second] = ['1', '2'].map((end) => 'x'.repeat(70) + end);
    const result = update(built([mount(first, '/a')]), {
      pvcMounts: [mount(first, '/a'), mount(second, '/b')], edited: { pvcs: [second] },
    });
    const names = result.spec.template.spec.volumes!.map(({ name }) => name);
    expect(new Set(names).size).toBe(2);
    expect(names.every((name) => name.length <= 63)).toBe(true);
  });

  it('should refuse what it cannot change without a loss', () => {
    const deployment = built([]);
    container(deployment).env = [{ name: 'LOCAL_STORAGE_PATHS', valueFrom: { configMapKeyRef: {} } }];
    expect(update(deployment, {})).toBeDefined();
    expect(() => update(deployment, { pvcMounts: [mount('a', '/a')], edited: { pvcs: ['a'] } })).toThrow(/LOCAL_STORAGE_PATHS/);

    deployment.spec.template.spec.containers = [{ name: 'x' }, { name: 'y' }];
    expect(() => update(deployment, {})).toThrow(/no container named "storage-backend"/);
  });
});

describe('startsNewPod', () => {
  it('should tell whether the running pod is replaced', () => {
    const before = built([]);
    const after = update(before, { pvcMounts: [mount('a', '/a')], edited: { pvcs: ['a'] } });
    expect(startsNewPod(before, before)).toBe(false);
    expect(startsNewPod(before, after)).toBe(true);
    expect(startsNewPod(before, { ...after, spec: { ...after.spec, paused: true } })).toBe(false);
    expect(startsNewPod(before, { ...before, spec: { ...before.spec, replicas: 0 } })).toBe(true);
  });
});
