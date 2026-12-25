import type { ContainerConfig, ContainerSettings, CreateResourceResult } from '~/app/types/k8s';
import { createResource, deleteResource, readIfExists, UnclearWriteError, updateSettingsSecret } from '~/app/utils/k8sApi';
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
        return [failure(kind, `"${name}" already exists in this project, but does not fit. Nothing was changed. If it is not needed, delete it with "oc delete ${kind.toLowerCase()} ${name} -n ${project}", then try again.`)];
      }
      existing.add(kind);
    } catch (err) {
      return [failure(kind, `${messageOf(err)}. Nothing was changed.`)];
    }
  }

  const results: CreateResourceResult[] = [];
  const created: Wanted[] = [];
  const found: Wanted[] = [];
  for (const item of wanted) {
    const { kind, url, body } = item;
    try {
      if (!existing.has(kind)) {
        await createResource(url, body);
        created.push(item);
      } else if (kind === 'Secret') {
        const settings = config.settings ?? {};
        await updateSettingsSecret(project, settingsToStringData(settings, Object.keys(settings) as (keyof ContainerSettings)[]));
      }
      results.push({ resource: kind, success: true, ...(existing.has(kind) && { existed: true }) });
    } catch (err) {
      if (!existing.has(kind) && err instanceof UnclearWriteError) {
        try {
          if (await readIfExists(`${url}/${body.metadata.name}`)) {
            // Not in `created`: it cannot be told who created it
            found.push(item);
            results.push({ resource: kind, success: true });
            continue;
          }
        } catch {
          // The others are not removed: the Deployment needs them if it exists
          return [...results, failure(kind, `${messageOf(err)}. It is not known whether it was created, so everything created before was left in place. Close this window. If Brewet is shown as set up then, edit or delete it, otherwise set it up again.`)];
        }
      }
      return [...results, failure(kind, `${messageOf(err)}. ${await rollBack(project, wanted, created, found)}`)];
    }
  }
  return results;
}

/** Removes what was created, unless a Deployment uses it by now, and tells what was done */
async function rollBack(project: string, wanted: Wanted[], created: Wanted[], found: Wanted[]): Promise<string> {
  if (created.length + found.length === 0) return 'Nothing was created.';
  const kinds = (items: Wanted[]) => items.map(({ kind }) => kind).join(', ');
  const deployment = wanted[wanted.length - 1];
  try {
    if (await readIfExists(`${deployment.url}/${deployment.body.metadata.name}`)) {
      return 'Someone else has set up Brewet in this project at the same time, so nothing was removed. Close this window and use "Edit Brewet configuration" (pencil icon).';
    }
  } catch {
    return `${kinds([...created, ...found])}: created before, and left in place, because the cluster could not be asked whether they are in use. Setting up Brewet again uses them.`;
  }
  // Those in `found` may be of someone else
  const left = [...found];
  for (const item of [...created].reverse()) {
    try {
      await deleteResource(`${item.url}/${item.body.metadata.name}`);
    } catch {
      left.push(item);
    }
  }
  if (left.length === 0) return 'What was created before was removed again.';
  const commands = left.map(({ kind, body }) => `"oc delete ${kind.toLowerCase()} ${body.metadata.name} -n ${project}"`);
  return `${kinds(left)}: created before, and not removed again. Setting up Brewet again uses them. To remove them, run ${commands.join(' and ')}.`;
}
