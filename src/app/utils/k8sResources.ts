import { ContainerConfig, ContainerSettings, PvcMount } from '~/app/types/k8s';

export const DEPLOYMENT_NAME = 'brewet-storage-backend';
export const SETTINGS_SECRET_NAME = 'brewet-storage-backend-settings';
const SERVICE_PORT = 8888;
export const CONTAINER_NAME = 'storage-backend';
export const CONTAINER_IMAGE_DEFAULT =
  process.env.STORAGE_BACKEND_IMAGE ||
  'quay.io/rh-ai-community-plugins/brewet-storage-backend:0.1.2';
const DEFAULT_MOUNT_PREFIX = '/opt/app-root/src';

const DANGEROUS_PATHS = ['/', '/etc', '/proc', '/sys', '/dev', '/var', '/tmp', '/root', '/home'];

export function validateMountPath(path: string, existingPaths: string[]): string | null {
  if (!path) return 'Mount path is required';
  if (!path.startsWith('/')) return 'Must be an absolute path starting with /';
  if (/\.\./.test(path)) return 'Path traversal (..) is not allowed';
  if (DANGEROUS_PATHS.includes(path)) return 'Cannot mount to a system directory';
  if (!/^\/[a-zA-Z0-9._\-/]+$/.test(path)) return 'Path contains invalid characters';
  if (existingPaths.includes(path)) return 'Duplicate mount path';
  return null;
}

/** What is wrong with the mount paths, by PVC. Those in `kept` are in use, so they may be unusual. */
export function findMountPathErrors(mounts: PvcMount[], kept: PvcMount[] = []): Record<string, string> {
  const isSame = (a: PvcMount, b: PvcMount) => a.pvc.metadata.name === b.pvc.metadata.name && a.mountPath === b.mountPath;
  return Object.fromEntries(mounts.flatMap((mount, i): Array<[string, string]> => {
    const others = mounts.filter((_, j) => j !== i).map(({ mountPath }) => mountPath);
    if (kept.some((other) => isSame(other, mount)) && !others.includes(mount.mountPath)) return [];
    const error = validateMountPath(mount.mountPath, others);
    return error === null ? [] : [[mount.pvc.metadata.name, error]];
  }));
}

/**
 * For Deployments with PVCs: the old pod ends before the new one starts. The default strategy keeps
 * the old pod until the new one is ready, which never happens if that is on another node and the
 * PVC can only be used by one (ReadWriteOnce): the old version would then go on running.
 */
export const PVC_STRATEGY = { type: 'Recreate' };

/** A name for the volume of a PVC. PVC names can be longer than those of volumes, and have dots. */
export function volumeName(pvcName: string, taken: string[]): string {
  const base = `pvc-${pvcName.replace(/\./g, '-')}`;
  const cut = (suffix: string) => base.slice(0, 63 - suffix.length).replace(/-+$/, '') + suffix;
  let name = cut('');
  for (let i = 2; taken.includes(name); i++) name = cut(`-${i}`);
  return name;
}

export function buildDeployment(
  namespace: string,
  config: ContainerConfig,
  image = CONTAINER_IMAGE_DEFAULT,
) {
  const volumes: Array<{ name: string; persistentVolumeClaim: { claimName: string } }> = [];
  const volumeMounts: Array<{ name: string; mountPath: string }> = [];
  const localStoragePaths: string[] = [];

  config.pvcMounts.forEach(({ pvc, mountPath }) => {
    const pvcName = pvc.metadata.name;
    const volName = volumeName(pvcName, volumes.map(({ name }) => name));
    volumes.push({ name: volName, persistentVolumeClaim: { claimName: pvcName } });
    volumeMounts.push({ name: volName, mountPath });
    localStoragePaths.push(mountPath);
  });

  const env: Array<{ name: string; value: string }> = [];
  if (localStoragePaths.length > 0) {
    env.push({ name: 'LOCAL_STORAGE_PATHS', value: localStoragePaths.join(',') });
  }

  const envFrom: Array<{ secretRef: { name: string } }> = [];
  if (config.dataConnection) {
    envFrom.push({ secretRef: { name: config.dataConnection.metadata.name } });
  }
  envFrom.push({ secretRef: { name: SETTINGS_SECRET_NAME } });

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: DEPLOYMENT_NAME,
      namespace,
      labels: {
        app: DEPLOYMENT_NAME,
        'app.kubernetes.io/part-of': 'brewet',
        'app.kubernetes.io/component': 'storage-backend',
      },
    },
    spec: {
      replicas: 1,
      ...(volumes.length > 0 && { strategy: PVC_STRATEGY }),
      selector: {
        matchLabels: {
          app: DEPLOYMENT_NAME,
          'app.kubernetes.io/component': 'storage-backend',
        },
      },
      template: {
        metadata: {
          labels: {
            app: DEPLOYMENT_NAME,
            'app.kubernetes.io/component': 'storage-backend',
          },
        },
        spec: {
          securityContext: {
            runAsNonRoot: true,
          },
          containers: [
            {
              name: CONTAINER_NAME,
              image,
              ports: [{ containerPort: SERVICE_PORT, protocol: 'TCP' }],
              env,
              envFrom,
              volumeMounts,
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] },
                seccompProfile: { type: 'RuntimeDefault' },
              },
            },
          ],
          volumes,
        },
      },
    },
  };
}

