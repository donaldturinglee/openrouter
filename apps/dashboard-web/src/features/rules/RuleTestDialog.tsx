import {BracesRegular, PlayRegular} from '@gamecrafters/base-ui-icons';
import {
  Badge,
  Button,
  Dialog,
  FormControl,
  NativeSelect,
  Spinner,
  Textarea,
  TextInput,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';

import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

import {stageLabels} from './rules';

const sample = JSON.stringify(
  {
    model: 'gpt-4o',
    messages: [
      {
        role: 'user',
        content: 'Contact demo@example.com about forbidden_secret',
      },
    ],
  },
  null,
  2,
);

interface TestResult {
  accepted: boolean;
  error?: string;
}

export function RuleTestDialog({onClose}: {onClose: () => void}) {
  const {t} = useTranslation();
  const [stage, setStage] = useState('ingress');
  const [channel, setChannel] = useState('');
  const [body, setBody] = useState(sample);
  const [result, setResult] = useState<TestResult | null>(null);
  const [running, setRunning] = useState(false);
  const [invalid, setInvalid] = useState(false);

  async function run(event: FormEvent) {
    event.preventDefault();
    setResult(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setInvalid(true);
        return;
      }
    } catch {
      setInvalid(true);
      return;
    }
    setRunning(true);
    try {
      const res = await api.post<ApiEnvelope<TestResult>>(
        '/api/request_plugin/dry_run',
        {
          stage,
          sample_body: parsed,
          ...(stage !== 'ingress' && channel
            ? {channel_id: Number(channel)}
            : {}),
        },
        {skipErrorHandler: true},
      );
      setResult(requireServerSuccess(res.data).data ?? null);
    } catch (err) {
      handleServerError(err, t('DryRun execution failed'));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Dialog
      title={t('Test rules')}
      width="xlarge"
      position={{regular: 'center', narrow: 'fullscreen'}}
      onClose={onClose}
    >
      <form
        className="space-y-4"
        onSubmit={run}
        data-testid="request-plugin-dryrun-panel"
      >
        <div className="flex flex-wrap items-end gap-3">
          <FormControl
            id="dryrun-stage-select"
            className="min-w-40 flex-1 sm:max-w-60"
          >
            <FormControl.Label>{t('Stage')}</FormControl.Label>
            <NativeSelect
              block
              disabled={running}
              value={stage}
              onChange={(event) => {
                setStage(event.target.value);
                setResult(null);
              }}
            >
              {['ingress', 'late_ingress', 'outbound', 'egress'].map((key) => (
                <option key={key} value={key}>
                  {t(stageLabels[key])}
                </option>
              ))}
            </NativeSelect>
          </FormControl>
          {stage !== 'ingress' && (
            <FormControl
              required={stage === 'late_ingress'}
              className="min-w-32 flex-1 sm:max-w-44"
            >
              <FormControl.Label>{t('Channel ID')}</FormControl.Label>
              <TextInput
                block
                disabled={running}
                type="number"
                min={1}
                value={channel}
                onChange={(event) => {
                  setChannel(event.target.value);
                  setResult(null);
                }}
              />
            </FormControl>
          )}
          <Button
            type="submit"
            className="ml-auto"
            leadingVisual={PlayRegular}
            variant="primary"
            disabled={running}
          >
            {running ? t('Simulating...') : t('Run test')}
          </Button>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <FormControl id="dryrun-sample-body" className="min-w-0">
            <FormControl.Label>{t('Sample Request JSON')}</FormControl.Label>
            <Textarea
              block
              className="font-mono text-[13px]"
              resize="vertical"
              rows={12}
              spellCheck={false}
              readOnly={running}
              validationStatus={invalid ? 'error' : undefined}
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setResult(null);
                setInvalid(false);
              }}
            />
            {invalid && (
              <FormControl.Validation variant="error">
                {t('Enter a valid JSON object.')}
              </FormControl.Validation>
            )}
          </FormControl>
          <div className="flex min-w-0 flex-col gap-1.5" aria-live="polite">
            <div className="flex items-center justify-between text-sm font-semibold">
              {t('Test result')}
              {result && (
                <Badge
                  size="small"
                  variant={result.accepted ? 'success' : 'danger'}
                >
                  {result.accepted ? t('Accepted') : t('Rejected')}
                </Badge>
              )}
            </div>
            <div className="relative min-h-44 flex-1 rounded-md border border-line bg-canvas">
              {result ? (
                <pre
                  data-testid="dryrun-output-json"
                  className="absolute inset-0 overflow-auto p-3 font-mono text-[13px] [overflow-wrap:anywhere] whitespace-pre-wrap"
                >
                  {JSON.stringify(result, null, 2)}
                </pre>
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-[13px] text-ink-muted">
                  {running ? (
                    <Spinner />
                  ) : (
                    <>
                      <BracesRegular size={24} aria-hidden />
                      {t('Run the test to see the result here.')}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
