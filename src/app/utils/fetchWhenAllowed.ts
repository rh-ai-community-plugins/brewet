const MAX_WAITS = 5;
const DEFAULT_WAIT_MS = 10_000;
const MAX_WAIT_MS = 5 * 60_000;

/** Retry-After is a number of seconds or a date. */
function getWaitMs(retryAfter: string | null): number {
  const value = retryAfter?.trim() ?? '';
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? DEFAULT_WAIT_MS : Math.max(1000, ms);
}

function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Like `fetch`, but after a 429 it waits as long as `Retry-After` says and sends the request again.
 *
 * Returns the 429 after `MAX_WAITS` waits, or at once if the server asks for more than
 * `MAX_WAIT_MS`. Aborting the signal ends a wait with an `AbortError`.
 */
export async function fetchWhenAllowed(
  url: string,
  init: RequestInit,
  onWaiting?: (isWaiting: boolean) => void,
): Promise<Response> {
  for (let waits = 0; ; waits++) {
    const response = await fetch(url, init);
    if (response.status !== 429 || waits >= MAX_WAITS) return response;
    const waitMs = getWaitMs(response.headers.get('retry-after'));
    if (waitMs > MAX_WAIT_MS) return response;

    // Not needed. It also stops a large file that is still being sent.
    response.body?.cancel().catch(() => {});
    onWaiting?.(true);
    try {
      await wait(waitMs, init.signal);
    } finally {
      onWaiting?.(false);
    }
  }
}
