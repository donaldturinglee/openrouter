import {BlockList, isIP} from 'node:net';

/** Default trusted proxy CIDRs used when TRUSTED_PROXIES is unset or blank. */
export const DEFAULT_TRUSTED_PROXY_CIDRS = [
  '127.0.0.0/8',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  'fc00::/7',
] as const;

/** Warning message emitted at startup when TRUSTED_PROXIES falls back to defaults. */
export const DEFAULT_TRUSTED_PROXIES_WARNING =
  'WARNING: TRUSTED_PROXIES is unset or blank; trusting loopback, RFC 1918, and IPv6 ULA proxy addresses for compatibility. Set TRUSTED_PROXIES=none to trust no proxies, or configure explicit proxy IPs/CIDRs to replace these defaults.';

/** Resolved three-state trusted proxy policy. */
export interface TrustedProxiesPolicy {
  readonly mode: 'default' | 'none' | 'explicit';
  readonly usedDefaults: boolean;
  readonly entries: readonly string[];
  readonly warning?: string;
  isTrusted(ip: string): boolean;
}

/** Normalizes an IP address by stripping brackets, zone IDs, and IPv4-mapped IPv6 prefixes. */
export function normalizeIpAddress(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.startsWith('[') && trimmed.includes(']')) {
    trimmed = trimmed.slice(1, trimmed.indexOf(']'));
  }
  const zoneIndex = trimmed.indexOf('%');
  if (zoneIndex !== -1) {
    trimmed = trimmed.slice(0, zoneIndex);
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const mappedV4 = trimmed.slice(7);
    if (isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }
  return trimmed;
}

function addEntryToBlockList(blockList: BlockList, rawEntry: string): void {
  const slashIndex = rawEntry.indexOf('/');
  if (slashIndex === -1) {
    const normalized = normalizeIpAddress(rawEntry);
    const family = isIP(normalized);
    if (family === 4) {
      blockList.addAddress(normalized, 'ipv4');
      return;
    }
    if (family === 6) {
      blockList.addAddress(normalized, 'ipv6');
      return;
    }
    throw new Error(`invalid IP address "${rawEntry}"`);
  }

  const addressPart = normalizeIpAddress(rawEntry.slice(0, slashIndex));
  const prefixPart = rawEntry.slice(slashIndex + 1).trim();
  if (!/^\d+$/.test(prefixPart)) {
    throw new Error(`invalid CIDR prefix in "${rawEntry}"`);
  }
  const prefix = Number(prefixPart);
  const family = isIP(addressPart);
  if (family === 4) {
    if (prefix < 0 || prefix > 32) {
      throw new Error(`IPv4 CIDR prefix out of range in "${rawEntry}"`);
    }
    blockList.addSubnet(addressPart, prefix, 'ipv4');
    return;
  }
  if (family === 6) {
    if (prefix < 0 || prefix > 128) {
      throw new Error(`IPv6 CIDR prefix out of range in "${rawEntry}"`);
    }
    blockList.addSubnet(addressPart, prefix, 'ipv6');
    return;
  }
  throw new Error(`invalid CIDR network "${rawEntry}"`);
}

function buildMatcher(entries: readonly string[]): (ip: string) => boolean {
  const blockList = new BlockList();
  for (const entry of entries) {
    addEntryToBlockList(blockList, entry);
  }
  return (ip: string): boolean => {
    const normalized = normalizeIpAddress(ip);
    const family = isIP(normalized);
    if (family === 4) {
      return blockList.check(normalized, 'ipv4');
    }
    if (family === 6) {
      return blockList.check(normalized, 'ipv6');
    }
    return false;
  };
}

/**
 * Resolves the three-state TRUSTED_PROXIES environment value.
 * Throws an Error when 'none' is mixed with other entries or when an explicit CIDR list is invalid.
 */
export function resolveTrustedProxies(
  rawValue: string | undefined,
): TrustedProxiesPolicy {
  const trimmed = (rawValue ?? '').trim();
  if (trimmed === '') {
    const isTrusted = buildMatcher(DEFAULT_TRUSTED_PROXY_CIDRS);
    return {
      mode: 'default',
      usedDefaults: true,
      entries: DEFAULT_TRUSTED_PROXY_CIDRS,
      warning: DEFAULT_TRUSTED_PROXIES_WARNING,
      isTrusted,
    };
  }

  if (trimmed.toLowerCase() === 'none') {
    return {
      mode: 'none',
      usedDefaults: false,
      entries: [],
      isTrusted: () => false,
    };
  }

  const parts = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    throw new Error('TRUSTED_PROXIES does not contain an IP address or CIDR');
  }

  if (parts.some((part) => part.toLowerCase() === 'none')) {
    throw new Error('TRUSTED_PROXIES=none must be used alone');
  }

  try {
    const isTrusted = buildMatcher(parts);
    return {
      mode: 'explicit',
      usedDefaults: false,
      entries: parts,
      isTrusted,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid TRUSTED_PROXIES: ${message}`, {cause: error});
  }
}

/**
 * Resolves the effective client IP address according to the configured trusted proxy policy.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  xForwardedFor: string | readonly string[] | undefined,
  xRealIp: string | readonly string[] | undefined,
  policy: TrustedProxiesPolicy,
): string {
  const peerIp = normalizeIpAddress(remoteAddress ?? '');
  if (!peerIp || policy.mode === 'none' || !policy.isTrusted(peerIp)) {
    return peerIp;
  }

  const rawForwarded =
    typeof xForwardedFor === 'string'
      ? xForwardedFor
      : xForwardedFor
        ? xForwardedFor.join(',')
        : '';
  if (rawForwarded.trim() !== '') {
    const chain = rawForwarded
      .split(',')
      .map((entry) => normalizeIpAddress(entry))
      .filter((entry) => isIP(entry) !== 0);
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i];
      if (!policy.isTrusted(candidate)) {
        return candidate;
      }
    }
    if (chain.length > 0) {
      return chain[0];
    }
  }

  const rawRealIp = Array.isArray(xRealIp) ? xRealIp[0] : xRealIp;
  if (rawRealIp) {
    const normalizedReal = normalizeIpAddress(rawRealIp);
    if (isIP(normalizedReal) !== 0) {
      return normalizedReal;
    }
  }

  return peerIp;
}
