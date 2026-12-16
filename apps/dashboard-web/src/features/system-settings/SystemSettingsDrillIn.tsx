import {
  Alert,
  Badge,
  Button,
  Card,
  FormControl,
  Heading,
  NativeSelect,
  Spinner,
  Switch,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useEffect, useMemo, useState} from 'react';
import {Link, useNavigate, useParams} from 'react-router';
import useSWR from 'swr';

import {
  SETTINGS_CATEGORIES,
  SYSTEM_SETTINGS_SECTIONS,
  useSettingsForm,
} from '@/features/system-settings/settingsRegistry';
import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

// ============================================================================
// 3. Drill-In Hub Banner (Embedded in `/system-settings`) & Dedicated `/system-settings/:category/:section` Page
// ============================================================================

const SETTINGS_DIRECTORY = [
  ...SETTINGS_CATEGORIES.map(({id, title}) => ({
    id,
    title,
    sections: SYSTEM_SETTINGS_SECTIONS.filter((s) => s.category === id).map(
      ({section, title}) => ({
        section,
        title,
        to: `/system-settings/${id}/${section}`,
      }),
    ),
  })),
  {
    id: 'monitoring',
    title: 'System Monitoring',
    sections: [{section: 'logs', title: 'Logs', to: '/usage-logs'}],
  },
];

