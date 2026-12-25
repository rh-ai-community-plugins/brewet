import type {
  Container,
  ContainerUpdate,
  Deployment,
  DeploymentStrategy,
  EnvFromSource,
  PodSpec,
  VolumeMount,
} from '~/app/types/k8s';
import {
  CONTAINER_IMAGE_DEFAULT,
  CONTAINER_NAME,
  PVC_STRATEGY,
  SETTINGS_SECRET_NAME,
  volumeName,
} from '~/app/utils/k8sResources';

const PATHS_VARIABLE = 'LOCAL_STORAGE_PATHS';

export function findStorageContainer(containers: Container[]): Container | undefined {
  return containers.find(({ name }) => name === CONTAINER_NAME) ?? (containers.length === 1 ? containers[0] : undefined);
}

const localPaths = ({ env }: Pick<Container, 'env'>): string[] =>
  (env?.find(({ name }) => name === PATHS_VARIABLE)?.value ?? '')
    .split(',').map((path) => path.trim()).filter(Boolean);

/** The PVCs that Brewet shows. Others may be mounted too, by hand, and are not in LOCAL_STORAGE_PATHS. */
export function managedMounts(
  container: Pick<Container, 'env' | 'volumeMounts'>,
  volumes: PodSpec['volumes'] = [],
): Array<{ claimName: string; mount: VolumeMount }> {
  const paths = localPaths(container);
  return (container.volumeMounts ?? []).flatMap((mount) => {
    const claimName = volumes.find(({ name }) => name === mount.name)?.persistentVolumeClaim?.claimName;
    return claimName && paths.includes(mount.mountPath) ? [{ claimName, mount }] : [];
  });
}

/** The Data Connection in use: the last one, because its values win over those before it */
export function findDataConnection(envFrom: EnvFromSource[] = [], names: string[]): string | undefined {
  return envFrom.flatMap(({ secretRef }) => (secretRef && names.includes(secretRef.name) ? [secretRef.name] : [])).pop();
}

/** Secrets that the container reads, but that are neither Data Connections nor Brewet's own */
export function findOtherSecrets(envFrom: EnvFromSource[] = [], names: string[]): string[] {
  return envFrom.flatMap(({ secretRef }) =>
    (secretRef && secretRef.name !== SETTINGS_SECRET_NAME && !names.includes(secretRef.name) ? [secretRef.name] : []));
}

function updateEnvFrom(container: Container, update: ContainerUpdate, missingSecrets: string[]) {
  const envFrom = (container.envFrom ?? []).filter(
    ({ secretRef }) => !secretRef || secretRef.optional || !missingSecrets.includes(secretRef.name),
  );
  const isSettings = ({ secretRef }: EnvFromSource) => secretRef?.name === SETTINGS_SECRET_NAME;
  if (!envFrom.some(isSettings)) envFrom.push({ secretRef: { name: SETTINGS_SECRET_NAME } });

  if (update.edited.dataConnection) {
    const chosen = update.dataConnection?.metadata.name;
    const current = findDataConnection(envFrom, update.dataConnectionNames);
    const index = envFrom.map(({ secretRef }) => secretRef?.name).lastIndexOf(current ?? '');
    if (current === undefined) {
      if (chosen) envFrom.splice(envFrom.findIndex(isSettings), 0, { secretRef: { name: chosen } });
    } else if (chosen !== current) {
      envFrom.splice(index, 1, ...(chosen ? [{ secretRef: { name: chosen } }] : []));
    }
  }
  container.envFrom = envFrom;
}

function addVolume(pod: PodSpec, claimName: string): string {
  pod.volumes ??= [];
  const existing = pod.volumes.find(
    ({ persistentVolumeClaim: claim }) => claim?.claimName === claimName && !claim.readOnly,
  );
  if (existing) return existing.name;
  const name = volumeName(claimName, pod.volumes.map((volume) => volume.name));
  pod.volumes.push({ name, persistentVolumeClaim: { claimName } });
  return name;
}

