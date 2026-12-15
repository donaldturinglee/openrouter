import {z} from 'zod';

import {isValidHttpUrl} from '../../../framework/validation/http_status_ranges.js';

export const DEFAULT_SYSTEM_NAME = 'OpenRouter';

/** Names of all 27 registered configuration modules in `new-api`'s `setting/config.GlobalConfig`. */
export const REGISTERED_CONFIG_MODULES = [
  'billing_setting',
  'console_setting',
  'claude',
  'gemini',
  'global',
  'grok',
  'channel_affinity_setting',
  'checkin_setting',
  'general_setting',
  'log_setting',
  'monitor_setting',
  'payment_setting',
  'quota_setting',
  'system_task_setting',
  'token_setting',
  'tool_price_setting',
  'performance_setting',
  'perf_metrics_setting',
  'group_ratio_setting',
  'request_plugin_setting',
  'discord',
  'fetch_setting',
  'legal',
  'oidc',
  'passkey',
  'telegram',
  'task_pricing_setting',
] as const;

/** A registered `<module>` prefix in `GlobalConfig`. */
export type ConfigModuleName = (typeof REGISTERED_CONFIG_MODULES)[number];

/** Descriptor for a single `<module>.<field>` configuration entry. */
export interface ConfigFieldSpec {
  readonly module: ConfigModuleName;
  readonly field: string;
  readonly defaultValue: string;
  validate(rawStringValue: string): string | undefined;
}

const boolStringValidator = (raw: string): string | undefined => {
  return raw === 'true' || raw === 'false'
    ? undefined
    : 'Must be "true" or "false"';
};

const intValidator = (opts?: {
  min?: number;
  max?: number;
  customError?: string;
}) => {
  return (raw: string): string | undefined => {
    if (!/^-?\d+$/.test(raw.trim())) {
      return opts?.customError ?? 'Must be a valid integer';
    }
    const val = Number(raw.trim());
    if (!Number.isSafeInteger(val)) {
      return opts?.customError ?? 'Integer out of range';
    }
    if (opts?.min !== undefined && val < opts.min) {
      return opts?.customError ?? `Must be at least ${opts.min}`;
    }
    if (opts?.max !== undefined && val > opts.max) {
      return opts?.customError ?? `Must be at most ${opts.max}`;
    }
    return undefined;
  };
};

const floatValidator = (opts?: {min?: number; positiveOnly?: boolean}) => {
  return (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (trimmed === '') {
      return 'Must be a valid finite number';
    }
    const val = Number(trimmed);
    if (!Number.isFinite(val)) {
      return 'Must be a valid finite number';
    }
    if (opts?.positiveOnly && val <= 0) {
      return 'Must be greater than 0';
    }
    if (opts?.min !== undefined && val < opts.min) {
      return `Must be at least ${opts.min}`;
    }
    return undefined;
  };
};

const anyStringValidator = (): string | undefined => undefined;

function jsonValidator<T>(schema: z.ZodType<T>, errorLabel?: string) {
  return (raw: string): string | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return errorLabel ?? 'Must be valid JSON';
    }
    const res = schema.safeParse(parsed);
    if (!res.success) {
      return errorLabel ?? res.error.issues[0]?.message ?? 'Invalid JSON value';
    }
    return undefined;
  };
}

function optionalJsonValidator<T>(schema: z.ZodType<T>, errorLabel?: string) {
  const inner = jsonValidator(schema, errorLabel);
  return (raw: string): string | undefined => {
    if (raw.trim() === '') {
      return undefined;
    }
    return inner(raw);
  };
}

const ALLOWED_API_INFO_COLORS = new Set([
  'blue',
  'green',
  'cyan',
  'purple',
  'pink',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'light-green',
  'teal',
  'light-blue',
  'indigo',
  'violet',
  'grey',
  'slate',
]);

function hasDangerousMarkup(text: string): boolean {
  return /<script|<iframe|javascript:|onload=|onerror=|onclick=/i.test(text);
}

