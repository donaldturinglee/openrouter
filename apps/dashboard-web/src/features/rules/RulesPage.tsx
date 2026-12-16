import {
  AddRegular,
  DeleteRegular,
  PlayRegular,
  TextNumberListLtrRegular,
} from '@gamecrafters/base-ui-icons';
import {
  Badge,
  Button,
  Heading,
  IconButton,
  Spinner,
  Text,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import useSWR from 'swr';

import {ReorderButton} from '@/components/data-table/ReorderButton';
import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

import {RuleDrawer} from './RuleDrawer';
import {RuleTestDialog} from './RuleTestDialog';
import {
  ruleInfo,
  stageLabels,
  type RuleDefinition,
  type RuleInstance,
} from './rules';

interface RuleSettings {
  catalog: RuleDefinition[];
  instances: RuleInstance[];
}

async function loadRules() {
  const res = await api.get<ApiEnvelope<RuleSettings>>('/api/request_plugin', {
    disableDuplicate: true,
    skipErrorHandler: true,
  });
  return requireServerSuccess(res.data).data ?? {catalog: [], instances: []};
}

export function RulesPage() {
  const {t} = useTranslation();
  const {data, isLoading, error, mutate} = useSWR('request-plugins', loadRules);
  const [adding, setAdding] = useState<RuleDefinition | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const catalog = data?.catalog ?? [];
  const instances = data?.instances ?? [];

  async function saveRules(next: RuleInstance[]) {
    setSaving(true);
    try {
      const res = await api.post<ApiEnvelope<{instances: RuleInstance[]}>>(
        '/api/request_plugin',
        {instances: next},
        {skipErrorHandler: true},
      );
      const saved = requireServerSuccess(res.data).data;
      await mutate(
        {catalog, instances: saved?.instances ?? next},
        {revalidate: false},
      );
      setAdding(null);
      toast.success(t('Rules updated'));
    } catch (err) {
      handleServerError(err, t('Failed to save rules'));
    } finally {
      setSaving(false);
    }
  }

  function moveRule(index: number, step: -1 | 1) {
    const next = [...instances];
    const target = index + step;
    if (!next[index] || !next[target]) return;
    [next[index], next[target]] = [next[target], next[index]];
    void saveRules(next);
  }

  function addRule(rule: Omit<RuleInstance, 'id'>) {
    let seq = instances.length + 1;
    while (instances.some((item) => item.id === `inst_${seq}`)) seq++;
    void saveRules([...instances, {id: `inst_${seq}`, ...rule}]);
  }

  return (
    <div className="@container space-y-6" data-testid="rules-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Rules')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t('Configure and order built-in rules for requests and responses')}
          </Text>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            leadingVisual={PlayRegular}
            disabled={!data || saving}
            onClick={() => setTesting(true)}
          >
            {t('Test rules')}
          </Button>
          <Button
            type="button"
            variant="primary"
            leadingVisual={AddRegular}
            disabled={!catalog.length || saving}
            onClick={() => setAdding(catalog[0]!)}
          >
            {t('Add rule')}
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : error && !data ? (
        <div
          className="flex items-center justify-center gap-3 py-12"
          role="alert"
        >
          {t('Failed to load rules')}
          <Button onClick={() => void mutate()}>{t('Retry')}</Button>
        </div>
      ) : (
        <>
          <section aria-labelledby="rule-order" className="space-y-3">
            <div className="flex items-center gap-2">
              <Heading id="rule-order" as="h2" size="small">
                {t('Rule execution order')}
              </Heading>
              <Badge variant="outline">{instances.length}</Badge>
            </div>
            {instances.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line-strong bg-canvas/40 px-4 py-7 text-center text-ink-muted">
                <TextNumberListLtrRegular size={26} aria-hidden />
                <p className="text-sm">{t('No rules configured yet.')}</p>
              </div>
            ) : (
              <ol
                className="divide-y divide-line rounded-xl border border-line"
                aria-busy={saving}
              >
                {instances.map((rule, index) => {
                  const definition = catalog.find(
                    (item) => item.key === rule.pluginKey,
                  );
                  const title =
                    rule.name ||
                    (definition
                      ? t(ruleInfo(definition).labelKey)
                      : rule.pluginKey);
                  const stages = definition?.stages
                    .filter(
                      (stage) =>
                        stage !== 'reply' ||
                        rule.config?.applyToReply !== false,
                    )
                    .map((stage) => t(stageLabels[stage] ?? stage));
                  const label = `${title} #${index + 1}`;
                  return (
                    <li
                      key={rule.id}
                      className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 px-3 py-3 @xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,25%)_auto] @xl:px-5"
                    >
                      <span
                        className="flex size-7 items-center justify-center rounded-lg bg-canvas font-mono text-xs text-ink-muted"
                        aria-hidden
                      >
                        {index + 1}
                      </span>
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                          {title}
                          {!rule.enabled && (
                            <Badge size="small">{t('Disabled')}</Badge>
                          )}
                        </div>
                        {stages?.length ? (
                          <div className="mt-1 text-xs text-ink-muted">
                            {stages.join(' · ')}
                          </div>
                        ) : null}
                      </div>
                      <div className="col-span-2 col-start-2 flex flex-wrap items-center gap-1.5 text-xs [overflow-wrap:anywhere] text-ink-muted @xl:col-auto">
                        <span>
                          {rule.scope === 'channel'
                            ? [t('Channel'), rule.channelIds?.join(', ')].join(
                                ' ',
                              )
                            : t('Global')}
                        </span>
                        {rule.optional && (
                          <Badge size="small" variant="outline">
                            {t('Allow on error')}
                          </Badge>
                        )}
                      </div>
                      <div className="col-start-3 row-start-1 flex items-center gap-1 @xl:col-auto @xl:row-auto">
                        <ReorderButton
                          direction="up"
                          label={`${t('Move up')} ${label}`}
                          disabled={saving || index === 0}
                          onClick={() => moveRule(index, -1)}
                        />
                        <ReorderButton
                          direction="down"
                          label={`${t('Move down')} ${label}`}
                          disabled={saving || index === instances.length - 1}
                          onClick={() => moveRule(index, 1)}
                        />
                        <IconButton
                          type="button"
                          variant="danger"
                          size="small"
                          icon={DeleteRegular}
                          aria-label={`${t('Remove')} ${label}`}
                          title={t('Remove')}
                          disabled={saving}
                          onClick={() =>
                            void saveRules(
                              instances.filter((item) => item.id !== rule.id),
                            )
                          }
                        />
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          <section aria-labelledby="built-in-rules" className="space-y-3">
            <Heading id="built-in-rules" as="h2" size="small">
              {t('Built-in rules')}
            </Heading>
            <div className="grid gap-4 @xl:grid-cols-2 @4xl:grid-cols-3">
              {catalog.map((rule) => {
                const {icon: Icon, labelKey, description} = ruleInfo(rule);
                return (
                  <button
                    key={rule.key}
                    type="button"
                    className="group flex min-w-0 flex-col gap-3 rounded-[14px] border border-line bg-surface p-4 text-left transition-colors hover:border-line-strong hover:bg-canvas/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-line enabled:cursor-pointer @xl:p-5"
                    disabled={saving}
                    onClick={() => setAdding(rule)}
                    aria-label={t('Add {{rule}}', {rule: t(labelKey)})}
                  >
                    <span className="flex w-full items-center gap-3">
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-accent-muted text-accent">
                        <Icon size={20} aria-hidden />
                      </span>
                      <span className="flex-1 text-base leading-snug font-semibold [overflow-wrap:anywhere]">
                        {t(labelKey)}
                      </span>
                      <AddRegular
                        size={18}
                        aria-hidden
                        className="shrink-0 text-ink-muted group-hover:text-ink"
                      />
                    </span>
                    <span className="text-[13px] leading-relaxed text-pretty [overflow-wrap:anywhere] text-ink-muted">
                      {t(description)}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        </>
      )}

      {adding && (
        <RuleDrawer
          catalog={catalog}
          initialRule={adding}
          saving={saving}
          onClose={() => setAdding(null)}
          onAdd={addRule}
        />
      )}
      {testing && <RuleTestDialog onClose={() => setTesting(false)} />}
    </div>
  );
}
