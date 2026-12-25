import {
  validateBucketName,
  validateQuery,
  validateContinuationToken,
  validateAndDecodePrefix,
} from '../../src/utils/validation';

describe('validateBucketName', () => {
  it('rejects empty/missing name', () => {
    expect(validateBucketName(undefined)).toBeTruthy();
    expect(validateBucketName('')).toBeTruthy();
  });

  it('rejects names shorter than 3 chars', () => {
    expect(validateBucketName('ab')).toBeTruthy();
  });

  it('rejects names longer than 63 chars', () => {
    expect(validateBucketName('a'.repeat(64))).toBeTruthy();
  });

  it('rejects names with uppercase letters', () => {
    expect(validateBucketName('MyBucket')).toBeTruthy();
  });

  it('rejects names starting with hyphen', () => {
    expect(validateBucketName('-my-bucket')).toBeTruthy();
  });

  it('rejects names with consecutive hyphens', () => {
    expect(validateBucketName('my--bucket')).toBeTruthy();
  });

  it('rejects xn-- prefix', () => {
    expect(validateBucketName('xn--bucket')).toBeTruthy();
  });

  it('rejects IP-like format', () => {
    expect(validateBucketName('192.168.1.1')).toBeTruthy();
  });

  it('accepts valid bucket names', () => {
    expect(validateBucketName('my-bucket')).toBeNull();
    expect(validateBucketName('bucket-123')).toBeNull();
    expect(validateBucketName('abc')).toBeNull();
  });

  it('accepts bucket names with periods', () => {
    expect(validateBucketName('my.bucket')).toBeNull();
    expect(validateBucketName('bucket.123.name')).toBeNull();
    expect(validateBucketName('a.b')).toBeNull();
  });

  it('rejects consecutive periods', () => {
    expect(validateBucketName('my..bucket')).toBeTruthy();
  });

  it('rejects period adjacent to hyphen', () => {
    expect(validateBucketName('my.-bucket')).toBeTruthy();
    expect(validateBucketName('my-.bucket')).toBeTruthy();
  });
});

describe('validateQuery', () => {
  it('allows undefined (optional)', () => {
    expect(validateQuery(undefined)).toBeNull();
  });

  it('rejects empty strings', () => {
    expect(validateQuery('')).toBeTruthy();
  });

  it('rejects strings over 256 chars', () => {
    expect(validateQuery('a'.repeat(257))).toBeTruthy();
  });

  it('rejects control characters', () => {
    expect(validateQuery('test\x00file')).toBeTruthy();
    expect(validateQuery('test\nfile')).toBeTruthy();
  });

  it('accepts valid queries including Unicode', () => {
    expect(validateQuery('model-v2')).toBeNull();
    expect(validateQuery('test file.txt')).toBeNull();
    expect(validateQuery('日本語ファイル')).toBeNull();
    expect(validateQuery("Capture d'écran.png")).toBeNull();
  });
});

describe('validateContinuationToken', () => {
  it('allows undefined (optional)', () => {
    expect(validateContinuationToken(undefined)).toBeNull();
  });

  it('rejects empty strings', () => {
    expect(validateContinuationToken('')).toBeTruthy();
  });

  it('accepts whatever characters a key can hold', () => {
    for (const token of ['a b/c.txt', 'é', '报告/一.txt', '%20&=?#"<>\\', '\x01\t\n', 'v1..2/']) {
      expect(validateContinuationToken(token)).toBeNull();
    }
  });

  it('limits the length to 4096 bytes', () => {
    expect(validateContinuationToken('a'.repeat(4096))).toBeNull();
    expect(validateContinuationToken('a'.repeat(4097))).toBeTruthy();
    expect(validateContinuationToken('é'.repeat(2049))).toBeTruthy();
  });

  it('rejects a repeated parameter', () => {
    expect(validateContinuationToken(['a', 'b'] as unknown as string)).toBeTruthy();
  });

  it('accepts valid base64-like tokens', () => {
    expect(validateContinuationToken('abc123+/=')).toBeNull();
  });
});

describe('validateAndDecodePrefix', () => {
  it('returns empty for undefined', () => {
    const result = validateAndDecodePrefix(undefined);
    expect(result.decoded).toBe('');
    expect(result.error).toBeNull();
  });

  it('decodes valid base64', () => {
    const encoded = Buffer.from('folder/subfolder/').toString('base64');
    const result = validateAndDecodePrefix(encoded);
    expect(result.decoded).toBe('folder/subfolder/');
    expect(result.error).toBeNull();
  });

  it('accepts dots anywhere, since a prefix is not a path', () => {
    for (const prefix of ['v1..2/', 'a../b/', '..a/', '.../', 'a/../b/', '../']) {
      const encoded = Buffer.from(prefix).toString('base64url');
      expect(validateAndDecodePrefix(encoded)).toEqual({ decoded: prefix, error: null });
    }
  });

  it('rejects null bytes in decoded prefix', () => {
    const encoded = Buffer.from('test\0path').toString('base64');
    const result = validateAndDecodePrefix(encoded);
    expect(result.error).toBeTruthy();
  });

  it('decodes URL-safe base64 (- and _ chars, no padding)', () => {
    const original = 'query?id=1/path';
    const standard = Buffer.from(original).toString('base64');
    const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = validateAndDecodePrefix(urlSafe);
    expect(result.decoded).toBe(original);
    expect(result.error).toBeNull();
  });
});
