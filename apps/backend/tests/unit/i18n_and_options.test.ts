import {describe, expect, it} from 'vitest';

import {logText, setLogLanguage} from '../../framework/i18n/log_text.js';
import {
  resolveBackendLanguage,
  translateBackend,
} from '../../framework/i18n/translator.js';
import {createMessage} from '../../framework/web/envelopes.js';
import {sanitizeRequestUrlForLog} from '../../framework/web/middleware.js';
import {REGISTERED_CONFIG_MODULES} from '../../services/system_service/service/config_modules.js';
import {
  OptionCenter,
  isSensitiveOptionKey,
} from '../../services/system_service/service/option_service.js';

describe('Split i18n contract and server LogText', () => {
  it('resolves backend languages in exact 5-step precedence order', async () => {
    // 1. Loaded user setting wins
    expect(
      await resolveBackendLanguage({
        userSettingLoaded: true,
        userSettingLanguage: 'zhTW',
        acceptLanguage: 'en-US',
        defaultLanguage: 'en',
      }),
    ).toBe('zh-TW');

    // 2. Lazy user loader runs ONLY when userSettingLoaded is false
    let loaderCalls = 0;
    const lazyLoader = (userId: number) => {
      loaderCalls += 1;
      return userId === 42 ? 'zh-CN' : undefined;
    };
    expect(
      await resolveBackendLanguage(
        {userSettingLoaded: false, userId: 42, acceptLanguage: 'en'},
        lazyLoader,
      ),
    ).toBe('zh-CN');
    expect(loaderCalls).toBe(1);

    // When userSettingLoaded is true with empty string, lazy loader is skipped
    expect(
      await resolveBackendLanguage(
        {
          userSettingLoaded: true,
          userSettingLanguage: '',
          userId: 42,
          acceptLanguage: 'zh-HK,zh;q=0.9',
        },
        lazyLoader,
      ),
    ).toBe('zh-TW');
    expect(loaderCalls).toBe(1);

    // 3. Unsupported first Accept-Language tag resolves immediately to 'en' (never DEFAULT_LANGUAGE)
    expect(
      await resolveBackendLanguage({
        acceptLanguage: 'fr-FR,zh-CN;q=0.8',
        defaultLanguage: 'zh-CN',
      }),
    ).toBe('en');

    // 4. Empty or wildcard Accept-Language falls through to DEFAULT_LANGUAGE
    expect(
      await resolveBackendLanguage({
        acceptLanguage: '*',
        defaultLanguage: 'zh-CN',
      }),
    ).toBe('zh-CN');

    expect(
      translateBackend('zh-CN', 'distributor.token_model_forbidden', {
        Model: 'gpt-5',
      }),
    ).toContain('gpt-5');
  });

  it('switches server LogText between English and Chinese by DEFAULT_LANGUAGE', () => {
    setLogLanguage('zh-CN');
    expect(logText('using PostgreSQL as database')).toBe(
      '数据库使用 PostgreSQL',
    );

    setLogLanguage('en');
    expect(logText('using PostgreSQL as database')).toBe(
      'using PostgreSQL as database',
    );
  });

  it('performs single-pass console message interpolation and redacts sensitive URLs', () => {
    const msg = createMessage('Failed: {{error}} ({{code}})', {
      error: '{{code}} literal',
      code: 400,
    });
    expect(msg.rendered).toBe('Failed: {{code}} literal (400)');

    expect(
      sanitizeRequestUrlForLog(
        '/v1beta/models/gemini-2.5-pro?key=AIzaSecret&alt=sse&custom_token=xyz',
      ),
    ).toBe(
      '/v1beta/models/gemini-2.5-pro?key=***masked***&alt=sse&custom_token=***masked***',
    );
    expect(
      sanitizeRequestUrlForLog('/api/oauth/github?code=secret&state=123'),
    ).toBe('/api/oauth/github');
  });
});

describe('Dynamic configuration center modules and sensitive suffix filter', () => {
  it('registers all 27 GlobalConfig modules and filters all 6 sensitive suffixes', () => {
    expect(REGISTERED_CONFIG_MODULES).toHaveLength(27);

    for (const key of [
      'SMTPToken',
      'GitHubClientSecret',
      'TurnstileSiteKey',
      'oidc.client_secret',
      'model_deployment.ionet.api_key',
      'payment_setting.epay_merchant_private_key',
    ]) {
      expect(isSensitiveOptionKey(key)).toBe(true);
    }

    expect(isSensitiveOptionKey('TaskPluginDisabledFactoryKeys')).toBe(false);

    const center = new OptionCenter();
    const visible = center.listVisibleOptions();
    const visibleMap = new Map(visible.map((item) => [item.key, item.value]));

    expect(visibleMap.has('theme.frontend')).toBe(false);
    expect(visibleMap.get('ResendKeyConfigured')).toBe('false');
    expect(visibleMap.has('CompletionRatioMeta')).toBe(true);
    expect(visibleMap.has('billing_setting.billing_mode')).toBe(true);
    expect(visibleMap.has('billing_setting.billing_expr')).toBe(true);

    for (const item of visible) {
      expect(isSensitiveOptionKey(item.key)).toBe(false);
    }
  });
});
