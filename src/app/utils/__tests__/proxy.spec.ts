import { isValidProxy } from '../proxy';

describe('isValidProxy', () => {
  it.each([undefined, '', 'http://proxy:8080', 'https://user:p%40ss@proxy', '  ', ' http://proxy:8080 ', 'http://proxy:8080/path', 'http://u%40x:p%2Fw@proxy:8080/'])('accepts %s', (address) => {
    expect(isValidProxy(address)).toBe(true);
  });

  it.each(['proxy:8080', 'socks5://proxy:1080', 'http://u:p@host:99999', 'http://us3r:s3cr3t', 'http://u:100%@proxy', 'http://us3r:1234#x@proxy:3128', 'http://us3r:1234/x@proxy:3128', 'http://us3r:1234?x@proxy:3128', 'http://us3r:1234\\x@proxy:3128', 'http://u%E2:%82%AC@proxy', 'http://proxy:8080\\path', 'tcp://proxy:8080'])(
    'refuses %s',
    (address) => {
      expect(isValidProxy(address)).toBe(false);
    },
  );
});