function updateMounts(pod: PodSpec, container: Container, update: ContainerUpdate) {
  let paths = localPaths(container);
  const before = paths.join();
  const chosen = (update.edited.pvcs ?? []).map((claimName) => ({
    claimName,
    mountPath: update.pvcMounts.find(({ pvc }) => pvc.metadata.name === claimName)?.mountPath,
  }));
  const current = managedMounts(container, pod.volumes);
  const mountsOf = (claim: string) => current.flatMap(({ claimName, mount }) => (claimName === claim ? [mount] : []));

  // First, because their paths can be given to others
  for (const { claimName } of chosen.filter(({ mountPath }) => mountPath === undefined)) {
    const removed = mountsOf(claimName);
    container.volumeMounts = container.volumeMounts?.filter((mount) => !removed.includes(mount));
    paths = paths.filter((path) => !removed.some(({ mountPath }) => mountPath === path));
    const isUsed = (name: string) => [...pod.containers, ...(pod.initContainers ?? [])]
      .some(({ volumeMounts }) => volumeMounts?.some((mount) => mount.name === name));
    pod.volumes = pod.volumes?.filter(
      ({ name }) => !removed.some((mount) => mount.name === name) || isUsed(name),
    );
  }

  const changed = chosen.flatMap(({ claimName, mountPath }) =>
    (mountPath === undefined ? [] : [{ claimName, mountPath, mount: mountsOf(claimName)[0] }]));
  // Further paths of the same PVC are kept, unless it was deselected in the meantime
  const extra = changed.flatMap(({ claimName }) => mountsOf(claimName).slice(1).filter(({ mountPath }) =>
    !update.pvcMounts.some((chosenMount) => chosenMount.pvc.metadata.name === claimName && chosenMount.mountPath === mountPath)));
  container.volumeMounts = container.volumeMounts?.filter((mount) => !extra.includes(mount));
  paths = paths.filter((path) => !extra.some(({ mountPath }) => mountPath === path));
  // All paths are taken out before the new ones are added: two PVCs can swap theirs
  const left = changed.flatMap(({ mount }) => (mount ? [mount.mountPath] : []));
  const added = changed.map(({ mountPath }) => mountPath);
  if (left.join() !== added.join()) {
    paths = [...paths.filter((path) => !left.includes(path) && !added.includes(path)), ...added];
  }
  for (const { claimName, mountPath, mount } of changed) {
    if (mount) {
      mount.mountPath = mountPath;
      continue;
    }
    container.volumeMounts ??= [];
    const isMounted = container.volumeMounts.some((other) => other.mountPath === mountPath
      && pod.volumes?.find(({ name }) => name === other.name)?.persistentVolumeClaim?.claimName === claimName);
    if (!isMounted) container.volumeMounts.push({ name: addVolume(pod, claimName), mountPath });
  }

  if (paths.join() === before) return;
  const env = container.env ?? [];
  const variable = env.find(({ name }) => name === PATHS_VARIABLE);
  if (variable?.valueFrom) {
    throw new Error(`${PATHS_VARIABLE} is read from elsewhere, so the PVCs must be changed in the Deployment itself`);
  }
  if (paths.length === 0) container.env = env.filter((entry) => entry !== variable);
  else if (variable) variable.value = paths.join(',');
  else container.env = [...env, { name: PATHS_VARIABLE, value: paths.join(',') }];
}

export const usesPvcs = ({ spec }: Deployment): boolean =>
  (spec.template.spec.volumes ?? []).some(({ persistentVolumeClaim }) => persistentVolumeClaim);

/** Whether nobody chose the strategy: the cluster fills in these values */
function isDefaultStrategy({ type = 'RollingUpdate', rollingUpdate }: DeploymentStrategy = {}): boolean {
  const { maxSurge = '25%', maxUnavailable = '25%' } = rollingUpdate ?? {};
  return type === 'RollingUpdate' && maxSurge === '25%' && maxUnavailable === '25%';
}

/** Whether a new pod may wait for a PVC that the old one still holds, by a strategy that somebody chose */
export function mayWaitForPvc(deployment: Deployment): boolean {
  const { type = 'RollingUpdate', rollingUpdate } = deployment.spec.strategy ?? {};
  return usesPvcs(deployment) && type === 'RollingUpdate' && parseInt(String(rollingUpdate?.maxSurge ?? '25%'), 10) !== 0;
}

/**
 * The Deployment with the image of this plugin version and the edited values. Everything else is
 * returned as it is, also what Brewet does not know.
 */
export function updateDeployment(
  current: Deployment,
  update: ContainerUpdate,
  missingSecrets: string[] = [],
  image = CONTAINER_IMAGE_DEFAULT,
): Deployment {
  const next: Deployment = JSON.parse(JSON.stringify(current));
  const pod = next.spec.template.spec;
  const container = findStorageContainer(pod.containers);
  if (!container) throw new Error(`The Deployment has no container named "${CONTAINER_NAME}"`);
  container.image = image;
  updateEnvFrom(container, update, missingSecrets);
  updateMounts(pod, container, update);
  if (usesPvcs(next) && isDefaultStrategy(next.spec.strategy)) next.spec.strategy = PVC_STRATEGY;
  return next;
}

/** Whether all pods are of the current version. It does not tell whether they are ready. */
export function isRolledOut({ metadata, spec, status = {} }: Deployment): boolean {
  if ((status.observedGeneration ?? 0) < (metadata.generation ?? 0)) return false;
  return Boolean(spec.paused) || (status.replicas ?? 0) <= (status.updatedReplicas ?? 0);
}

/** Whether the saved Deployment starts a pod now, or has none until it is started */
export function startsNewPod(before: Deployment, after: Deployment): boolean {
  if (after.spec.replicas === 0) return true;
  if (after.spec.paused) return false;
  return !isRolledOut(before) || JSON.stringify(before.spec.template) !== JSON.stringify(after.spec.template);
}
