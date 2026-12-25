/**
 * Which outgoing requests skip the proxy: loopback addresses and names inside the
 * cluster always, and the hosts listed in NO_PROXY (or in Settings) and no_proxy.
 * The supported entries are described in docs/user/USER_GUIDE.md.
 */
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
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
 */
export const shouldBypassProxy = (target: URL, noProxy = ''): boolean => {
  const hostname = normalizeHost(target.hostname);
  const type = ipType(hostname);
  if (type ? loopback.check(hostname, type) : isClusterName(hostname)) return true;

  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  // The settings Secret only sets NO_PROXY. no_proxy, if the container has it, adds to it
  return `${noProxy},${process.env.no_proxy ?? ''}`
    .split(/[,\s]+/)
    .some((entry) => entry !== '' && matchesEntry(entry, hostname, port));
};

/** Shown to the user, so it never holds the address, which may contain a password */
export const INVALID_PROXY = 'The proxy address is not valid';

/** Whether an error is INVALID_PROXY, possibly wrapped by the library that sent the request */
export const isInvalidProxyError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(INVALID_PROXY);

/** Whether a proxy address can be used: an http or https URL, or empty for no proxy */
export const isValidProxy = (address: string): boolean => {
  if (!address.trim()) return true;
  try {
    const { protocol, username, password, pathname, search, hash } = new URL(address);
    // The proxy agents decode these, and fail if they cannot
    decodeURIComponent(username);
    decodeURIComponent(password);
    // With an unencoded / ? # or \ in the password, a part of it would be taken for the host
    const isMisread = address.includes('\\') || `${pathname}${search}${hash}`.includes('@');
    return (protocol === 'http:' || protocol === 'https:') && !isMisread;
  } catch {
    return false;
  }
};

/**
 * The agent that sends a request to `url` through its proxy
 *
 * @returns undefined if the request must be sent directly, or if `url` cannot be parsed, as
 * nothing can be sent to it
 * @throws INVALID_PROXY if the request needs a proxy whose address cannot be used, as
 * sending it directly would go against what was configured
 */
export const proxyAgentFor = (
  url: string,
  { httpProxy, httpsProxy, noProxy }: ProxyConfig,
): HttpProxyAgent<string> | HttpsProxyAgent<string> | undefined => {
  // Parsed as the clients do, which ignore blanks around a URL and line breaks in it. A
  // scheme read in another way could send an https request in clear through the HTTP proxy
  if (!URL.canParse(url)) return undefined;
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const proxy = isHttps ? httpsProxy : httpProxy;
  if (!proxy || shouldBypassProxy(target, noProxy)) return undefined;
  if (!isValidProxy(proxy)) throw new Error(INVALID_PROXY);
  return isHttps ? new HttpsProxyAgent(proxy) : new HttpProxyAgent(proxy);
};

/** The endpoint for the SDK: ours, or that of its variables. Empty for the one of AWS */
export const s3Endpoint = (endpoint: string): string =>
  (endpoint.trim() || process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL || '').trim();

/** The URL that S3 requests go to */
export const s3Url = (endpoint: string, region: string): string =>
  s3Endpoint(endpoint) || `https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`;
