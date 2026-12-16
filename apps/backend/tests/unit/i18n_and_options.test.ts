import {describe, expect, it} from 'vitest';

import {BACKEND_LOCALES} from '../../framework/i18n/locales.js';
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

describe('Split i18n contract', () => {
  it('keeps backend translations and placeholder counts in sync', () => {
    const en = BACKEND_LOCALES['en-US'];
    const zh = BACKEND_LOCALES['zh-CN'];
    const placeholders = (text: string) =>
      (text.match(/\{\{\.\w+\}\}/g) ?? []).sort();
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const [key, original] of Object.entries(en)) {
      const translated = zh[key];
      expect(translated?.trim(), key).toBeTruthy();
      expect(placeholders(translated), key).toEqual(placeholders(original));
    }
  });

  it('resolves backend languages in exact 4-step precedence order', async () => {
    // 1. Loaded user setting wins
    expect(
      await resolveBackendLanguage({
        userSettingLoaded: true,
        userSettingLanguage: 'zh-CN',
        acceptLanguage: 'en-US',
      }),
    ).toBe('zh-CN');

    // 2. Lazy user loader runs ONLY when userSettingLoaded is false
    let loaderCalls = 0;
    const lazyLoader = (userId: number) => {
      loaderCalls += 1;
      return userId === 42 ? 'zh-CN' : undefined;
    };
    expect(
      await resolveBackendLanguage(
        {userSettingLoaded: false, userId: 42, acceptLanguage: 'en-US'},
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
          acceptLanguage: 'zh-CN,zh;q=0.9',
        },
        lazyLoader,
      ),
    ).toBe('zh-CN');
    expect(loaderCalls).toBe(1);

    // 3. Unsupported first Accept-Language tag resolves immediately to 'en-US'
    expect(
      await resolveBackendLanguage({
        acceptLanguage: 'fr-FR,zh-CN;q=0.8',
      }),
    ).toBe('en-US');

    // 4. Empty or wildcard Accept-Language falls back to 'en-US'
    expect(
      await resolveBackendLanguage({
        acceptLanguage: '*',
      }),
    ).toBe('en-US');

    expect(
      translateBackend('zh-CN', 'distributor.token_model_forbidden', {
        Model: 'gpt-5',
      }),
    ).toContain('gpt-5');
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
  it('registers all 21 GlobalConfig modules and filters all 6 sensitive suffixes', () => {
    expect(REGISTERED_CONFIG_MODULES).toHaveLength(21);
    expect(REGISTERED_CONFIG_MODULES).not.toContain('task_pricing_setting');
    expect(REGISTERED_CONFIG_MODULES).not.toContain('checkin_setting');
    expect(REGISTERED_CONFIG_MODULES).not.toContain('quota_setting');
    expect(REGISTERED_CONFIG_MODULES).not.toContain('payment_setting');

    for (const key of [
      'SMTPToken',
      'GitHubClientSecret',
      'TurnstileSiteKey',
      'oidc.client_secret',
      'provider.api_key',
      'provider.private_key',
    ]) {
      expect(isSensitiveOptionKey(key)).toBe(true);
    }

    const center = new OptionCenter();
    const visible = center.listVisibleOptions();
    const visibleMap = new Map(visible.map((item) => [item.key, item.value]));

    expect(visibleMap.has('TaskPluginEnabled')).toBe(false);
    expect(visibleMap.has('TaskPluginMarketplaceSources')).toBe(false);
    expect(visibleMap.has('TaskPluginDisabledFactoryKeys')).toBe(false);
    expect(visibleMap.has('billing_setting.plugin_billing_expr')).toBe(false);
    expect(visibleMap.has('billing_setting.task_billing_expr')).toBe(true);
    expect(visibleMap.has('theme.frontend')).toBe(false);
    expect(visibleMap.get('ResendKeyConfigured')).toBe('false');
    expect(visibleMap.has('InputPrice')).toBe(true);
    expect(visibleMap.has('CompletionRatioMeta')).toBe(false);
    expect(visibleMap.has('ModelRatio')).toBe(false);
    expect(visibleMap.has('ExposeRatioEnabled')).toBe(false);
    expect(visibleMap.has('OutputPrice')).toBe(true);
    expect(visibleMap.has('billing_setting.billing_mode')).toBe(true);
    expect(visibleMap.has('billing_setting.billing_expr')).toBe(true);

    for (const item of visible) {
      expect(isSensitiveOptionKey(item.key)).toBe(false);
    }
  });
});
