/**
 * Decodes a URL-safe base64 string (RFC 4648 §5).
 * Accepts both standard base64 (with `+`/`/`) and URL-safe base64
 * (with `-`/`_`), with or without `=` padding.
 */
export function base64Decode(base64Str: string): string {
  try {
    if (base64Str === '') return '';
    // Restore standard base64 alphabet and padding before decoding
    const standard = base64Str.replace(/-/g, '+').replace(/_/g, '/');
    const padded = standard + '=='.slice(0, (4 - (standard.length % 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf-8');
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`Failed to decode base64 string: ${errorMsg}`);
  }
}

/**
 * Decodes a name from a URL segment. `base64Decode` skips what it cannot read, so a
 * segment such as `!` silently becomes an empty string.
 *
 * @returns The name, or null if the segment is empty or not base64 (standard or
 * URL-safe alphabet, with or without padding)
 */
export function decodeName(segment: string): string | null {
  const match = /^([A-Za-z0-9+/_-]+)(={0,2})$/.exec(segment.replace(/\s/g, ''));
  if (!match) return null;
  const [, body, padding] = match;
  const complete = padding ? (body.length + padding.length) % 4 === 0 : body.length % 4 !== 1;
  return complete ? base64Decode(body) : null;
}
