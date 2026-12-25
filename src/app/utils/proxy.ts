/**
 * Whether a proxy address can be used: an http or https URL, or empty for no proxy.
 * The storage backend refuses the others by the same rules (storage-backend/src/utils/proxy.ts).
 */
export function isValidProxy(address = ''): boolean {
  if (!address) return true;
  try {
    const { protocol, username, password } = new URL(address);
    decodeURIComponent(username + password);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
