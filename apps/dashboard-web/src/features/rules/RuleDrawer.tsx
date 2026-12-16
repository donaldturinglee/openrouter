import {
  Button,
  Drawer,
  FormControl,
  Heading,
  NativeSelect,
  Textarea,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';

import {SwitchField} from '@/components/forms/SwitchField';
import {useTranslation} from '@/stores/locale';

import {
  ruleInfo,
  type ConfigFieldSchema,
  type RuleDefinition,
  type RuleInstance,
} from './rules';

const fieldLabels: Record<string, string> = {
  keywords: 'Keywords',
  regexes: 'Regular expressions',
  action: 'Match action',
  mask: 'Replacement text',
  applyToReply: 'Apply to replies',
  endpointUrl: 'Moderation URL',
  apiKey: 'Moderation API key',
  redactApiKeys: 'Redact API keys',
  redactEmails: 'Redact email addresses',
  redactIdCards: 'Redact ID numbers',
  redactBankCards: 'Redact bank card numbers',
  redactPhones: 'Redact phone numbers',
  defaultEffort: 'Default reasoning effort',
  highEffortKeywords: 'High effort keywords',
  overrideExisting: 'Override client reasoning effort',
  format: 'Image format',
  maxWidth: 'Maximum width (px)',
  quality: 'Quality (1–100)',
  minDataUriBytes: 'Minimum image size (bytes)',
  operations: 'Request body patches (JSON)',
  headers: 'Header patches (JSON)',
};

const choices: Record<string, Record<string, string>> = {
  action: {block: 'Block', mask: 'Mask'},
  defaultEffort: {low: 'Low', medium: 'Medium', high: 'High'},
  format: {webp: 'WebP', jpeg: 'JPEG', png: 'PNG'},
};

const textLists = new Set(['keywords', 'regexes', 'highEffortKeywords']);

function initialValues(rule: RuleDefinition) {
  const values: Record<string, string> = {};
  for (const [field, spec] of Object.entries(rule.configSchema)) {
    if (spec.default === undefined) continue;
    if (Array.isArray(spec.default) && textLists.has(field)) {
      values[field] = spec.default.join('\n');
    } else {
      values[field] =
        typeof spec.default === 'string'
          ? spec.default
          : JSON.stringify(spec.default);
    }
  }
  if (rule.key === 'request-filter') {
    Object.assign(values, {
      keywords: 'forbidden_secret',
      action: 'mask',
      mask: '[MASKED]',
    });
  }
  return values;
}

function parseField(field: string, spec: ConfigFieldSchema, value: string) {
  if (!value) return spec.default;
  if (spec.type === 'boolean') return value === 'true';
  if (spec.type === 'number') return Number(value);
  if (spec.type !== 'array' && spec.type !== 'object') return value;
  // Character classes such as [0-9] can begin a plain regular expression.
  if (textLists.has(field) && !/^\s*\[\s*["\]]/.test(value)) {
    const separator = field === 'regexes' ? /\r?\n/ : /[,，\n]/;
    return value
      .split(separator)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const parsed: unknown = JSON.parse(value);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) !== (spec.type === 'array')
  ) {
    throw new Error(field);
  }
  return parsed;
}

export function RuleDrawer({
  catalog,
  initialRule,
  saving,
  onAdd,
  onClose,
}: {
  catalog: RuleDefinition[];
  initialRule: RuleDefinition;
  saving: boolean;
  onAdd: (rule: Omit<RuleInstance, 'id'>) => void;
  onClose: () => void;
}) {
  const {t} = useTranslation();
  const [rule, setRule] = useState(initialRule);
  const [values, setValues] = useState(() => initialValues(initialRule));
  const [scope, setScope] = useState<'global' | 'channel'>('global');
  const [channelIds, setChannelIds] = useState('');
  const [optional, setOptional] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    const ids = channelIds
      .trim()
      .split(/[,，\s]+/)
      .map(Number);
    if (
      scope === 'channel' &&
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
    ) {
      toast.error(t('Invalid channel ID'));
      return;
    }

    const config: Record<string, unknown> = {};
    for (const [field, spec] of Object.entries(rule.configSchema)) {
      try {
        config[field] = parseField(field, spec, values[field] ?? '');
      } catch {
        toast.error(
          t('Invalid JSON in {{field}}', {
            field: t(fieldLabels[field] ?? field),
          }),
        );
        return;
      }
    }
    onAdd({
      pluginKey: rule.key,
      enabled: true,
      optional,
      scope,
      ...(scope === 'channel' ? {channelIds: [...new Set(ids)]} : {}),
      config,
    });
  }

  const schema = Object.entries(rule.configSchema);
  return (
    <Drawer
      title={t('Add rule')}
      size="large"
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <Drawer.Body>
        <form id="add-rule" className="space-y-5" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormControl id="rp-plugin-select">
              <FormControl.Label>{t('Built-in rule')}</FormControl.Label>
              <NativeSelect
                block
                value={rule.key}
                onChange={(event) => {
                  const selected = catalog.find(
                    (entry) => entry.key === event.target.value,
                  );
                  if (selected) {
                    setRule(selected);
                    setValues(initialValues(selected));
                  }
                }}
              >
                {catalog.map((item) => (
                  <option key={item.key} value={item.key}>
                    {t(ruleInfo(item).labelKey)}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>
            <FormControl id="rp-scope-select">
              <FormControl.Label>{t('Rule scope')}</FormControl.Label>
              <NativeSelect
                block
                value={scope}
                onChange={(event) =>
                  setScope(
                    event.target.value === 'channel' ? 'channel' : 'global',
                  )
                }
              >
                <option value="global">{t('Global')}</option>
                <option value="channel">{t('Selected channels')}</option>
              </NativeSelect>
            </FormControl>
            {scope === 'channel' && (
              <FormControl required className="sm:col-span-2">
                <FormControl.Label>{t('Channel IDs (CSV)')}</FormControl.Label>
                <TextInput
                  block
                  placeholder="1, 2, 3"
                  value={channelIds}
                  onChange={(event) => setChannelIds(event.target.value)}
                />
              </FormControl>
            )}
          </div>

          <div className="space-y-4 border-t border-line pt-4">
            <div>
              <Heading as="h2" size="small">
                {t(ruleInfo(rule).labelKey)}
              </Heading>
              <p className="mt-1 text-[13px] text-ink-muted">
                {t(ruleInfo(rule).description)}
              </p>
            </div>
            <div className="grid items-start gap-4 sm:grid-cols-2">
              {schema.map(([field, spec]) => {
                const value = values[field] ?? '';
                const label = t(fieldLabels[field] ?? field);
                const update = (next: string) =>
                  setValues((prev) => ({...prev, [field]: next}));
                if (spec.type === 'boolean') {
                  return (
                    <div
                      key={field}
                      className={
                        rule.key === 'request-redact' ? '' : 'sm:col-span-2'
                      }
                    >
                      <SwitchField
                        label={label}
                        checked={value === 'true'}
                        onCheckedChange={(checked) => update(String(checked))}
                      />
                    </div>
                  );
                }
                if (field === 'mask' && values.action === 'block') return null;
                const options = choices[field];
                const multiline =
                  spec.type === 'array' || spec.type === 'object';
                const fullWidth =
                  multiline ||
                  spec.format === 'url' ||
                  spec.format === 'secret';
                return (
                  <FormControl
                    key={field}
                    id={`rp-cfg-${field}`}
                    className={fullWidth ? 'sm:col-span-2' : ''}
                  >
                    <FormControl.Label>{label}</FormControl.Label>
                    {options ? (
                      <NativeSelect
                        block
                        value={value}
                        onChange={(event) => update(event.target.value)}
                      >
                        {Object.entries(options).map(([key, name]) => (
                          <option key={key} value={key}>
                            {t(name)}
                          </option>
                        ))}
                      </NativeSelect>
                    ) : multiline ? (
                      <Textarea
                        block
                        rows={textLists.has(field) ? 2 : 4}
                        resize="vertical"
                        placeholder={
                          textLists.has(field) ? t('One entry per line') : '[]'
                        }
                        value={value}
                        spellCheck={false}
                        onChange={(event) => update(event.target.value)}
                      />
                    ) : (
                      <TextInput
                        block
                        type={
                          spec.format === 'secret'
                            ? 'password'
                            : spec.format === 'url'
                              ? 'url'
                              : spec.type === 'number'
                                ? 'number'
                                : 'text'
                        }
                        autoComplete={
                          spec.format === 'secret' ? 'new-password' : undefined
                        }
                        min={
                          spec.type === 'number'
                            ? field === 'minDataUriBytes'
                              ? 0
                              : 1
                            : undefined
                        }
                        max={field === 'quality' ? 100 : undefined}
                        value={value}
                        onChange={(event) => update(event.target.value)}
                      />
                    )}
                  </FormControl>
                );
              })}
            </div>
          </div>
          <div className="border-t border-line pt-4">
            <SwitchField
              label={t('Allow on error')}
              checked={optional}
              onCheckedChange={setOptional}
            />
          </div>
        </form>
      </Drawer.Body>
      <Drawer.Footer className="flex justify-end gap-2">
        <Button type="button" disabled={saving} onClick={onClose}>
          {t('Cancel')}
        </Button>
        <Button
          type="submit"
          form="add-rule"
          variant="primary"
          disabled={saving}
        >
          {saving ? t('Saving...') : t('Save')}
        </Button>
      </Drawer.Footer>
    </Drawer>
  );
}
