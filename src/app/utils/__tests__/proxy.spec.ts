import { isValidProxy } from '../proxy';

describe('isValidProxy', () => {
  it.each([undefined, '', 'http://proxy:8080', 'https://user:p%40ss@proxy'])('accepts %s', (address) => {
    expect(isValidProxy(address)).toBe(true);
  });

  it.each(['proxy:8080', 'socks5://proxy:1080', 'http://u:p@host:99999', 'http://us3r:s3cr3t', 'http://u:100%@proxy'])(
    'refuses %s',
    (address) => {
      expect(isValidProxy(address)).toBe(false);
    },
  );
});
