/**
 * Whether a proxy address can be used: an http or https URL, or empty for no proxy.
 * The storage backend refuses the others by the same rules (storage-backend/src/utils/proxy.ts).
 */
export function isValidProxy(address = ''): boolean {
  if (!address.trim()) return true;
  try {
    const { protocol, username, password, pathname, search, hash } = new URL(address);
    decodeURIComponent(username);
    decodeURIComponent(password);
    // With an unencoded / ? # or \ in the password, a part of it would be taken for the host
    const isMisread = address.includes('\\') || `${pathname}${search}${hash}`.includes('@');
    return (protocol === 'http:' || protocol === 'https:') && !isMisread;
  } catch {
    return false;
  }
}
