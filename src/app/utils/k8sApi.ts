import type { EnvFromSource } from '~/app/types/k8s';
import { buildSettingsSecret, SETTINGS_SECRET_NAME } from '~/app/utils/k8sResources';

const MAX_ATTEMPTS = 5;

interface Resource {
  metadata: { resourceVersion?: string; generation?: number; labels?: Record<string, string> };
}

export class K8sError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** A write that may have been done, although no clear answer came */
export class UnclearWriteError extends Error {}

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

/** The object in an answer. There is none if it is, for example, a login page. */
async function objectIn<T extends Resource>(res: Response): Promise<T> {
  const resource = await res.json().catch(() => null);
  // Without it, a later write would replace whatever is there
  if (!resource?.metadata?.resourceVersion) throw new Error('Unexpected answer from the cluster');
  return resource;
}

export async function writeResource<T extends Resource>(
  method: 'POST' | 'PUT',
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await objectIn<T>(await check(await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })));
  } catch (err) {
    // The dashboard answers 500 when it lost the connection to the cluster
    if (signal?.aborted || (err instanceof K8sError && err.status < 500)) throw err;
    throw new UnclearWriteError((err as Error).message);
  }
}

export async function readResource<T extends Resource>(url: string, signal?: AbortSignal): Promise<T> {
  return objectIn<T>(await check(await fetch(url, { signal })));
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
  await writeResource('POST', url, body, signal);
}

/** Deletes an object, or does nothing if there is none */
export async function deleteResource(url: string, signal?: AbortSignal): Promise<void> {
  const res = await fetch(url, { method: 'DELETE', signal });
  if (res.status === 404) return;
  const answer = await (await check(res)).json().catch(() => null);
  if (!answer?.kind) throw new Error('Unexpected answer from the cluster');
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
): Promise<{ before: T; after: T; saved: T }> {
  for (let attempt = 1; ; attempt++) {
    const before = await readResource<T>(url, signal);
    const after = change(before);
    try {
      return { before, after, saved: await writeResource<T>('PUT', url, after, signal) };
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

/** The Secrets among these sources that are needed, but gone. A pod cannot start then. */
export async function findMissingSecrets(namespace: string, envFrom: EnvFromSource[] = []): Promise<string[]> {
  // The settings Secret is created when it is missing
  const names = envFrom.flatMap(({ secretRef }) =>
    (secretRef && !secretRef.optional && secretRef.name !== SETTINGS_SECRET_NAME ? [secretRef.name] : []));
  const missing: string[] = [];
  for (const name of new Set(names)) {
    const res = await fetch(
      `/api/k8s/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`,
    );
    if (res.status === 404) missing.push(name);
  }
  return missing;
}
