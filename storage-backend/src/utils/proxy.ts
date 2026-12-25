/**
 * Which outgoing requests skip the proxy: loopback addresses and names inside the
 * cluster always, and the hosts listed in NO_PROXY (or in Settings) and no_proxy.
 * The supported entries are described in docs/user/USER_GUIDE.md.
 */
import { BlockList, isIP } from 'net';

export interface ProxyConfig {
  httpProxy: string;
  httpsProxy: string;
  noProxy?: string;
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** Lower case, without the brackets of an IPv6 literal or a trailing dot */
const normalizeHost = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');

const ipType = (host: string): 'ipv4' | 'ipv6' | null =>
  isIP(host) === 4 ? 'ipv4' : isIP(host) === 6 ? 'ipv6' : null;

/**
 * Service names that only the DNS of the cluster resolves, so that a proxy outside it
 * cannot reach them: `service.namespace.svc`, `*.cluster.local` and, for a service of
 * the same project, the bare service name. `service.namespace` is not included, as it
 * looks like any public domain.
 */
const isClusterName = (hostname: string): boolean =>
  hostname.endsWith('.svc') || hostname.endsWith('.cluster.local') || /^[^.]+$/.test(hostname);

/** Whether an IP address is the one, or inside the CIDR block, that an entry names */
const matchesAddress = (pattern: string, address: string, type: 'ipv4' | 'ipv6'): boolean => {
  const [, base, prefix] = /^([^/]*)(?:\/(\d{1,3}))?$/.exec(pattern) ?? [];
  const network = normalizeHost(base ?? '');
  const networkType = ipType(network);
  if (!networkType) return false;

  const bits = networkType === 'ipv4' ? 32 : 128;
  const length = prefix === undefined ? bits : Number(prefix);
  if (length > bits) return false;

  const list = new BlockList();
  list.addSubnet(network, length, networkType);
  return list.check(address, type);
};

const matchesEntry = (entry: string, hostname: string, port: number): boolean => {
  // [ipv6], [ipv6]:port or host:port. A bare IPv6 address has no port
  const withPort = /^(\[[^\]]*\])(?::(\d+))?$/.exec(entry) ?? /^([^:]*):(\d+)$/.exec(entry);
  const [pattern, entryPort] = withPort ? [withPort[1], withPort[2]] : [entry, undefined];
  if (entryPort && Number(entryPort) !== port) return false;
  if (pattern === '*') return true;

  const type = ipType(hostname);
  if (type) return matchesAddress(pattern, hostname, type);

  const domain = normalizeHost(pattern).replace(/^\*?\./, '');
  return hostname === domain || hostname.endsWith(`.${domain}`);
};

/**
 * Tell whether a request to this URL must be sent directly, without a proxy
 *
 * @param noProxy - The NO_PROXY list, as saved in Settings or set on the container
 * @returns false if the URL cannot be parsed
 */
export const shouldBypassProxy = (url: string, noProxy = ''): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const hostname = normalizeHost(parsed.hostname);
  const type = ipType(hostname);
  if (type ? loopback.check(hostname, type) : isClusterName(hostname)) return true;

  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  // The settings Secret only sets NO_PROXY. no_proxy, if the container has it, adds to it
  return `${noProxy},${process.env.no_proxy ?? ''}`
    .split(/[,\s]+/)
    .some((entry) => entry !== '' && matchesEntry(entry, hostname, port));
};

/** The proxies to use for a request to `url`: none if it must be sent directly */
export const proxiesFor = (
  url: string,
  { httpProxy, httpsProxy, noProxy }: ProxyConfig,
): { httpProxy: string; httpsProxy: string } =>
  shouldBypassProxy(url, noProxy) ? { httpProxy: '', httpsProxy: '' } : { httpProxy, httpsProxy };

/** The URL that S3 requests go to. Without an endpoint, the SDK uses the one of AWS */
export const s3Url = (endpoint: string, region: string): string =>
  endpoint || `https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`;

/** A proxy address for the log, without its user name and password */
export const withoutCredentials = (proxy: string): string => proxy.slice(proxy.lastIndexOf('@') + 1);
