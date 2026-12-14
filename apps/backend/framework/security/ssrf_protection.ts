import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';

import type {OptionCenter} from '../../services/system_service/service/option_service.js';

/** Typed error thrown when `protectedFetch` or `validateTrustedRedirectUrl` blocks a target. */
export class SsrfBlockedError extends Error {
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? `SSRF protection blocked request: ${reason}`);
    this.name = 'SsrfBlockedError';
    this.reason = reason;
  }
}

/** Default allowed ports (`ROADMAP.md:358`: `["80","443","8080","8443"]`, port ranges supported). */
export const DEFAULT_SSRF_ALLOWED_PORTS = [
  '80',
  '443',
  '8080',
  '8443',
] as const;

/**
 * Exact 15 special-purpose IPv4 CIDR ranges (`ROADMAP.md:358`, `RFC 6890`).
 */
export const SPECIAL_PURPOSE_IPV4_CIDRS = [
  '0.0.0.0/8', // This host on this network
  '10.0.0.0/8', // Private-Use (RFC 1918)
  '100.64.0.0/10', // Shared Address Space / CGNAT (RFC 6598)
  '127.0.0.0/8', // Loopback
  '169.254.0.0/16', // Link-Local / Cloud IMDS
  '172.16.0.0/12', // Private-Use (RFC 1918)
  '192.0.0.0/24', // IETF Protocol Assignments
  '192.0.2.0/24', // Documentation (TEST-NET-1)
  '192.88.99.0/24', // 6to4 Relay Anycast
  '192.168.0.0/16', // Private-Use (RFC 1918)
  '198.18.0.0/15', // Benchmarking
  '198.51.100.0/24', // Documentation (TEST-NET-2)
  '203.0.113.0/24', // Documentation (TEST-NET-3)
  '224.0.0.0/4', // Multicast
  '240.0.0.0/4', // Reserved + Limited Broadcast (255.255.255.255)
] as const;

/**
 * Exact 10 special-purpose IPv6 CIDR ranges (`ROADMAP.md:358`, `RFC 6890`).
 */
export const SPECIAL_PURPOSE_IPV6_CIDRS = [
  '::/128', // Unspecified
  '::1/128', // Loopback
  '::ffff:0:0/96', // IPv4-mapped IPv6 (unwrapped & checked against IPv4 rules)
  '64:ff9b::/96', // IPv4-IPv6 Translat (NAT64)
  '100::/64', // Discard-Only
  '2001::/32', // Teredo
  '2001:db8::/32', // Documentation
  'fc00::/7', // Unique-Local (ULA)
  'fe80::/10', // Link-Local
  'ff00::/8', // Multicast
] as const;

export interface SsrfPolicyConfig {
  enabled: boolean;
  allowPrivateNetwork: boolean;
  mode: 'blacklist' | 'whitelist';
  allowedPorts: readonly string[];
  applyIpFilterForDomain: boolean;
  domainBlacklist: readonly string[];
  domainWhitelist: readonly string[];
  ipBlacklist: readonly string[];
  ipWhitelist: readonly string[];
  trustedRedirectDomains: readonly string[];
}

export interface DnsResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<readonly DnsResolvedAddress[]>;

function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) {
    return null;
  }
  let acc = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255 || (part.length > 1 && part.startsWith('0'))) {
      return null;
    }
    acc = (acc << 8n) | BigInt(n);
  }
  return acc;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  let ip = rawIp.trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) {
    ip = ip.slice(0, zoneIdx);
  }
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (net.isIP(ip) !== 6) {
    return null;
  }

  // Handle trailing dotted-quad IPv4 (e.g. `::ffff:127.0.0.1`)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToBigInt(ip.slice(lastColon + 1));
    if (v4 === null) {
      return null;
    }
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }
  const left =
    doubleColonParts[0] && doubleColonParts[0].length > 0
      ? doubleColonParts[0].split(':')
      : [];
  const right =
    doubleColonParts.length === 2 &&
    doubleColonParts[1] &&
    doubleColonParts[1].length > 0
      ? doubleColonParts[1].split(':')
      : [];

  const missing =
    doubleColonParts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) {
    return null;
  }
  const groups = [
    ...left,
    ...Array.from({length: missing}, () => '0'),
    ...right,
  ];
  if (groups.length !== 8) {
    return null;
  }

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
      return null;
    }
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
}

