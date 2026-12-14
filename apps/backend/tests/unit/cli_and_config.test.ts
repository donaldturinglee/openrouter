import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';

import {
  parseCliArgs,
  runPluginSubcommand,
} from '../../infrastructure/cli/main.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {
  resolveClientIp,
  resolveTrustedProxies,
} from '../../infrastructure/configuration/trusted_proxies.js';

describe('CLI parser and subcommand dispatch', () => {
  it('parses --port, --log-dir, --version, --help, and create-root flags', () => {
    expect(parseCliArgs(['--help'])).toMatchObject({kind: 'help'});
    expect(parseCliArgs(['--version'], 'v1.2.3')).toEqual({
      kind: 'version',
      version: 'v1.2.3',
    });
    expect(
      parseCliArgs(['--port', '4100', '--log-dir', './custom-logs']),
    ).toEqual({
      kind: 'serve',
      port: 4100,
      logDir: './custom-logs',
    });
    expect(parseCliArgs(['--port=8080', '--log-dir=./var-logs'])).toEqual({
      kind: 'serve',
      port: 8080,
      logDir: './var-logs',
    });
    expect(parseCliArgs(['create-root'])).toEqual({
      kind: 'create-root',
    });
    expect(
      parseCliArgs([
        'create-root',
        '--username',
        'alice',
        '--email=alice@example.com',
      ]),
    ).toEqual({
      kind: 'create-root',
      username: 'alice',
      email: 'alice@example.com',
    });
    expect(parseCliArgs(['create-root', '--help'])).toMatchObject({
      kind: 'help',
    });
    expect(() => parseCliArgs(['create-root', '--password', 'leaked'])).toThrow(
      /--password is not accepted/,
    );
  });

  it('dispatches the reserved plugin subcommand before server flags', async () => {
    const parsed = parseCliArgs(['plugin', 'lint', 'sample.js']);
    expect(parsed).toEqual({
      kind: 'subcommand',
      name: 'plugin',
      args: ['lint', 'sample.js'],
    });

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openrouter-cli-'));
    const pluginPath = path.join(tmpDir, 'demo.js');
    const fixturePath = path.join(tmpDir, 'fixture.json');
    await fs.writeFile(pluginPath, '// demo', 'utf8');
    await fs.writeFile(fixturePath, '{}', 'utf8');

    const out: string[] = [];
    const err: string[] = [];
    const writer = (arr: string[]) => ({
      write: (chunk: string) => {
        arr.push(chunk);
        return true;
      },
    });

    expect(
      runPluginSubcommand(['lint', pluginPath], writer(out), writer(err)),
    ).toBe(0);
    expect(
      runPluginSubcommand(
        ['test', pluginPath, '--fixture', fixturePath],
        writer(out),
        writer(err),
      ),
    ).toBe(0);
    expect(runPluginSubcommand(['unknown'], writer(out), writer(err))).toBe(2);

    await fs.rm(tmpDir, {recursive: true, force: true});
  });
});

