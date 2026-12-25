/**
 * Content-Disposition of a download that keeps any name (RFC 6266).
 *
 * A header can only hold ASCII safely, so the name is sent twice: an approximation in `filename`
 * for old clients, and the exact name, percent-encoded (RFC 8187), in `filename*`.
 */
export function attachmentDisposition(name: string): string {
  // Also replaces what clients read in different ways inside the quotes
  const fallback = name.replace(/[^\x20-\x7e]|["\\;%]/gu, '_').slice(0, 255);
  // encodeURIComponent leaves these characters as they are, but RFC 8187 does not allow them
  const exact = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${exact}`;
}