function parseCidr(cidrRaw: string): ParsedCidr | null {
  const trimmed = cidrRaw.trim();
  if (!trimmed) {
    return null;
  }
  const slashIdx = trimmed.indexOf('/');
  const addrPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const v4 = parseIpv4ToBigInt(addrPart);
  if (v4 !== null) {
    const prefix = slashIdx >= 0 ? Number(trimmed.slice(slashIdx + 1)) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      return null;
    }
    const mask =
      prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix);
    return {family: 4, network: v4 & mask, mask};
  }
  const v6 = parseIpv6ToBigInt(addrPart);
  if (v6 !== null) {
    const prefix = slashIdx >= 0 ? Number(trimmed.slice(slashIdx + 1)) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
      return null;
    }
    const mask =
      prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
    return {family: 6, network: v6 & mask, mask};
  }
  return null;
}

const COMPILED_SPECIAL_IPV4 = SPECIAL_PURPOSE_IPV4_CIDRS.map((c) =>
  parseCidr(c),
).filter((c): c is ParsedCidr => c !== null);

const COMPILED_SPECIAL_IPV6 = SPECIAL_PURPOSE_IPV6_CIDRS.filter(
  (c) => c !== '::ffff:0:0/96',
)
  .map((c) => parseCidr(c))
  .filter((c): c is ParsedCidr => c !== null);

const IPV4_MAPPED_V6_CIDR = parseCidr('::ffff:0:0/96')!;

