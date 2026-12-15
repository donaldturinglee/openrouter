import * as http from 'node:http';
import type {AddressInfo} from 'node:net';
import {describe, expect, it} from 'vitest';

import {
  SPECIAL_PURPOSE_IPV4_CIDRS,
  SPECIAL_PURPOSE_IPV6_CIDRS,
  SsrfBlockedError,
  isPortAllowed,
  isSpecialPurposeOrPrivateIp,
  protectedFetch,
  validateTrustedRedirectUrl,
  type DnsLookupAllFn,
} from '../../framework/security/ssrf_protection.js';
import {
  ChannelType,
  type ChannelRow,
} from '../../services/channel_service/domain/channel.js';
import {
  CHANNEL_NON_SENSITIVE_FIELDS,
  CHANNEL_OPERATIONAL_FIELDS,
  CHANNEL_READONLY_FIELDS,
  CHANNEL_SENSITIVE_FIELDS,
  STATIC_PAT_RESOURCES,
  channelHasSensitiveChanges,
  generatePersonalAccessToken,
  isValidPatSyntax,
} from '../../services/user_service/service/authz_pat_service.js';
import {
  ALL_SECURITY_VERIFICATION_SCOPES,
  generateTotpCodeForStep,
  verifyTotpCode,
} from '../../services/user_service/service/mfa_passkey_verify_service.js';
import {evaluateOauthAccessPolicy} from '../../services/user_service/service/oauth_federation_service.js';