const apiInfoEntrySchema = z.object({
  url: z
    .string()
    .max(500)
    .refine((v) => isValidHttpUrl(v), 'url must be a valid http/https URL'),
  route: z
    .string()
    .min(1)
    .max(100)
    .refine((v) => !hasDangerousMarkup(v), 'route contains unsafe markup'),
  description: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (v) => !hasDangerousMarkup(v),
      'description contains unsafe markup',
    ),
  color: z
    .string()
    .refine((v) => ALLOWED_API_INFO_COLORS.has(v), 'unsupported badge color'),
});

const uptimeKumaEntrySchema = z.object({
  categoryName: z
    .string()
    .min(1)
    .max(50)
    .refine((v) => !hasDangerousMarkup(v)),
  url: z
    .string()
    .max(500)
    .refine((v) => isValidHttpUrl(v)),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/),
  description: z
    .string()
    .max(200)
    .refine((v) => !hasDangerousMarkup(v))
    .optional(),
});

const announcementEntrySchema = z.object({
  content: z.string().min(1).max(500),
  publishDate: z.string().min(1),
  type: z
    .enum(['default', 'ongoing', 'success', 'warning', 'error'])
    .optional(),
  extra: z.string().max(100).optional(),
});

const faqEntrySchema = z.object({
  question: z.string().min(1).max(200),
  answer: z.string().min(1).max(1000),
});

const GEMINI_HARM_THRESHOLDS = new Set([
  '',
  'OFF',
  'BLOCK_NONE',
  'BLOCK_ONLY_HIGH',
  'BLOCK_MEDIUM_AND_ABOVE',
  'BLOCK_LOW_AND_ABOVE',
  'HARM_BLOCK_THRESHOLD_UNSPECIFIED',
]);

const DEFAULT_AFFINITY_RULES_JSON = JSON.stringify([
  {
    name: 'codex cli trace',
    model_regex: '^gpt-.*$',
    path_regex: '^/v1/responses$',
    key_source: 'gjson',
    key_path: 'prompt_cache_key',
    skip_retry_on_failure: true,
    include_using_group: true,
    include_rule_name: true,
  },
  {
    name: 'claude cli trace',
    model_regex: '^claude-.*$',
    path_regex: '^/v1/messages$',
    key_source: 'gjson',
    key_path: 'metadata.user_id',
    skip_retry_on_failure: true,
    include_using_group: true,
    include_rule_name: true,
  },
]);