function ipMatchesCidrList(ipRaw: string, cidrs: readonly string[]): boolean {
  let clean = ipRaw.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const v4 = parseIpv4ToBigInt(clean);
  const v6 = v4 === null ? parseIpv6ToBigInt(clean) : null;
  if (v4 === null && v6 === null) {
    return false;
  }

  for (const raw of cidrs) {
    const parsed = parseCidr(raw);
    if (!parsed) {
      continue;
    }
    if (parsed.family === 4 && v4 !== null) {
      if ((v4 & parsed.mask) === parsed.network) {
        return true;
      }
    } else if (parsed.family === 6 && v6 !== null) {
      if ((v6 & parsed.mask) === parsed.network) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether an IPv4 or IPv6 literal falls in any of the 15 IPv4 or 10 IPv6
 * special-purpose/private/loopback/link-local ranges (`ROADMAP.md:358`).
 */
export function isSpecialPurposeOrPrivateIp(ipRaw: string): boolean {
  let clean = ipRaw.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const v4 = parseIpv4ToBigInt(clean);
  if (v4 !== null) {
    return COMPILED_SPECIAL_IPV4.some((c) => (v4 & c.mask) === c.network);
  }
  const v6 = parseIpv6ToBigInt(clean);
  if (v6 !== null) {
    // Unwrap IPv4-mapped IPv6 (`::ffff:0:0/96`) and check against IPv4 special ranges!
    if ((v6 & IPV4_MAPPED_V6_CIDR.mask) === IPV4_MAPPED_V6_CIDR.network) {
      const embeddedV4 = v6 & 0xffffffffn;
      return COMPILED_SPECIAL_IPV4.some(
        (c) => (embeddedV4 & c.mask) === c.network,
      );
    }
    return COMPILED_SPECIAL_IPV6.some((c) => (v6 & c.mask) === c.network);
  }
  return true; // Fail closed on unparseable IP strings
}

/** Validates port against `allowedPorts` supporting single ports (`"443"`) and ranges (`"8000-8090"`). */
export function isPortAllowed(
  port: number,
  allowedSpecs: readonly string[],
): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  if (allowedSpecs.length === 0) {
    return false;
  }
  for (const rawSpec of allowedSpecs) {
    const spec = rawSpec.trim();
    if (!spec) {
      continue;
    }
    if (spec === '*') {
      return true;
    }
    const dashIdx = spec.indexOf('-');
    if (dashIdx > 0) {
      const lo = Number(spec.slice(0, dashIdx).trim());
      const hi = Number(spec.slice(dashIdx + 1).trim());
      if (
        Number.isInteger(lo) &&
        Number.isInteger(hi) &&
        lo >= 1 &&
        hi <= 65535 &&
        lo <= hi &&
        port >= lo &&
        port <= hi
      ) {
        return true;
      }
    } else {
      const single = Number(spec);
      if (Number.isInteger(single) && port === single) {
        return true;
      }
    }
  }
  return false;
}

function normalizeHostname(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

/** Matches exact domain or wildcard subdomain (`*.example.com` / `.example.com`). */
export function hostnameMatchesPattern(
  rawHostname: string,
  rawPattern: string,
): boolean {
  const host = normalizeHostname(rawHostname);
  let pattern = rawPattern.trim().toLowerCase();
  while (pattern.endsWith('.')) {
    pattern = pattern.slice(0, -1);
  }
  if (!host || !pattern) {
    return false;
  }
  if (pattern === '*') {
    return true;
  }
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  if (pattern.startsWith('.')) {
    const suffix = pattern.slice(1);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pattern;
}

function parseListOption(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        return arr.map((x) => String(x ?? '').trim()).filter(Boolean);
      }
    } catch {
      // Fall through to delimiter split
    }
  }
  return trimmed
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Reads live SSRF policy configuration from `OptionCenter` (`fetch_setting.*` + `ssrf_protection.*` fallback) + `TRUSTED_REDIRECT_DOMAINS` env. */
export function resolveSsrfPolicy(
  optionCenter?: OptionCenter,
  env: NodeJS.ProcessEnv = process.env,
): SsrfPolicyConfig {
  const rawEnabled = optionCenter
    ? optionCenter.get('ssrf_protection.enabled').trim() ||
      optionCenter.get('fetch_setting.enable_ssrf_protection').trim()
    : '';
  const enabled = rawEnabled === '' ? true : rawEnabled !== 'false';

  const rawAllowPrivate = optionCenter
    ? optionCenter.get('ssrf_protection.allow_private_network').trim() ||
      optionCenter.get('fetch_setting.allow_private_ip').trim()
    : '';
  const allowPrivateNetwork = rawAllowPrivate === 'true';

  const rawMode = optionCenter
    ? optionCenter.get('ssrf_protection.mode').trim().toLowerCase()
    : '';
  const fetchDomainWhitelistMode = optionCenter
    ? optionCenter.getBool('fetch_setting.domain_filter_mode', false)
    : false;
  const fetchIpWhitelistMode = optionCenter
    ? optionCenter.getBool('fetch_setting.ip_filter_mode', false)
    : false;
  const mode: 'blacklist' | 'whitelist' =
    rawMode === 'whitelist' || fetchDomainWhitelistMode || fetchIpWhitelistMode
      ? 'whitelist'
      : 'blacklist';

  const rawPorts = optionCenter
    ? optionCenter.get('ssrf_protection.allowed_ports').trim() ||
      optionCenter.get('fetch_setting.allowed_ports').trim()
    : '';
  const parsedPorts = parseListOption(rawPorts);
  const allowedPorts =
    parsedPorts.length > 0 ? parsedPorts : [...DEFAULT_SSRF_ALLOWED_PORTS];

  const rawApplyIp = optionCenter
    ? optionCenter.get('ssrf_protection.apply_ip_filter_for_domain').trim() ||
      optionCenter.get('fetch_setting.apply_ip_filter_for_domain').trim()
    : '';
  const applyIpFilterForDomain =
    rawApplyIp === '' ? true : rawApplyIp !== 'false';

  const fetchDomainList = optionCenter
    ? parseListOption(optionCenter.get('fetch_setting.domain_list'))
    : [];
  const fetchIpList = optionCenter
    ? parseListOption(optionCenter.get('fetch_setting.ip_list'))
    : [];

  const domainBlacklist = optionCenter
    ? [
        ...parseListOption(
          optionCenter.get('ssrf_protection.domain_blacklist'),
        ),
        ...(fetchDomainWhitelistMode ? [] : fetchDomainList),
      ]
    : [];
  const domainWhitelist = optionCenter
    ? [
        ...parseListOption(
          optionCenter.get('ssrf_protection.domain_whitelist'),
        ),
        ...(fetchDomainWhitelistMode ? fetchDomainList : []),
      ]
    : [];
  const ipBlacklist = optionCenter
    ? [
        ...parseListOption(optionCenter.get('ssrf_protection.ip_blacklist')),
        ...(fetchIpWhitelistMode ? [] : fetchIpList),
      ]
    : [];
  const ipWhitelist = optionCenter
    ? [
        ...parseListOption(optionCenter.get('ssrf_protection.ip_whitelist')),
        ...(fetchIpWhitelistMode ? fetchIpList : []),
      ]
    : [];

  const envTrusted = parseListOption(env.TRUSTED_REDIRECT_DOMAINS ?? '');
  const optTrusted = optionCenter
    ? parseListOption(
        optionCenter.get('ssrf_protection.trusted_redirect_domains'),
      )
    : [];

  return {
    enabled,
    allowPrivateNetwork,
    mode,
    allowedPorts,
    applyIpFilterForDomain,
    domainBlacklist,
    domainWhitelist,
    ipBlacklist,
    ipWhitelist,
    trustedRedirectDomains: [...new Set([...envTrusted, ...optTrusted])],
  };
}

/** Validates an IP address against the SSRF policy (private/special ranges + blacklist/whitelist). */
export function assertIpAllowedByPolicy(
  ip: string,
  policy: SsrfPolicyConfig,
): void {
  if (!policy.enabled) {
    return;
  }
  if (policy.mode === 'whitelist') {
    if (ipMatchesCidrList(ip, policy.ipWhitelist)) {
      return;
    }
    throw new SsrfBlockedError(
      'ip_not_whitelisted',
      `IP ${ip} is not in SSRF whitelist`,
    );
  }

  if (ipMatchesCidrList(ip, policy.ipBlacklist)) {
    throw new SsrfBlockedError('ip_blacklisted', `IP ${ip} is blacklisted`);
  }
  if (!policy.allowPrivateNetwork && isSpecialPurposeOrPrivateIp(ip)) {
    if (!ipMatchesCidrList(ip, policy.ipWhitelist)) {
      throw new SsrfBlockedError(
        'private_or_special_ip',
        `IP ${ip} is in a blocked private or special-purpose range`,
      );
    }
  }
}

/**
 * Validates a redirect URL against `ServerAddress` + `TRUSTED_REDIRECT_DOMAINS` (`ROADMAP.md:358`).
 */
export function validateTrustedRedirectUrl(
  rawUrl: string,
  params: {
    serverAddress?: string;
    trustedRedirectDomains?: readonly string[];
  },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('invalid_redirect_url', 'Invalid redirect URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(
      'invalid_redirect_scheme',
      'Redirect URL must use http or https',
    );
  }

  const allowedPatterns: string[] = [...(params.trustedRedirectDomains ?? [])];
  if (params.serverAddress && params.serverAddress.trim() !== '') {
    try {
      const srv = new URL(params.serverAddress.trim());
      allowedPatterns.push(srv.hostname);
    } catch {
      // Ignore malformed ServerAddress
    }
  }

  if (allowedPatterns.length === 0) {
    throw new SsrfBlockedError(
      'untrusted_redirect_domain',
      'No trusted redirect domains configured',
    );
  }

  const targetHost = normalizeHostname(parsed.hostname);
  const matched = allowedPatterns.some((pat) =>
    hostnameMatchesPattern(targetHost, pat),
  );
  if (!matched) {
    throw new SsrfBlockedError(
      'untrusted_redirect_domain',
      `Redirect domain ${targetHost} is not in TRUSTED_REDIRECT_DOMAINS`,
    );
  }
  return parsed;
}

const defaultDnsLookupAll: DnsLookupAllFn = async (hostname: string) => {
  const results = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
  });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
};