export function SystemSettingsCategoryDirectory() {
  const {t} = useTranslation();

  return (
    <Card
      padding="normal"
      className="space-y-4"
      data-testid="system-settings-directory"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Heading as="h2" size="small">
            {t('System Settings Directory')}
          </Heading>
          <Text size="small" className="text-ink-muted">
            {t('Choose a section to configure the system or view logs.')}
          </Text>
        </div>
        <Badge variant="accent">
          {t('{{categories}} categories · {{sections}} sections', {
            categories: SETTINGS_DIRECTORY.length,
            sections: SETTINGS_DIRECTORY.reduce(
              (total, category) => total + category.sections.length,
              0,
            ),
          })}
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
        {SETTINGS_DIRECTORY.map((cat) => (
          <div
            key={cat.id}
            data-testid={`settings-category-${cat.id}`}
            className="rounded border border-line bg-canvas p-3"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-ink uppercase">
                {t(cat.title)}
              </span>
              <span className="text-xs text-ink-muted">
                {cat.sections.length}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {cat.sections.map((sec) => (
                <Link
                  key={sec.section}
                  to={sec.to}
                  data-testid={`settings-link-${cat.id}-${sec.section}`}
                  className="rounded border border-line px-2 py-0.5 text-xs text-ink hover:border-accent hover:text-accent"
                >
                  {t(sec.title)}
                </Link>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

async function fetchOptionRecord(): Promise<Record<string, string>> {
  const res = await api.get<ApiEnvelope<Array<{key: string; value: string}>>>(
    '/api/option/',
    {disableDuplicate: true},
  );
  const items = requireServerSuccess(res.data).data ?? [];
  const out: Record<string, string> = {};
  for (const item of items) {
    out[item.key] = item.value;
  }
  return out;
}

/**
 * Vercel-style drill-in `/system-settings/:category/:section` page (`ROADMAP.md:426-434`).
 */
export function SystemSettingsDrillInPage() {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const params = useParams<{category: string; section?: string}>();
  const [pendingNavTarget, setPendingNavTarget] = useState<string | null>(null);

  const activeSpec = useMemo(() => {
    const byCat = SYSTEM_SETTINGS_SECTIONS.filter(
      (s) => s.category === params.category,
    );
    if (params.section) {
      const exact = byCat.find((s) => s.section === params.section);
      if (exact) return exact;
    }
    return byCat[0] ?? SYSTEM_SETTINGS_SECTIONS[0]!;
  }, [params.category, params.section]);

  const {
    data: optionMap,
    error: optionError,
    isLoading,
    mutate,
  } = useSWR<Record<string, string>>(
    ['/api/option/', activeSpec.category, activeSpec.section],
    fetchOptionRecord,
  );

  useEffect(() => {
    if (!isLoading && !optionError && optionMap === undefined) {
      void mutate();
    }
  }, [isLoading, mutate, optionError, optionMap]);

  const form = useSettingsForm(activeSpec, optionMap ?? {}, mutate);

  const handleGuardedNavigate = (targetPath: string) => {
    if (form.isDirty) {
      setPendingNavTarget(targetPath);
      return;
    }
    void navigate(targetPath);
  };

  const handleSave = async () => {
    try {
      const count = await form.submitDirtyDiff();
      toast.success(
        count > 0
          ? t('Saved {{count}} modified setting(s)', {count})
          : t('No changes to save'),
      );
    } catch (err) {
      handleServerError(err);
    }
  };

  if (optionError) {
    return (
      <Alert variant="danger" data-testid="drill-in-load-error">
        <div className="flex items-center justify-between gap-3">
          <span>{String(optionError)}</span>
          <Button size="small" onClick={() => void mutate()}>
            {t('Retry')}
          </Button>
        </div>
      </Alert>
    );
  }

  if (isLoading || !optionMap) {
    return (
      <div className="flex justify-center py-16">
        <Spinner />
      </div>
    );
  }

  const siblingSections = SYSTEM_SETTINGS_SECTIONS.filter(
    (s) => s.category === activeSpec.category,
  );
  const category = SETTINGS_CATEGORIES.find(
    (c) => c.id === activeSpec.category,
  );

  return (
    <div
      className="space-y-6"
      data-testid={`drill-in-${activeSpec.category}-${activeSpec.section}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Button
            variant="default"
            size="small"
            onClick={() => handleGuardedNavigate('/system-settings')}
          >
            ← {t('All Settings Categories')}
          </Button>
          <Heading as="h1" size="medium" className="mt-2">
            {t(activeSpec.title)}
          </Heading>
          <Text size="small" className="text-ink-muted">
            {category && `${t(category.title)} · `}
            {t(activeSpec.description)}
          </Text>
        </div>
        {form.isDirty && (
          <span data-testid="dirty-fields-badge">
            <Badge variant="attention">
              {t('{{count}} unsaved change(s)', {
                count: form.dirtyEntries.length,
              })}
            </Badge>
          </span>
        )}
      </div>

      {pendingNavTarget && (
        <Alert variant="warning" data-testid="unsaved-leave-guard">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {t(
                'You have unsaved changes. Discard changes and leave this section?',
              )}
            </span>
            <div className="flex gap-2">
              <Button
                size="small"
                variant="default"
                onClick={() => setPendingNavTarget(null)}
              >
                {t('Stay')}
              </Button>
              <Button
                size="small"
                variant="danger"
                onClick={() => {
                  const dest = pendingNavTarget;
                  setPendingNavTarget(null);
                  form.resetDirty();
                  void navigate(dest);
                }}
              >
                {t('Discard & Leave')}
              </Button>
            </div>
          </div>
        </Alert>
      )}

      <div className="flex flex-wrap gap-1.5 border-b border-line pb-3">
        {siblingSections.map((sec) => (
          <Button
            key={sec.section}
            size="small"
            variant={sec.section === activeSpec.section ? 'primary' : 'default'}
            onClick={() =>
              handleGuardedNavigate(
                `/system-settings/${sec.category}/${sec.section}`,
              )
            }
          >
            {t(sec.title)}
          </Button>
        ))}
      </div>

      <Card padding="normal" className="space-y-4">
        {activeSpec.fields.map((field) => {
          const val = form.values[field.optionKey] ?? field.defaultValue;
          if (field.kind === 'boolean') {
            return (
              <div
                key={field.optionKey}
                className="flex items-center justify-between border-b border-line pb-3 last:border-b-0"
              >
                <div>
                  <div className="text-sm font-medium text-ink">
                    {t(field.label)}
                  </div>
                  <div className="font-mono text-xs text-ink-muted">
                    {field.optionKey}
                  </div>
                </div>
                <Switch
                  checked={val === 'true'}
                  onCheckedChange={(checked) =>
                    form.setFieldValue(
                      field.optionKey,
                      checked ? 'true' : 'false',
                    )
                  }
                >
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <Switch.HiddenInput aria-label={t(field.label)} />
                </Switch>
              </div>
            );
          }

          if (field.kind === 'select') {
            return (
              <FormControl key={field.optionKey}>
                <FormControl.Label>{t(field.label)}</FormControl.Label>
                <NativeSelect
                  aria-label={t(field.label)}
                  value={val}
                  onChange={(e) =>
                    form.setFieldValue(field.optionKey, e.target.value)
                  }
                >
                  {(field.options ?? []).map((opt) => (
                    <NativeSelect.Option key={opt} value={opt}>
                      {t(opt || '(inherit)')}
                    </NativeSelect.Option>
                  ))}
                </NativeSelect>
              </FormControl>
            );
          }

          if (field.kind === 'json') {
            return (
              <FormControl key={field.optionKey}>
                <FormControl.Label>{t(field.label)}</FormControl.Label>
                <Textarea
                  aria-label={t(field.label)}
                  rows={4}
                  value={val}
                  onChange={(e) =>
                    form.setFieldValue(field.optionKey, e.target.value)
                  }
                />
              </FormControl>
            );
          }

          return (
            <FormControl key={field.optionKey}>
              <FormControl.Label>{t(field.label)}</FormControl.Label>
              <TextInput
                aria-label={t(field.label)}
                type={field.kind === 'number' ? 'number' : 'text'}
                value={val}
                onChange={(e) =>
                  form.setFieldValue(field.optionKey, e.target.value)
                }
              />
            </FormControl>
          );
        })}

        <div className="flex items-center gap-3 pt-2">
          <Button
            variant="primary"
            disabled={!form.isDirty || form.saving}
            onClick={() => void handleSave()}
            data-testid="save-dirty-settings-btn"
          >
            {t('Save Changes')}
          </Button>
          {form.isDirty && (
            <Button variant="default" onClick={form.resetDirty}>
              {t('Reset')}
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}
