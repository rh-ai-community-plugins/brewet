import { useCallback, useRef, useEffect } from 'react';
import { useBrewetContext } from '~/app/context/BrewetContext';
import { ContainerConfig, ContainerUpdate, CreateResourceResult, Deployment } from '~/app/types/k8s';
import { findStorageContainer, startsNewPod, updateDeployment } from '~/app/utils/deploymentUpdate';
import {
  deleteResource,
  findMissingSecrets,
  K8sError,
  readResource,
  replaceResource,
  UnclearWriteError,
  updateSettingsSecret,
  writeResource,
} from '~/app/utils/k8sApi';
import { DEPLOYMENT_NAME, SETTINGS_SECRET_NAME, settingsToStringData } from '~/app/utils/k8sResources';
import { setUpContainer } from '~/app/utils/setupContainer';

const BFF_BASE = process.env.BFF_BASE_URL || '/brewet/api';
let bffNamespaceCache: string | null = null;

async function fetchBffNamespace(): Promise<string> {
  if (bffNamespaceCache) return bffNamespaceCache;
  // Not JSON if the dashboard does not know the BFF: it then answers with its own page
  const data = await fetch(`${BFF_BASE}/config`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  if (typeof data?.bffNamespace !== 'string' || !data.bffNamespace) {
    throw new Error('does not answer, and without it the storage backend could not be reached. Nothing was created. Try again later, or ask your administrator');
  }
  bffNamespaceCache = data.bffNamespace;
  return data.bffNamespace;
}

/** How many pods to start again, if there was more than one */
const REPLICAS_ANNOTATION = 'brewet/replicas-before-stop';
const MAX_NOTED_REPLICAS = 99;

/** One, unless the note is a sensible number: it can be edited by hand */
const replicasFromNote = (note = ''): number => {
  const replicas = /^\d+$/.test(note) ? Number(note) : 1;
  return replicas >= 1 && replicas <= MAX_NOTED_REPLICAS ? replicas : 1;
};

/** Writes the edited values into the objects of the cluster, and leaves all others in them alone */
async function saveContainer(project: string, update: ContainerUpdate): Promise<CreateResourceResult[]> {
  const ns = encodeURIComponent(project);
  const deployUrl = `/api/k8s/apis/apps/v1/namespaces/${ns}/deployments/${DEPLOYMENT_NAME}`;
  const results: CreateResourceResult[] = [];
  let resource = 'Deployment';
  try {
    // Tried before the first write, so that a Deployment that cannot be updated leaves nothing half done
    const deployment = await readResource<Deployment>(deployUrl);
    const envFrom = findStorageContainer(deployment.spec.template.spec.containers)?.envFrom ?? [];
    const dataConnection = update.dataConnection?.metadata.name;
    const missing = await findMissingSecrets(
      project, [...envFrom, ...(dataConnection ? [{ secretRef: { name: dataConnection } }] : [])],
    );
    if (dataConnection && missing.includes(dataConnection)) {
      throw new Error(`the Data Connection "${dataConnection}" no longer exists. Close this window, open it again and choose another one`);
    }
    const change = (current: Deployment) => updateDeployment(current, update, missing);
    change(deployment);

    // First, because the pod started by the new Deployment reads it
    resource = 'Secret';
    await updateSettingsSecret(project, settingsToStringData(update.settings, update.edited.settings));
    results.push({ resource, success: true });

    resource = 'Deployment';
    const { before, after, saved } = await replaceResource<Deployment>(deployUrl, change);
    results.push({
      resource,
      success: true,
      newPod: startsNewPod(before, after),
      isStopped: after.spec.replicas === 0,
      generation: saved.metadata.generation,
    });
  } catch (err: unknown) {
    console.error('Update operation failed:', err);
    results.push({
      resource,
      success: false,
      error: err instanceof Error ? err.message : String(err),
      unclear: err instanceof UnclearWriteError,
    });
  }
  return results;
}

export function useBrewetContainer() {
  const {
    selectedProject,
    containerStatus,
    containerInfo,
    refreshContainerStatus,
    isActioning,
    setIsActioning,
  } = useBrewetContext();

  const controllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(refreshContainerStatus, 1000);
  }, [refreshContainerStatus]);

  const scaleReplicas = useCallback(
    async (replicas: number, isNoted = false) => {
      if (!selectedProject) return;

      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setIsActioning(true);

      try {
        const url = `/api/k8s/apis/apps/v1/namespaces/${encodeURIComponent(selectedProject)}/deployments/${DEPLOYMENT_NAME}`;
        const scale = () => writeResource(
          'PUT',
          `${url}/scale`,
          {
            apiVersion: 'autoscaling/v1',
            kind: 'Scale',
            metadata: { name: DEPLOYMENT_NAME, namespace: selectedProject },
            spec: { replicas },
          },
          controller.signal,
        );
        const scaleWithNote = () => replaceResource<Deployment>(url, (current) => ({
          ...current,
          metadata: {
            ...current.metadata,
            annotations: {
              ...current.metadata.annotations,
              // Not if someone else has stopped it already
              ...(current.spec.replicas && { [REPLICAS_ANNOTATION]: String(current.spec.replicas) }),
            },
          },
          spec: { ...current.spec, replicas },
        }), controller.signal).catch((err: unknown) => {
          // The user may be allowed to scale the Deployment, but not to change it
          if (err instanceof K8sError && err.status === 403) return scale();
          throw err;
        });
        await (isNoted ? scaleWithNote() : scale());
        scheduleRefresh();
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        console.error('Scale operation failed:', err);
        refreshContainerStatus();
      } finally {
        setIsActioning(false);
      }
    },
    [selectedProject, refreshContainerStatus, scheduleRefresh, setIsActioning],
  );

  const notedReplicas = containerInfo?.deployment?.metadata.annotations?.[REPLICAS_ANNOTATION];
  const startContainer = useCallback(
    () => scaleReplicas(replicasFromNote(notedReplicas)),
    [scaleReplicas, notedReplicas],
  );
  // Also if a number was noted before, which may no longer be right
  const isNoteNeeded = (containerInfo?.replicas ?? 0) > 1 || notedReplicas !== undefined;
  const stopContainer = useCallback(() => scaleReplicas(0, isNoteNeeded), [scaleReplicas, isNoteNeeded]);

  const deleteContainer = useCallback(async (): Promise<boolean> => {
    if (!selectedProject) return false;

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setIsActioning(true);

    const ns = encodeURIComponent(selectedProject);
    const resources = [
      { name: 'NetworkPolicy', url: `/api/k8s/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${DEPLOYMENT_NAME}-ingress` },
      { name: 'Service', url: `/api/k8s/api/v1/namespaces/${ns}/services/${DEPLOYMENT_NAME}` },
      { name: 'Deployment', url: `/api/k8s/apis/apps/v1/namespaces/${ns}/deployments/${DEPLOYMENT_NAME}` },
      { name: 'Secret', url: `/api/k8s/api/v1/namespaces/${ns}/secrets/${SETTINGS_SECRET_NAME}` },
    ];

    try {
      for (const { url } of resources) {
        await deleteResource(url, controller.signal);
      }
      scheduleRefresh();
      return true;
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return false;
      console.error('Delete operation failed:', err);
      refreshContainerStatus();
      return false;
    } finally {
      setIsActioning(false);
    }
  }, [selectedProject, refreshContainerStatus, scheduleRefresh, setIsActioning]);

  // Neither is cancelled when the form is closed, because that could leave them half done
  const createContainer = useCallback(
    async (config: ContainerConfig): Promise<CreateResourceResult[]> => {
      if (!selectedProject) return [];
      setIsActioning(true);
      try {
        let bffNamespace: string;
        try {
          bffNamespace = await fetchBffNamespace();
        } catch (err: unknown) {
          return [{ resource: 'The Brewet service of the dashboard (BFF)', success: false, error: (err as Error).message }];
        }
        return await setUpContainer(selectedProject, config, bffNamespace);
      } finally {
        refreshContainerStatus();
        setIsActioning(false);
      }
    },
    [selectedProject, refreshContainerStatus, setIsActioning],
  );

  const updateContainer = useCallback(
    async (update: ContainerUpdate): Promise<CreateResourceResult[]> => {
      if (!selectedProject) return [];
      setIsActioning(true);
      try {
        return await saveContainer(selectedProject, update);
      } finally {
        // At once, because the form is closed after saving, and a timer would end with it
        refreshContainerStatus();
        setIsActioning(false);
      }
    },
    [selectedProject, refreshContainerStatus, setIsActioning],
  );

  return {
    selectedProject,
    containerStatus,
    containerInfo,
    isActioning,
    startContainer,
    stopContainer,
    deleteContainer,
    createContainer,
    updateContainer,
    refreshContainerStatus,
  };
}