function hasUpstreamProxyEnv(
  protocol: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (protocol === 'https:') {
    return Boolean((env.HTTPS_PROXY ?? env.https_proxy ?? '').trim());
  }
  return Boolean((env.HTTP_PROXY ?? env.http_proxy ?? '').trim());
}

/**
 * Validates URL scheme, port, domain rules, and ALL resolved DNS IPs (rejecting the entire domain
 * if ANY single answer is disallowed — defeating mixed-DNS bypasses!).
 */
export async function validateUrlAndResolveIps(
  rawUrl: string | URL,
  policy: SsrfPolicyConfig,
  dnsLookupAll: DnsLookupAllFn = defaultDnsLookupAll,
): Promise<{url: URL; verifiedIps: DnsResolvedAddress[]}> {
  const parsed = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(
      'disallowed_scheme',
      `Unsupported URL scheme: ${parsed.protocol}`,
    );
  }

  if (!policy.enabled) {
    return {url: parsed, verifiedIps: []};
  }

  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (!isPortAllowed(effectivePort, policy.allowedPorts)) {
    throw new SsrfBlockedError(
      'disallowed_port',
      `Port ${effectivePort} is not permitted by SSRF policy`,
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new SsrfBlockedError('invalid_host', 'Missing target hostname');
  }

  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    assertIpAllowedByPolicy(host, policy);
    return {
      url: parsed,
      verifiedIps: [{address: host, family: literalFamily}],
    };
  }

  // Domain filtering
  if (policy.mode === 'whitelist') {
    const domainWhitelisted = policy.domainWhitelist.some((pat) =>
      hostnameMatchesPattern(host, pat),
    );
    if (!domainWhitelisted) {
      throw new SsrfBlockedError(
        'domain_not_whitelisted',
        `Domain ${host} is not in SSRF domain whitelist`,
      );
    }
  } else {
    const domainBlacklisted = policy.domainBlacklist.some((pat) =>
      hostnameMatchesPattern(host, pat),
    );
    if (domainBlacklisted) {
      throw new SsrfBlockedError(
        'domain_blacklisted',
        `Domain ${host} is blacklisted`,
      );
    }
  }

  if (!policy.applyIpFilterForDomain) {
    return {url: parsed, verifiedIps: []};
  }

  const resolved = await dnsLookupAll(host);
  if (resolved.length === 0) {
    throw new SsrfBlockedError(
      'dns_empty',
      `Domain ${host} resolved to zero IP addresses`,
    );
  }

  // Mixed-DNS protection (`ROADMAP.md:358`): if ANY single resolved IP is disallowed, reject the whole domain!
  for (const ans of resolved) {
    assertIpAllowedByPolicy(ans.address, policy);
  }

  return {url: parsed, verifiedIps: [...resolved]};
}

