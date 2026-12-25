import type { Deployment } from '~/app/types/k8s';
import { buildSettingsSecret, SETTINGS_SECRET_NAME } from '~/app/utils/k8sResources';

const MAX_ATTEMPTS = 5;

interface Resource {
  metadata: { resourceVersion?: string; labels?: Record<string, string> };
}

export class K8sError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function check(res: Response): Promise<Response> {
  if (res.ok) return res;
  const text = await res.text().catch(() => '');
  let message = text;
  try {
    message = JSON.parse(text).message ?? text;
  } catch {
    // Not the Status object of Kubernetes
  }
  throw new K8sError(res.status, `${res.status}: ${message}`);
}

export async function readResource<T extends Resource>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await check(await fetch(url, { signal }));
  // Not JSON if it is, for example, a login page
  const resource = await res.json().catch(() => null);
  // Without it, a write would replace whatever is there
  if (!resource?.metadata?.resourceVersion) throw new Error('Unexpected answer from the cluster');
  return resource;
}

export async function readIfExists(url: string): Promise<(Resource & { spec?: unknown }) | null> {
  try {
    return await readResource(url);
  } catch (err) {
    if (err instanceof K8sError && err.status === 404) return null;
    throw err;
  }
}

export async function createResource(url: string, body: unknown, signal?: AbortSignal): Promise<void> {
  await check(await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }));
}

/**
 * Reads an object, changes it and writes it back whole. Its resourceVersion makes the cluster
 * refuse the write (409) if the object was changed in between: the change is then made again on
 * the new version, so that `change` must depend on its argument only.
 */
export async function replaceResource<T extends Resource>(
  url: string,
  change: (current: T) => T,
  signal?: AbortSignal,
): Promise<{ before: T; after: T }> {
  for (let attempt = 1; ; attempt++) {
    const before = await readResource<T>(url, signal);
    const after = change(before);
    try {
      await check(await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(after),
        signal,
      }));
      return { before, after };
    } catch (err) {
      if (!(err instanceof K8sError && err.status === 409) || attempt === MAX_ATTEMPTS) throw err;
    }
  }
}

/** Sets the given keys of the settings Secret, and creates it if it does not exist */
export async function updateSettingsSecret(
  namespace: string,
  stringData: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  const secrets = `/api/k8s/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets`;
  const url = `${secrets}/${SETTINGS_SECRET_NAME}`;
  const isEmpty = Object.keys(stringData).length === 0;
  for (let attempt = 1; ; attempt++) {
    try {
      if (isEmpty) await readResource(url, signal);
      // The cluster merges stringData into data
      else await replaceResource(url, (current) => ({ ...current, stringData }), signal);
      return;
    } catch (err) {
      if (!(err instanceof K8sError && err.status === 404)) throw err;
    }
    try {
      await createResource(secrets, { ...buildSettingsSecret(namespace), stringData }, signal);
      return;
    } catch (err) {
      // Created by someone else in between
      if (!(err instanceof K8sError && err.status === 409) || attempt === MAX_ATTEMPTS) throw err;
    }
  }
}

/** Names of the Secrets that a Deployment needs, but that are gone. Its pods cannot start then. */
export async function findMissingSecrets(
  namespace: string,
  deployment: Deployment,
  existing: string[],
): Promise<string[]> {
  const known = [...existing, SETTINGS_SECRET_NAME];
  const names = deployment.spec.template.spec.containers
    .flatMap((container) => container.envFrom ?? [])
    .flatMap(({ secretRef }) => (secretRef && !secretRef.optional ? [secretRef.name] : []))
    .filter((name) => !known.includes(name));
  const missing: string[] = [];
  for (const name of new Set(names)) {
    const res = await fetch(
      `/api/k8s/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`,
    );
    if (res.status === 404) missing.push(name);
  }
  return missing;
}
