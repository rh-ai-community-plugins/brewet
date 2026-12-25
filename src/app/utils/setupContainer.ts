import type { ContainerConfig, ContainerSettings, CreateResourceResult } from '~/app/types/k8s';
import { createResource, K8sError, readIfExists, updateSettingsSecret } from '~/app/utils/k8sApi';
import {
  buildDeployment,
  buildNetworkPolicy,
  buildService,
  buildSettingsSecret,
  settingsToStringData,
} from '~/app/utils/k8sResources';

interface Wanted {
  kind: string;
  /** Without the name */
  url: string;
  body: { metadata: { name: string }; spec?: unknown };
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Whether the existing value has everything that is wanted. The cluster adds its defaults. */
function includes(existing: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted)) {
    return Array.isArray(existing) && wanted.every((item) => existing.some((other) => includes(other, item)));
  }
  if (typeof wanted === 'object' && wanted !== null) {
    return typeof existing === 'object' && existing !== null && Object.entries(wanted)
      .every(([key, value]) => includes((existing as Record<string, unknown>)[key], value));
  }
  return existing === wanted;
}

/**
 * Creates the objects of Brewet in a project. Objects that exist are never replaced or deleted:
 * those left by an earlier setup are used again, and anything else stops the setup before it
 * changes something. The Deployment comes last, so that a setup that ends halfway leaves none,
 * and can be started again.
 */
export async function setUpContainer(
  project: string,
  config: ContainerConfig,
  bffNamespace: string,
): Promise<CreateResourceResult[]> {
  const ns = encodeURIComponent(project);
  const wanted: Wanted[] = [
    { kind: 'Secret', url: `/api/k8s/api/v1/namespaces/${ns}/secrets`, body: buildSettingsSecret(project, config.settings) },
    { kind: 'Service', url: `/api/k8s/api/v1/namespaces/${ns}/services`, body: buildService(project) },
    { kind: 'NetworkPolicy', url: `/api/k8s/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`, body: buildNetworkPolicy(project, bffNamespace) },
    { kind: 'Deployment', url: `/api/k8s/apis/apps/v1/namespaces/${ns}/deployments`, body: buildDeployment(project, config) },
  ];
  const failure = (resource: string, error: string) => ({ resource, success: false, error });

  const existing = new Set<string>();
  for (const { kind, url, body } of wanted) {
    const { name } = body.metadata;
    try {
      const found = await readIfExists(`${url}/${name}`);
      if (!found) continue;
      if (kind === 'Deployment') {
        return [failure(kind, 'Brewet is already set up in this project. Nothing was changed. Close this window and use "Edit Brewet configuration" (pencil icon) instead.')];
      }
      if (found.metadata.labels?.['app.kubernetes.io/part-of'] !== 'brewet' || !includes(found.spec, body.spec)) {
        return [failure(kind, `"${name}" already exists in this project, but cannot be used. Nothing was changed. Rename or delete it, then try again.`)];
      }
      existing.add(kind);
    } catch (err) {
      return [failure(kind, `${messageOf(err)}. Nothing was changed.`)];
    }
  }

  const results: CreateResourceResult[] = [];
  const created: Wanted[] = [];
  for (const item of wanted) {
    const { kind, url, body } = item;
    try {
      if (!existing.has(kind)) {
        await createResource(url, body);
        created.push(item);
      } else if (kind === 'Secret') {
        const settings = config.settings ?? {};
        const entered = (Object.keys(settings) as (keyof ContainerSettings)[])
          .filter((field) => settings[field] !== undefined);
        await updateSettingsSecret(project, settingsToStringData(settings, entered));
      }
      results.push({ resource: kind, success: true, ...(existing.has(kind) && { existed: true }) });
    } catch (err) {
      if (kind === 'Deployment' && err instanceof K8sError && err.status === 409) {
        // Its Deployment uses the other objects
        return [...results, failure(kind, 'Someone else is setting up Brewet in this project. Close this window and use "Edit Brewet configuration" (pencil icon) once it is shown as set up.')];
      }
      // Without an answer of the cluster, the object may have been created all the same
      if (!existing.has(kind) && !(err instanceof K8sError && err.status < 500)) {
        try {
          if (await readIfExists(`${url}/${body.metadata.name}`)) {
            // Not in `created`: it cannot be told who created it
            results.push({ resource: kind, success: true });
            continue;
          }
        } catch {
          // The others are not removed: the Deployment needs them if it exists
          return [...results, failure(kind, `${messageOf(err)}. It is not known whether it was created, so everything created before was left in place. Close this window. If Brewet is shown as set up then, edit or delete it, otherwise set it up again.`)];
        }
      }
      const left = await remove(created);
      results.push(failure(kind, `${messageOf(err)}${left.length < created.length ? '. What was created before was removed again.' : ''}`));
      results.push(...left.map((other) => failure(other, 'It was created, but could not be removed again. Setting up Brewet again will use it.')));
      return results;
    }
  }
  return results;
}

/** Removes the objects, and returns the kinds of those that may still exist */
async function remove(created: Wanted[]): Promise<string[]> {
  const left: string[] = [];
  for (const { kind, url, body } of [...created].reverse()) {
    try {
      const res = await fetch(`${url}/${body.metadata.name}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) left.push(kind);
    } catch {
      left.push(kind);
    }
  }
  return left;
}