export interface ProtectedFetchOptions {
  readonly optionCenter?: OptionCenter;
  readonly policyOverride?: Partial<SsrfPolicyConfig>;
  readonly dnsLookupAll?: DnsLookupAllFn;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly enforceTrustedRedirects?: boolean;
  readonly transportOverride?: typeof fetch;
  readonly onDialVerifiedIp?: (ip: string, port: number) => void;
}

/**
 * Executes a single direct HTTP/HTTPS hop with **TCP dial-time** IP verification (`ROADMAP.md:358`):
 * resolves every DNS answer at dial time, rejects mixed DNS, validates the chosen IP right before
 * opening the TCP/TLS socket, and pins the socket connection to that verified IP so DNS rebinding
 * between pre-flight and `connect()` is impossible.
 */
async function executeDirectDialHop(params: {
  url: URL;
  init?: RequestInit;
  policy: SsrfPolicyConfig;
  dnsLookupAll: DnsLookupAllFn;
  timeoutMs: number;
  onDialVerifiedIp?: (ip: string, port: number) => void;
}): Promise<Response> {
  const {url, init, policy, dnsLookupAll, timeoutMs, onDialVerifiedIp} = params;
  const isHttps = url.protocol === 'https:';
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const hostname = normalizeHostname(url.hostname);

  // Dial-time lookup: re-resolve & validate ALL answers at the moment of socket creation!
  const dialLookup = (
    lookupHost: string,
    _opts: dns.LookupOptions,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const cleanHost = normalizeHostname(lookupHost);
    const literalFam = net.isIP(cleanHost);
    if (literalFam === 4 || literalFam === 6) {
      try {
        assertIpAllowedByPolicy(cleanHost, policy);
        onDialVerifiedIp?.(cleanHost, port);
        cb(null, [{address: cleanHost, family: literalFam}]);
      } catch (err) {
        cb(err as NodeJS.ErrnoException, '');
      }
      return;
    }

    void dnsLookupAll(cleanHost)
      .then((answers) => {
        if (answers.length === 0) {
          throw new SsrfBlockedError(
            'dns_empty',
            `Dial-time DNS lookup returned 0 IPs for ${cleanHost}`,
          );
        }
        if (policy.applyIpFilterForDomain) {
          for (const ans of answers) {
            assertIpAllowedByPolicy(ans.address, policy);
          }
        }
        const selected = answers[0]!;
        onDialVerifiedIp?.(selected.address, port);
        cb(
          null,
          answers.map((a) => ({address: a.address, family: a.family})),
        );
      })
      .catch((err: unknown) => {
        cb(err as NodeJS.ErrnoException, '');
      });
  };

  const agent = isHttps
    ? new https.Agent({
        keepAlive: false,
        lookup: dialLookup as unknown as typeof dns.lookup,
        servername: net.isIP(hostname) ? undefined : hostname,
      })
    : new http.Agent({
        keepAlive: false,
        lookup: dialLookup as unknown as typeof dns.lookup,
      });

  const headersObj: Record<string, string> = {};
  if (init?.headers) {
    const h = new Headers(init.headers);
    h.forEach((value, key) => {
      headersObj[key] = value;
    });
  }

  let bodyBuffer: Buffer | undefined;
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      bodyBuffer = Buffer.from(init.body, 'utf8');
    } else if (Buffer.isBuffer(init.body)) {
      bodyBuffer = init.body;
    } else if (init.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuffer = Buffer.from(init.body);
    } else {
      bodyBuffer = Buffer.from(String(init.body), 'utf8');
    }
    if (headersObj['content-length'] === undefined) {
      headersObj['content-length'] = String(bodyBuffer.byteLength);
    }
  }

  return new Promise<Response>((resolve, reject) => {
    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: init?.method ?? 'GET',
        headers: headersObj,
        agent,
        timeout: timeoutMs,
        ...(isHttps
          ? {
              createConnection: (_options, oncreate) => {
                const sock = tls.connect(
                  {
                    host: hostname,
                    port,
                    lookup: dialLookup as unknown as typeof dns.lookup,
                    ...(net.isIP(hostname) ? {} : {servername: hostname}),
                  },
                  () => undefined,
                );
                oncreate(null, sock);
                return sock;
              },
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(
            typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk),
          );
        });
        res.on('end', () => {
          agent.destroy();
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) {
                resHeaders.append(k, item);
              }
            } else if (typeof v === 'string') {
              resHeaders.set(k, v);
            }
          }
          const combined = Buffer.concat(chunks);
          const status = res.statusCode ?? 502;
          const nullBodyStatus =
            status === 101 ||
            status === 204 ||
            status === 205 ||
            status === 304;
          resolve(
            new Response(nullBodyStatus ? null : combined, {
              status,
              statusText: res.statusMessage ?? '',
              headers: resHeaders,
            }),
          );
        });
        res.on('error', (err) => {
          agent.destroy();
          reject(err);
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(
        new Error(`SSRF protectedFetch timed out after ${timeoutMs}ms`),
      );
    });
    req.on('error', (err) => {
      agent.destroy();
      reject(err);
    });

    if (init?.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error('Request aborted'));
        return;
      }
      init.signal.addEventListener(
        'abort',
        () => {
          req.destroy(new Error('Request aborted'));
        },
        {once: true},
      );
    }

    if (bodyBuffer && bodyBuffer.byteLength > 0) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

