import { useCallback, useRef, useEffect } from 'react';
import { useBrewetContext } from '~/app/context/BrewetContext';
import { ContainerConfig, ContainerUpdate, CreateResourceResult, Deployment } from '~/app/types/k8s';
import { startsNewPod, updateDeployment } from '~/app/utils/deploymentUpdate';
import { findMissingSecrets, readResource, replaceResource, updateSettingsSecret } from '~/app/utils/k8sApi';
import { DEPLOYMENT_NAME, SETTINGS_SECRET_NAME, settingsToStringData } from '~/app/utils/k8sResources';
import { setUpContainer } from '~/app/utils/setupContainer';

const BFF_BASE = process.env.BFF_BASE_URL || '/brewet/api';
let bffNamespaceCache: string | null = null;

async function fetchBffNamespace(): Promise<string> {
  if (bffNamespaceCache) return bffNamespaceCache;
  try {
    const res = await fetch(`${BFF_BASE}/config`);
    if (res.ok) {
      const data = await res.json();
      if (typeof data.bffNamespace === 'string' && data.bffNamespace) {
        bffNamespaceCache = data.bffNamespace;
        return data.bffNamespace;
      }
    }
  } catch {
    // BFF unreachable (e.g. local dev without BFF running)
  }
  return 'cp-brewet';
}

/** Writes the edited values into the objects of the cluster, and leaves all others in them alone */
async function saveContainer(project: string, update: ContainerUpdate): Promise<CreateResourceResult[]> {
  const ns = encodeURIComponent(project);
  const deployUrl = `/api/k8s/apis/apps/v1/namespaces/${ns}/deployments/${DEPLOYMENT_NAME}`;
  const results: CreateResourceResult[] = [];
  let resource = 'Deployment';
  try {
    // Tried before the first write, so that a Deployment that cannot be updated leaves nothing half done
    const deployment = await readResource<Deployment>(deployUrl);
    const missing = await findMissingSecrets(project, deployment, update.dataConnectionNames);
    const change = (current: Deployment) => updateDeployment(current, update, missing);
    change(deployment);

    // First, because the pod started by the new Deployment reads it
    resource = 'Secret';
    await updateSettingsSecret(project, settingsToStringData(update.settings, update.edited.settings));
    results.push({ resource, success: true });

    resource = 'Deployment';
    const { before, after } = await replaceResource<Deployment>(deployUrl, change);
    results.push({ resource, success: true, newPod: startsNewPod(before, after) });
  } catch (err: unknown) {
    console.error('Update operation failed:', err);
    results.push({ resource, success: false, error: err instanceof Error ? err.message : String(err) });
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
    async (replicas: number) => {
      if (!selectedProject) return;

      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setIsActioning(true);

      try {
        const res = await fetch(
          `/api/k8s/apis/apps/v1/namespaces/${encodeURIComponent(selectedProject)}/deployments/${DEPLOYMENT_NAME}/scale`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              apiVersion: 'autoscaling/v1',
              kind: 'Scale',
              metadata: { name: DEPLOYMENT_NAME, namespace: selectedProject },
              spec: { replicas },
            }),
            signal: controller.signal,
          },
        );
        if (!res.ok) throw new Error(`Scale request failed: ${res.status}`);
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

  const startContainer = useCallback(() => scaleReplicas(1), [scaleReplicas]);
  const stopContainer = useCallback(() => scaleReplicas(0), [scaleReplicas]);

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
        const res = await fetch(url, {
          method: 'DELETE',
          signal: controller.signal,
        });
        if (!res.ok && res.status !== 404) {
          throw new Error(`Delete failed: ${res.status}`);
        }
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
        return await setUpContainer(selectedProject, config, await fetchBffNamespace());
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
