const tails = new Map<string, Promise<void>>();

/**
 * Run `fn` once every earlier call for the same destination has settled.
 *
 * Without this, the cleanup of one job could delete a file while another job moves the same file
 * there and then removes its source.
 */
export async function withDestinationLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(target);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(target, tail);

  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (tails.get(target) === tail) tails.delete(target);
  }
}