/**
 * SSRF-protected HTTP client (`protectedFetch`, `ROADMAP.md:358`):
 * - Checks scheme, allowed ports (`80/443/8080/8443` + ranges), domain rules, and 15 IPv4 + 10 IPv6
 *   special-purpose ranges before the request, on every redirect, and (for direct connections) at
 *   TCP dial time.
 * - Rejects the entire domain if ANY resolved IP is disallowed (defeating mixed-DNS bypasses).
 * - Behind `HTTP(S)_PROXY`, checks the URL and its DNS answers without custom direct socket pinning.
 */
export async function protectedFetch(
  input: string | URL,
  init?: RequestInit,
  options?: ProtectedFetchOptions,
): Promise<Response> {
  const env = options?.env ?? process.env;
  const basePolicy = resolveSsrfPolicy(options?.optionCenter, env);
  const policy: SsrfPolicyConfig = {
    ...basePolicy,
    ...options?.policyOverride,
  };
  const dnsLookupAll = options?.dnsLookupAll ?? defaultDnsLookupAll;
  const maxRedirects = options?.maxRedirects ?? 5;
  const timeoutMs = options?.timeoutMs ?? 15_000;

  let currentUrl =
    typeof input === 'string' ? new URL(input) : new URL(input.toString());
  let currentInit: RequestInit | undefined = init;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // 1. Pre-flight URL, port, domain, and mixed-DNS verification
    await validateUrlAndResolveIps(currentUrl, policy, dnsLookupAll);

    // 2. Execute single hop without automatic redirects
    let response: Response;
    const behindProxy = hasUpstreamProxyEnv(currentUrl.protocol, env);
    if (options?.transportOverride || behindProxy || !policy.enabled) {
      const fn = options?.transportOverride ?? fetch;
      response = await fn(currentUrl.toString(), {
        ...currentInit,
        redirect: 'manual',
      });
    } else {
      response = await executeDirectDialHop({
        url: currentUrl,
        ...(currentInit !== undefined ? {init: currentInit} : {}),
        policy,
        dnsLookupAll,
        timeoutMs,
        ...(options?.onDialVerifiedIp !== undefined
          ? {onDialVerifiedIp: options.onDialVerifiedIp}
          : {}),
      });
    }

    // 3. Intercept redirects and re-validate every redirect hop!
    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;
    if (!isRedirect || currentInit?.redirect === 'manual') {
      return response;
    }

    const location = response.headers.get('location')?.trim() ?? '';
    if (!location) {
      return response;
    }
    if (hop === maxRedirects) {
      throw new SsrfBlockedError(
        'too_many_redirects',
        `Exceeded maximum SSRF-checked redirects (${maxRedirects})`,
      );
    }

    const nextUrl = new URL(location, currentUrl);
    if (options?.enforceTrustedRedirects) {
      validateTrustedRedirectUrl(nextUrl.toString(), {
        serverAddress: options.optionCenter?.get('ServerAddress') ?? '',
        trustedRedirectDomains: policy.trustedRedirectDomains,
      });
    }

    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) &&
        (currentInit?.method ?? 'GET').toUpperCase() === 'POST')
    ) {
      const nextHeaders = new Headers(currentInit?.headers);
      nextHeaders.delete('content-length');
      nextHeaders.delete('content-type');
      currentInit = {
        ...currentInit,
        method: 'GET',
        body: null,
        headers: nextHeaders,
      };
    }
    currentUrl = nextUrl;
  }

  throw new SsrfBlockedError('too_many_redirects');
}