describe('Phase 8 unit: dial-time SSRF protection, 4-bucket channel classifier, 22 verify scopes, PAT format, and 12-operator AccessPolicy', () => {
  it('enforces all 15 IPv4 and 10 IPv6 special-purpose CIDRs, mixed-DNS rejection, port ranges, TRUSTED_REDIRECT_DOMAINS, and TCP dial-time blocking', async () => {
    expect(SPECIAL_PURPOSE_IPV4_CIDRS).toHaveLength(15);
    expect(SPECIAL_PURPOSE_IPV6_CIDRS).toHaveLength(10);

    // Special-purpose & private IP checks (including IPv4-mapped IPv6 unwrap)
    expect(isSpecialPurposeOrPrivateIp('127.0.0.1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('10.24.0.5')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('100.64.1.1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('169.254.169.254')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('172.20.0.1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('192.168.1.1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('::1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('fe80::1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('fc00::1234')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('::ffff:169.254.169.254')).toBe(true);
    expect(isSpecialPurposeOrPrivateIp('93.184.216.34')).toBe(false);
    expect(isSpecialPurposeOrPrivateIp('::ffff:93.184.216.34')).toBe(false);

    // Port & port-range checks
    expect(isPortAllowed(443, ['80', '443', '8080', '8443'])).toBe(true);
    expect(isPortAllowed(6379, ['80', '443', '8080', '8443'])).toBe(false);
    expect(isPortAllowed(9005, ['80', '9000-9010'])).toBe(true);
    expect(isPortAllowed(9011, ['80', '9000-9010'])).toBe(false);

    // Mixed DNS (`[public, private]`) MUST reject the entire domain!
    const mixedDns: DnsLookupAllFn = async () => [
      {address: '93.184.216.34', family: 4},
      {address: '10.0.0.8', family: 4},
    ];
    await expect(
      protectedFetch('https://mixed.example.org/data', undefined, {
        dnsLookupAll: mixedDns,
        transportOverride: async () => new Response('should never run'),
      }),
    ).rejects.toThrow(SsrfBlockedError);

    // Dial-time DNS rebinding defense against a REAL local TCP server on `127.0.0.1`!
    const localSrv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('secret-internal-metadata');
    });
    await new Promise<void>((resolve) =>
      localSrv.listen(0, '127.0.0.1', () => resolve()),
    );
    const localPort = (localSrv.address() as AddressInfo).port;

    try {
      let lookupCall = 0;
      // Pre-flight lookup #1 returns public IP `93.184.216.34`; dial-time lookup #2 rebinds to `127.0.0.1`!
      const rebindingDns: DnsLookupAllFn = async () => {
        lookupCall += 1;
        if (lookupCall === 1) {
          return [{address: '93.184.216.34', family: 4}];
        }
        return [{address: '127.0.0.1', family: 4}];
      };

      await expect(
        protectedFetch(`http://rebind.attacker.test:${localPort}/`, undefined, {
          dnsLookupAll: rebindingDns,
          policyOverride: {allowedPorts: [String(localPort)]},
          env: {}, // Direct connection (no proxy) -> enforces TCP dial-time check!
        }),
      ).rejects.toThrow(/blocked|private_or_special_ip/i);
      expect(lookupCall).toBeGreaterThanOrEqual(2);
    } finally {
      await new Promise<void>((resolve) => localSrv.close(() => resolve()));
    }

    // TRUSTED_REDIRECT_DOMAINS validation
    expect(
      validateTrustedRedirectUrl('https://sub.trusted.io/cb', {
        serverAddress: 'https://console.openrouter.test',
        trustedRedirectDomains: ['*.trusted.io'],
      }).hostname,
    ).toBe('sub.trusted.io');
    expect(() =>
      validateTrustedRedirectUrl('https://evil.org/cb', {
        serverAddress: 'https://console.openrouter.test',
        trustedRedirectDomains: ['*.trusted.io'],
      }),
    ).toThrow(SsrfBlockedError);
  });

  it('verifies the 4-bucket channelHasSensitiveChanges classifier (10 sensitive, 13 non-sensitive, 1 operational, 7 stripped read-only, unknown fails closed)', () => {
    expect(CHANNEL_READONLY_FIELDS).toHaveLength(7);
    expect(CHANNEL_OPERATIONAL_FIELDS).toHaveLength(1);
    expect(CHANNEL_SENSITIVE_FIELDS).toHaveLength(10);
    expect(CHANNEL_NON_SENSITIVE_FIELDS).toHaveLength(13);
    expect(STATIC_PAT_RESOURCES).toHaveLength(11);
    expect(
      STATIC_PAT_RESOURCES.some(({resource}) =>
        resource.startsWith('subscription'),
      ),
    ).toBe(false);
    expect(STATIC_PAT_RESOURCES.map(({resource}) => resource)).not.toContain(
      'topup_admin',
    );
    expect(STATIC_PAT_RESOURCES.map(({resource}) => resource)).not.toContain(
      'redemption',
    );
    expect(ALL_SECURITY_VERIFICATION_SCOPES).toHaveLength(22);

    const existingRow = {
      id: 9,
      type: ChannelType.OpenAI,
      key: 'sk-existing-secret',
      openaiOrganization: '',
      testModel: 'gpt-4o',
      status: 1,
      name: 'Primary',
      weight: 1,
      createdTime: 100,
      testTime: 100,
      responseTime: 50,
      baseUrl: 'https://api.openai.com',
      other: '',
      balance: 99,
      balanceUpdatedTime: 100,
      models: 'gpt-4o',
      usedQuota: 500,
      modelMapping: '',
      statusCodeMapping: '',
      priority: 0,
      autoBan: 1,
      otherInfo: '',
      tag: '',
      setting: '',
      paramOverride: '',
      headerOverride: '',
      remark: '',
      channelInfo: {
        is_multi_key: false,
        multi_key_size: 0,
        multi_key_status_list: null,
        multi_key_disabled_reason: null,
        multi_key_disabled_time: null,
        multi_key_polling_index: 0,
        multi_key_mode: '',
      },
      settings: '',
    } satisfies ChannelRow;

    // Non-sensitive + read-only fields + empty `key: ""` -> `hasSensitiveChanges: false`, read-only stripped!
    const nonSens = channelHasSensitiveChanges(
      {
        id: 999,
        used_quota: 999999,
        balance: 9999,
        name: 'Renamed Channel',
        priority: 10,
        key: '',
        base_url: 'https://api.openai.com', // unchanged!
      },
      existingRow,
    );
    expect(nonSens.hasSensitiveChanges).toBe(false);
    expect(nonSens.hasNonSensitiveChanges).toBe(true);
    expect(nonSens.strippedPayload.id).toBeUndefined();
    expect(nonSens.strippedPayload.used_quota).toBeUndefined();
    expect(nonSens.strippedPayload.balance).toBeUndefined();

    // Unknown field MUST fail closed to `hasSensitiveChanges: true` (`channel:sensitive_write`)!
    const unknownField = channelHasSensitiveChanges(
      {
        name: 'Safe Name',
        future_unclassified_field: 'surprise',
      },
      existingRow,
    );
    expect(unknownField.hasSensitiveChanges).toBe(true);
    expect(unknownField.sensitiveReasons).toContain(
      'unknown_field:future_unclassified_field',
    );
  });

  it('evaluates recursive 12-operator AND/OR AccessPolicy, nap_ PAT format, and RFC 6238 TOTP replay fence', () => {
    const pat = generatePersonalAccessToken();
    expect(pat.plaintext.startsWith('nap_')).toBe(true);
    expect(pat.plaintext).toHaveLength(4 + 43);
    expect(isValidPatSyntax(pat.plaintext)).toBe(true);
    expect(pat.tokenHash).toHaveLength(64);
    expect(pat.tokenHint).toHaveLength(4);

    // TOTP verification & replay rejection on same step
    const secret = 'JBSWY3DPEHPK3PXP';
    const nowSec = 1_750_000_000;
    const step = Math.floor(nowSec / 30);
    const code = generateTotpCodeForStep(secret, step);
    const firstTry = verifyTotpCode({
      base32Secret: secret,
      code,
      nowSeconds: nowSec,
      lastUsedStep: -1,
    });
    expect(firstTry.valid).toBe(true);
    const replayTry = verifyTotpCode({
      base32Secret: secret,
      code,
      nowSeconds: nowSec,
      lastUsedStep: firstTry.matchedStep,
    });
    expect(replayTry.valid).toBe(false);

    // Recursive AND/OR AccessPolicy across 12+ operators
    const claims = {
      email: 'alice@corp.example.com',
      email_verified: true,
      trust_level: 3,
      score: 95,
      dept: 'security-eng',
      roles: ['staff', 'sre'],
      banned_tag: '',
    };
    const policy = {
      and: [
        {field: 'email_verified', op: 'eq', value: true},
        {field: 'dept', op: 'neq', value: 'contractor'},
        {field: 'trust_level', op: 'gte', value: 2},
        {field: 'trust_level', op: 'gt', value: 2},
        {field: 'score', op: 'lte', value: 100},
        {field: 'score', op: 'lt', value: 100},
        {field: 'roles', op: 'in', value: ['sre', 'root']},
        {field: 'roles', op: 'not_in', value: ['suspended']},
        {field: 'email', op: 'contains', value: '@corp.'},
        {field: 'email', op: 'starts_with', value: 'alice@'},
        {field: 'email', op: 'ends_with', value: 'example.com'},
        {field: 'dept', op: 'regex', value: '^security-[a-z]+$'},
        {
          or: [
            {field: 'trust_level', op: 'eq', value: 99},
            {field: 'email', op: 'exists', value: true},
          ],
        },
      ],
    } as const;

    expect(evaluateOauthAccessPolicy(JSON.stringify(policy), claims)).toBe(
      true,
    );
    expect(
      evaluateOauthAccessPolicy(JSON.stringify(policy), {
        ...claims,
        trust_level: 1,
      }),
    ).toBe(false);
  });
});