describe('Environment configuration and three-state TRUSTED_PROXIES', () => {
  it('assembles PostgreSQL and Valkey connection URLs from POSTGRES_* and VALKEY_* split variables', () => {
    const config = loadAppConfig({
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '5432',
      POSTGRES_USER: 'openrouter',
      POSTGRES_PASSWORD: 'p@ss:word/1',
      POSTGRES_DB: 'openrouter',
      VALKEY_HOST: '127.0.0.1',
      VALKEY_PORT: '6379',
      VALKEY_PASSWORD: 'vk#secret',
      VALKEY_DB: '2',
    });

    expect(config.databaseUrl).toBe(
      'postgres://openrouter:p%40ss%3Aword%2F1@127.0.0.1:5432/openrouter',
    );
    expect(config.valkeyUrl).toBe('redis://:vk%23secret@127.0.0.1:6379/2');

    // Passwordless Valkey and IPv6 host formatting
    const ipv6NoAuth = loadAppConfig({
      POSTGRES_HOST: '::1',
      POSTGRES_USER: 'openrouter',
      POSTGRES_DB: 'openrouter',
      VALKEY_HOST: '::1',
    });
    expect(ipv6NoAuth.databaseUrl).toBe(
      'postgres://openrouter@[::1]:5432/openrouter',
    );
    expect(ipv6NoAuth.valkeyUrl).toBe('redis://[::1]:6379/0');
  });

  it('lets PORT override --port and falls CRYPTO_SECRET back to SESSION_SECRET', () => {
    const config = loadAppConfig(
      {
        PORT: '5050',
        SESSION_SECRET: 'my-session-secret',
        VALKEY_URL: 'redis://127.0.0.1:6379',
      },
      {port: 3000},
    );

    expect(config.port).toBe(5050);
    expect(config.sessionSecret).toBe('my-session-secret');
    expect(config.cryptoSecret).toBe('my-session-secret');
    expect(config.memoryCacheEnabled).toBe(true);
  });

  it('rejects insecure SESSION_SECRET=random_string and invalid coupled cookie origins', () => {
    expect(() => loadAppConfig({SESSION_SECRET: 'random_string'})).toThrow(
      /random_string/,
    );

    expect(() => loadAppConfig({SESSION_COOKIE_SECURE: 'true'})).toThrow(
      /SESSION_COOKIE_SECURE=true requires SESSION_COOKIE_TRUSTED_URL/,
    );

    expect(() =>
      loadAppConfig({
        SESSION_COOKIE_SECURE: 'false',
        SESSION_COOKIE_TRUSTED_URL: 'https://console.example.com',
      }),
    ).toThrow(/SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true/);

    expect(() =>
      loadAppConfig({
        SESSION_COOKIE_SECURE: 'true',
        SESSION_COOKIE_TRUSTED_URL: 'https://*.example.com',
      }),
    ).toThrow(/wildcards are not allowed/);

    const validSecure = loadAppConfig({
      SESSION_COOKIE_SECURE: 'true',
      SESSION_COOKIE_TRUSTED_URL:
        'https://console.example.com:443, https://admin.example.com:8443',
    });
    expect(validSecure.sessionCookieSecure).toBe(true);
    expect(validSecure.sessionCookieTrustedUrls).toEqual([
      'https://console.example.com',
      'https://admin.example.com:8443',
    ]);
  });

  it('enforces the three-state TRUSTED_PROXIES policy', () => {
    // 1. Unset -> defaults to loopback + RFC 1918 + IPv6 ULA with warning
    const defaultPolicy = resolveTrustedProxies(undefined);
    expect(defaultPolicy.mode).toBe('default');
    expect(defaultPolicy.usedDefaults).toBe(true);
    expect(defaultPolicy.warning).toContain(
      'TRUSTED_PROXIES is unset or blank',
    );
    expect(defaultPolicy.isTrusted('127.0.0.1')).toBe(true);
    expect(defaultPolicy.isTrusted('::ffff:127.0.0.1')).toBe(true);
    expect(defaultPolicy.isTrusted('::1')).toBe(true);
    expect(defaultPolicy.isTrusted('10.12.34.56')).toBe(true);
    expect(defaultPolicy.isTrusted('172.20.0.1')).toBe(true);
    expect(defaultPolicy.isTrusted('192.168.1.5')).toBe(true);
    expect(defaultPolicy.isTrusted('fd12:3456::1')).toBe(true);
    expect(defaultPolicy.isTrusted('8.8.8.8')).toBe(false);

    // 2. 'none' -> trusts nothing, forces direct TCP peer IP; mixing 'none' fails
    const nonePolicy = resolveTrustedProxies('none');
    expect(nonePolicy.mode).toBe('none');
    expect(
      resolveClientIp(
        '::ffff:127.0.0.1',
        '203.0.113.9',
        '203.0.113.9',
        nonePolicy,
      ),
    ).toBe('127.0.0.1');

    expect(() => resolveTrustedProxies('127.0.0.1,none')).toThrow(
      /TRUSTED_PROXIES=none must be used alone/,
    );

    // 3. Explicit CIDR list -> resolves right-to-left untrusted client IP; invalid CIDR fails
    const explicit = resolveTrustedProxies('10.0.0.0/8, 192.0.2.10');
    expect(
      resolveClientIp(
        '10.0.0.5',
        '198.51.100.42, 192.0.2.10',
        undefined,
        explicit,
      ),
    ).toBe('198.51.100.42');

    expect(() => resolveTrustedProxies('10.0.0.0/99')).toThrow(
      /invalid TRUSTED_PROXIES/,
    );
    expect(() => resolveTrustedProxies('not-a-cidr')).toThrow(
      /invalid TRUSTED_PROXIES/,
    );
  });
});