const ALL_FIELD_SPECS: readonly ConfigFieldSpec[] = [
  // 1. billing_setting
  {
    module: 'billing_setting',
    field: 'billing_mode',
    defaultValue: '{}',
    validate: jsonValidator(
      z.record(z.string(), z.enum(['ratio', 'tiered_expr'])),
    ),
  },
  {
    module: 'billing_setting',
    field: 'billing_expr',
    defaultValue: '{}',
    validate: jsonValidator(z.record(z.string(), z.string())),
  },
  {
    module: 'billing_setting',
    field: 'plugin_billing_expr',
    defaultValue: '{}',
    validate: jsonValidator(
      z.record(z.string(), z.string()).refine(
        (record) =>
          Object.keys(record).every((key) => {
            const parts = key.split('::');
            return (
              parts.length === 2 &&
              /^[a-z0-9][a-z0-9_-]*$/.test(parts[0] ?? '') &&
              (parts[1] ?? '').length > 0
            );
          }),
        'plugin_billing_expr keys must use "<pluginKey>::<model>" format',
      ),
    ),
  },

  // 2. console_setting
  {
    module: 'console_setting',
    field: 'api_info',
    defaultValue: '',
    validate: optionalJsonValidator(z.array(apiInfoEntrySchema).max(50)),
  },
  {
    module: 'console_setting',
    field: 'uptime_kuma_groups',
    defaultValue: '',
    validate: optionalJsonValidator(
      z
        .array(uptimeKumaEntrySchema)
        .max(20)
        .refine((items) => {
          const names = new Set(items.map((i) => i.categoryName));
          return names.size === items.length;
        }, 'Duplicate categoryName in uptime_kuma_groups'),
    ),
  },
  {
    module: 'console_setting',
    field: 'announcements',
    defaultValue: '',
    validate: optionalJsonValidator(z.array(announcementEntrySchema).max(100)),
  },
  {
    module: 'console_setting',
    field: 'faq',
    defaultValue: '',
    validate: optionalJsonValidator(z.array(faqEntrySchema).max(100)),
  },
  {
    module: 'console_setting',
    field: 'api_info_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'console_setting',
    field: 'uptime_kuma_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'console_setting',
    field: 'announcements_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'console_setting',
    field: 'faq_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },

  // 3. claude
  {
    module: 'claude',
    field: 'model_headers_settings',
    defaultValue: '{}',
    validate: jsonValidator(
      z.record(z.string(), z.record(z.string(), z.array(z.string()))),
    ),
  },
  {
    module: 'claude',
    field: 'default_max_tokens',
    defaultValue: '{"default":8192}',
    validate: jsonValidator(z.record(z.string(), z.number().int().min(0))),
  },
  {
    module: 'claude',
    field: 'thinking_adapter_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'claude',
    field: 'thinking_adapter_budget_tokens_percentage',
    defaultValue: '0.8',
    validate: floatValidator({min: 0}),
  },

  // 4. gemini
  {
    module: 'gemini',
    field: 'safety_settings',
    defaultValue: '{"default":"OFF"}',
    validate: jsonValidator(
      z
        .record(z.string(), z.string())
        .refine((map) =>
          Object.values(map).every((val) => GEMINI_HARM_THRESHOLDS.has(val)),
        ),
    ),
  },
  {
    module: 'gemini',
    field: 'version_settings',
    defaultValue: '{"default":"v1beta","gemini-1.0-pro":"v1"}',
    validate: jsonValidator(z.record(z.string(), z.string())),
  },
  {
    module: 'gemini',
    field: 'supported_imagine_models',
    defaultValue: JSON.stringify([
      'gemini-2.0-flash-exp-image-generation',
      'gemini-2.0-flash-exp',
      'gemini-3-pro-image-preview',
      'gemini-3-pro-image',
      'gemini-2.5-flash-image',
      'gemini-3.1-flash-image',
      'gemini-3.1-flash-image-preview',
    ]),
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'gemini',
    field: 'thinking_adapter_enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'gemini',
    field: 'thinking_adapter_budget_tokens_percentage',
    defaultValue: '0.6',
    validate: floatValidator({min: 0}),
  },
  {
    module: 'gemini',
    field: 'function_call_thought_signature_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'gemini',
    field: 'remove_function_response_id_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },

  // 5. global
  {
    module: 'global',
    field: 'pass_through_request_enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'global',
    field: 'disable_store',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'global',
    field: 'thinking_model_blacklist',
    defaultValue: '["moonshotai/kimi-k2-thinking","kimi-k2-thinking"]',
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'global',
    field: 'effort_tail_model_ids',
    defaultValue: JSON.stringify([
      'gpt-5.1-codex-max',
      'qwen-image-edit-max',
      'qwen-max',
      'stable-diffusion-3-medium',
      'yi-medium',
    ]),
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'global',
    field: 'chat_completions_to_responses_policy',
    defaultValue: '{"enabled":false,"all_channels":true}',
    validate: jsonValidator(
      z.object({
        enabled: z.boolean(),
        all_channels: z.boolean().optional(),
        channel_ids: z.array(z.number().int()).optional(),
        channel_types: z.array(z.number().int()).optional(),
        model_patterns: z.array(z.string()).optional(),
      }),
    ),
  },

  // 6. grok
  {
    module: 'grok',
    field: 'violation_deduction_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'grok',
    field: 'violation_deduction_amount',
    defaultValue: '0.05',
    validate: floatValidator({min: 0}),
  },

  // 7. channel_affinity_setting
  {
    module: 'channel_affinity_setting',
    field: 'enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'channel_affinity_setting',
    field: 'session_mode',
    defaultValue: '',
    validate: (raw) =>
      ['', 'off', 'prefer', 'strict', 'inherit'].includes(raw)
        ? undefined
        : 'Invalid channel affinity session_mode',
  },
  {
    module: 'channel_affinity_setting',
    field: 'switch_on_success',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'channel_affinity_setting',
    field: 'keep_on_channel_disabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'channel_affinity_setting',
    field: 'max_entries',
    defaultValue: '100000',
    validate: intValidator({min: 1}),
  },
  {
    module: 'channel_affinity_setting',
    field: 'default_ttl_seconds',
    defaultValue: '3600',
    validate: intValidator({min: 1}),
  },
  {
    module: 'channel_affinity_setting',
    field: 'rules',
    defaultValue: DEFAULT_AFFINITY_RULES_JSON,
    validate: jsonValidator(z.array(z.record(z.string(), z.unknown()))),
  },

  // 8. checkin_setting
  {
    module: 'checkin_setting',
    field: 'enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'checkin_setting',
    field: 'min_quota',
    defaultValue: '1000',
    validate: intValidator({min: 0}),
  },
  {
    module: 'checkin_setting',
    field: 'max_quota',
    defaultValue: '10000',
    validate: intValidator({min: 0}),
  },

  // 9. general_setting
  {
    module: 'general_setting',
    field: 'docs_link',
    defaultValue: 'https://docs.newapi.pro',
    validate: anyStringValidator,
  },
  {
    module: 'general_setting',
    field: 'ping_interval_enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'general_setting',
    field: 'ping_interval_seconds',
    defaultValue: '60',
    validate: intValidator({min: 1}),
  },
  {
    module: 'general_setting',
    field: 'quota_display_type',
    defaultValue: 'USD',
    validate: (raw) =>
      ['USD', 'CNY', 'TOKENS', 'CUSTOM'].includes(raw)
        ? undefined
        : 'quota_display_type must be USD, CNY, TOKENS, or CUSTOM',
  },
  {
    module: 'general_setting',
    field: 'custom_currency_symbol',
    defaultValue: '¤',
    validate: anyStringValidator,
  },
  {
    module: 'general_setting',
    field: 'custom_currency_exchange_rate',
    defaultValue: '1',
    validate: floatValidator({positiveOnly: true}),
  },

  // 10. log_setting
  {
    module: 'log_setting',
    field: 'user_export_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'log_setting',
    field: 'max_range_days',
    defaultValue: '365',
    validate: intValidator({
      min: 1,
      customError: 'The longest log time range must be at least 1 day',
    }),
  },

  // 11. monitor_setting
  {
    module: 'monitor_setting',
    field: 'auto_test_channel_enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'monitor_setting',
    field: 'auto_test_channel_minutes',
    defaultValue: '10',
    validate: floatValidator({positiveOnly: true}),
  },
  {
    module: 'monitor_setting',
    field: 'channel_test_mode',
    defaultValue: 'scheduled_all',
    validate: (raw) =>
      ['scheduled_all', 'auto_ban_only', 'passive_recovery'].includes(raw)
        ? undefined
        : 'Invalid channel_test_mode',
  },
  {
    module: 'monitor_setting',
    field: 'channel_test_concurrency',
    defaultValue: '1',
    validate: intValidator({
      min: 1,
      max: 32,
      customError: 'channel test concurrency must be between 1 and 32',
    }),
  },

  // 12. payment_setting
  {
    module: 'payment_setting',
    field: 'amount_options',
    defaultValue: '[10,20,50,100,200,500]',
    validate: jsonValidator(z.array(z.number().int().positive())),
  },
  {
    module: 'payment_setting',
    field: 'amount_discount',
    defaultValue: '{}',
    validate: jsonValidator(z.record(z.string(), z.number().positive())),
  },
  {
    module: 'payment_setting',
    field: 'compliance_confirmed',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'payment_setting',
    field: 'compliance_terms_version',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'payment_setting',
    field: 'compliance_confirmed_at',
    defaultValue: '0',
    validate: intValidator({min: 0}),
  },
  {
    module: 'payment_setting',
    field: 'compliance_confirmed_by',
    defaultValue: '0',
    validate: intValidator({min: 0}),
  },
  {
    module: 'payment_setting',
    field: 'compliance_confirmed_ip',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'payment_setting',
    field: 'epay_sign_type',
    defaultValue: 'MD5',
    validate: (raw) =>
      raw === 'MD5' || raw === 'RSA'
        ? undefined
        : 'epay_sign_type must be MD5 or RSA',
  },
  {
    module: 'payment_setting',
    field: 'epay_merchant_private_key',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'payment_setting',
    field: 'epay_platform_public_key',
    defaultValue: '',
    validate: anyStringValidator,
  },

  // 13. quota_setting
  {
    module: 'quota_setting',
    field: 'enable_free_model_pre_consume',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'quota_setting',
    field: 'trust_quota_usd',
    defaultValue: '10',
    validate: floatValidator({min: 0}),
  },
  {
    module: 'quota_setting',
    field: 'pre_consume_multiplier',
    defaultValue: '1',
    validate: floatValidator({positiveOnly: true}),
  },

  // 14. system_task_setting
  {
    module: 'system_task_setting',
    field: 'retention_days',
    defaultValue: '30',
    validate: intValidator({
      min: 1,
      customError: 'System task history must be kept for at least 1 day',
    }),
  },

  // 15. token_setting
  {
    module: 'token_setting',
    field: 'max_user_tokens',
    defaultValue: '1000',
    validate: intValidator({min: 1}),
  },

  // 16. tool_price_setting
  {
    module: 'tool_price_setting',
    field: 'prices',
    defaultValue: '{}',
    validate: jsonValidator(z.record(z.string(), z.number().finite().min(0))),
  },

  // 17. performance_setting
  {
    module: 'performance_setting',
    field: 'disk_cache_enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'performance_setting',
    field: 'disk_cache_threshold_mb',
    defaultValue: '10',
    validate: intValidator({min: 1}),
  },
  {
    module: 'performance_setting',
    field: 'disk_cache_max_size_mb',
    defaultValue: '1024',
    validate: intValidator({min: 1}),
  },
  {
    module: 'performance_setting',
    field: 'disk_cache_path',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'performance_setting',
    field: 'monitor_enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'performance_setting',
    field: 'monitor_cpu_threshold',
    defaultValue: '90',
    validate: intValidator({min: 1, max: 100}),
  },
  {
    module: 'performance_setting',
    field: 'monitor_memory_threshold',
    defaultValue: '90',
    validate: intValidator({min: 1, max: 100}),
  },
  {
    module: 'performance_setting',
    field: 'monitor_disk_threshold',
    defaultValue: '95',
    validate: intValidator({min: 1, max: 100}),
  },

  // 18. perf_metrics_setting
  {
    module: 'perf_metrics_setting',
    field: 'enabled',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'perf_metrics_setting',
    field: 'flush_interval',
    defaultValue: '5',
    validate: intValidator({min: 1}),
  },
  {
    module: 'perf_metrics_setting',
    field: 'bucket_time',
    defaultValue: 'hour',
    validate: (raw) =>
      ['minute', '5min', 'hour'].includes(raw)
        ? undefined
        : 'bucket_time must be minute, 5min, or hour',
  },
  {
    module: 'perf_metrics_setting',
    field: 'retention_days',
    defaultValue: '0',
    validate: intValidator({min: 0}),
  },

  // 19. group_ratio_setting
  {
    module: 'group_ratio_setting',
    field: 'group_ratio',
    defaultValue: '{"default":1,"svip":1,"vip":1}',
    validate: jsonValidator(z.record(z.string(), z.number().finite().min(0))),
  },
  {
    module: 'group_ratio_setting',
    field: 'group_group_ratio',
    defaultValue: '{"vip":{"edit_this":0.9}}',
    validate: jsonValidator(
      z.record(z.string(), z.record(z.string(), z.number().finite().min(0))),
    ),
  },
  {
    module: 'group_ratio_setting',
    field: 'group_special_usable_group',
    defaultValue: '{}',
    validate: jsonValidator(
      z.record(z.string(), z.record(z.string(), z.string())),
    ),
  },

  // 20. request_plugin_setting
  {
    module: 'request_plugin_setting',
    field: 'instances',
    defaultValue: '[]',
    validate: jsonValidator(z.array(z.record(z.string(), z.unknown()))),
  },

  // 21. discord
  {
    module: 'discord',
    field: 'enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'discord',
    field: 'client_id',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'discord',
    field: 'client_secret',
    defaultValue: '',
    validate: anyStringValidator,
  },

  // 22. fetch_setting
  {
    module: 'fetch_setting',
    field: 'enable_ssrf_protection',
    defaultValue: 'true',
    validate: boolStringValidator,
  },
  {
    module: 'fetch_setting',
    field: 'allow_private_ip',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'fetch_setting',
    field: 'domain_filter_mode',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'fetch_setting',
    field: 'ip_filter_mode',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'fetch_setting',
    field: 'domain_list',
    defaultValue: '[]',
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'fetch_setting',
    field: 'ip_list',
    defaultValue: '[]',
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'fetch_setting',
    field: 'allowed_ports',
    defaultValue: '["80","443","8080","8443"]',
    validate: jsonValidator(z.array(z.string())),
  },
  {
    module: 'fetch_setting',
    field: 'apply_ip_filter_for_domain',
    defaultValue: 'true',
    validate: boolStringValidator,
  },

  // 23. legal
  {
    module: 'legal',
    field: 'user_agreement',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'legal',
    field: 'privacy_policy',
    defaultValue: '',
    validate: anyStringValidator,
  },

  // 24. oidc
  {
    module: 'oidc',
    field: 'enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'oidc',
    field: 'display_name',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'client_id',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'client_secret',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'well_known',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'authorization_endpoint',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'token_endpoint',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'oidc',
    field: 'user_info_endpoint',
    defaultValue: '',
    validate: anyStringValidator,
  },

  // 25. passkey
  {
    module: 'passkey',
    field: 'enabled',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'passkey',
    field: 'rp_display_name',
    defaultValue: DEFAULT_SYSTEM_NAME,
    validate: anyStringValidator,
  },
  {
    module: 'passkey',
    field: 'rp_id',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'passkey',
    field: 'legacy_rp_ids',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'passkey',
    field: 'origins',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'passkey',
    field: 'allow_insecure_origin',
    defaultValue: 'false',
    validate: boolStringValidator,
  },
  {
    module: 'passkey',
    field: 'user_verification',
    defaultValue: 'preferred',
    validate: (raw) =>
      ['required', 'preferred', 'discouraged'].includes(raw)
        ? undefined
        : 'user_verification must be required, preferred, or discouraged',
  },
  {
    module: 'passkey',
    field: 'attachment_preference',
    defaultValue: '',
    validate: (raw) =>
      ['', 'platform', 'cross-platform'].includes(raw)
        ? undefined
        : 'attachment_preference must be empty, platform, or cross-platform',
  },

  // 26. telegram
  {
    module: 'telegram',
    field: 'client_id',
    defaultValue: '',
    validate: anyStringValidator,
  },
  {
    module: 'telegram',
    field: 'client_secret',
    defaultValue: '',
    validate: anyStringValidator,
  },

  // 27. task_pricing_setting
  {
    module: 'task_pricing_setting',
    field: 'sora_size_ratio',
    defaultValue: '{"1024x1792":1.666667,"1792x1024":1.666667}',
    validate: jsonValidator(
      z.record(z.string(), z.number().finite().positive()),
    ),
  },
  {
    module: 'task_pricing_setting',
    field: 'vertex_resolution_4k_ratio',
    defaultValue:
      '{"veo-3.1":1.5,"veo-3.1-fast-generate":2.333333,"veo-3.1-generate":1.5}',
    validate: jsonValidator(
      z.record(z.string(), z.number().finite().positive()),
    ),
  },
];

/** Map of `<module>.<field>` keys to their metadata and Zod validators across all 27 modules. */
export const CONFIG_FIELD_REGISTRY: ReadonlyMap<string, ConfigFieldSpec> =
  new Map(
    ALL_FIELD_SPECS.map((spec) => [`${spec.module}.${spec.field}`, spec]),
  );

/** Exports all `<module>.<field>` default strings for seeding the dynamic configuration center. */
export function exportDefaultConfigModuleMap(): Record<string, string> {
  const exported: Record<string, string> = {};
  for (const [fullKey, spec] of CONFIG_FIELD_REGISTRY.entries()) {
    exported[fullKey] = spec.defaultValue;
  }
  return exported;
}