export function buildService(namespace: string) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: DEPLOYMENT_NAME,
      namespace,
      labels: {
        app: DEPLOYMENT_NAME,
        'app.kubernetes.io/part-of': 'brewet',
        'app.kubernetes.io/component': 'storage-backend',
      },
    },
    spec: {
      selector: {
        app: DEPLOYMENT_NAME,
        'app.kubernetes.io/component': 'storage-backend',
      },
      ports: [
        {
          port: SERVICE_PORT,
          targetPort: SERVICE_PORT,
          protocol: 'TCP',
        },
      ],
      type: 'ClusterIP',
    },
  };
}

export function buildNetworkPolicy(namespace: string, bffNamespace: string) {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: `${DEPLOYMENT_NAME}-ingress`,
      namespace,
      labels: {
        app: DEPLOYMENT_NAME,
        'app.kubernetes.io/part-of': 'brewet',
        'app.kubernetes.io/component': 'storage-backend',
      },
    },
    spec: {
      podSelector: {
        matchLabels: { app: DEPLOYMENT_NAME },
      },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': bffNamespace,
                },
              },
            },
          ],
          ports: [{ port: SERVICE_PORT, protocol: 'TCP' }],
        },
      ],
    },
  };
}

export function defaultMountPath(pvcName: string): string {
  return `${DEFAULT_MOUNT_PREFIX}/${pvcName}`;
}

const SETTINGS_KEYS: Record<keyof ContainerSettings, string> = {
  hfToken: 'HF_TOKEN',
  httpProxy: 'HTTP_PROXY',
  httpsProxy: 'HTTPS_PROXY',
  noProxy: 'NO_PROXY',
  maxConcurrentTransfers: 'MAX_CONCURRENT_TRANSFERS',
  maxFilesPerPage: 'MAX_FILES_PER_PAGE',
  allowedFileExtensions: 'ALLOWED_FILE_EXTENSIONS',
  blockedFileExtensions: 'BLOCKED_FILE_EXTENSIONS',
};

/** The given settings only, as they are named in the Secret */
export function settingsToStringData(
  settings: ContainerSettings = {},
  fields: (keyof ContainerSettings)[] = [],
): Record<string, string> {
  return Object.fromEntries(fields.map((field) => [SETTINGS_KEYS[field], String(settings[field] ?? '')]));
}

export function buildSettingsSecret(namespace: string, settings: ContainerSettings = {}) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: SETTINGS_SECRET_NAME,
      namespace,
      labels: {
        app: DEPLOYMENT_NAME,
        'app.kubernetes.io/part-of': 'brewet',
        'app.kubernetes.io/component': 'storage-backend',
      },
    },
    stringData: {
      HF_TOKEN: settings.hfToken ?? '',
      HTTP_PROXY: settings.httpProxy ?? '',
      HTTPS_PROXY: settings.httpsProxy ?? '',
      ...(settings.noProxy !== undefined && { NO_PROXY: settings.noProxy }),
      MAX_CONCURRENT_TRANSFERS: String(settings.maxConcurrentTransfers ?? 2),
      MAX_FILES_PER_PAGE: String(settings.maxFilesPerPage ?? 100),
      ALLOWED_FILE_EXTENSIONS: settings.allowedFileExtensions ?? '',
      BLOCKED_FILE_EXTENSIONS: settings.blockedFileExtensions ?? '',
    },
  };
}
