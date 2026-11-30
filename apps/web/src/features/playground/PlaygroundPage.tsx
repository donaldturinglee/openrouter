import {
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
import {useEffect, useRef, useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {resolveAuthentication} from '@/utilities/authSession';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {formatNumber} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface PlaygroundMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  error?: string;
  latencyMs?: number;
  ttftMs?: number;
  tokens?: {prompt: number; completion: number};
}

interface PlaygroundParams {
  group: string;
  model: string;
  stream: boolean;
  systemPrompt: string;
  enableTemperature: boolean;
  temperature: number;
  enableTopP: boolean;
  topP: number;
  enableMaxTokens: boolean;
  maxTokens: number;
  enableFrequencyPenalty: boolean;
  frequencyPenalty: number;
  enablePresencePenalty: boolean;
  presencePenalty: number;
  enableSeed: boolean;
  seed: number;
}

const DEFAULT_PARAMS: PlaygroundParams = {
  group: 'default',
  model: 'gpt-4o',
  stream: true,
  systemPrompt: '',
  enableTemperature: true,
  temperature: 0.7,
  enableTopP: true,
  topP: 1,
  enableMaxTokens: false,
  maxTokens: 4096,
  enableFrequencyPenalty: false,
  frequencyPenalty: 0,
  enablePresencePenalty: false,
  presencePenalty: 0,
  enableSeed: false,
  seed: 0,
};

const STORAGE_KEY_CONFIG = 'playground_config';
const STORAGE_KEY_MESSAGES = 'playground_messages';

function loadSavedParams(): PlaygroundParams {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_CONFIG);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PlaygroundParams>;
      return {...DEFAULT_PARAMS, ...parsed};
    }
  } catch {
    // Ignore restricted storage
  }
  return DEFAULT_PARAMS;
}

function loadSavedMessages(): PlaygroundMessage[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_MESSAGES);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed as PlaygroundMessage[];
      }
    }
  } catch {
    // Ignore restricted storage
  }
  return [];
}

/**
 * Interactive AI Playground (`/playground`) posting directly to `POST /pg/chat/completions`
 * with console session authentication (`UserAuth`), group/model selection, parameter tuning,
 * and multi-turn SSE streaming chat.
 */
export function PlaygroundPage() {
  const {t, language} = useTranslation();
  const [params, setParams] = useState<PlaygroundParams>(loadSavedParams);
  const [messages, setMessages] =
    useState<PlaygroundMessage[]>(loadSavedMessages);
  const [promptInput, setPromptInput] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(params));
    } catch {
      // Ignore storage errors
    }
  }, [params]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        STORAGE_KEY_MESSAGES,
        JSON.stringify(messages),
      );
    } catch {
      // Ignore storage errors
    }
  }, [messages]);

  const {data: groupsMap} = useSWR<
    Record<string, {ratio: number | 'auto'; desc: string}>
  >('/api/user/self/groups', async (url: string) => {
    const res =
      await api.get<
        ApiEnvelope<Record<string, {ratio: number | 'auto'; desc: string}>>
      >(url);
    return (
      requireServerSuccess(res.data).data ?? {
        default: {ratio: 1, desc: 'Default'},
      }
    );
  });

  const groupKeys = Object.keys(groupsMap ?? {default: {ratio: 1, desc: ''}});

  const {data: availableModels, isLoading: modelsLoading} = useSWR<string[]>(
    `/api/user/models?group=${encodeURIComponent(params.group)}`,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<string[]>>(url);
      return requireServerSuccess(res.data).data ?? [];
    },
  );

  const effectiveModel =
    availableModels &&
    availableModels.length > 0 &&
    !availableModels.includes(params.model)
      ? availableModels[0]!
      : params.model;

  const buildRequestPayload = (history: readonly PlaygroundMessage[]) => {
    const apiMessages: Array<{role: string; content: string}> = [];
    if (params.systemPrompt.trim() !== '') {
      apiMessages.push({
        role: 'system',
        content: params.systemPrompt.trim(),
      });
    }
    for (const msg of history) {
      if (msg.error && msg.content === '') {
        continue;
      }
      apiMessages.push({
        role: msg.role,
        content: msg.content,
      });
    }

    const payload: Record<string, unknown> = {
      model: effectiveModel.trim(),
      group: params.group,
      stream: params.stream,
      messages: apiMessages,
    };

    if (params.enableTemperature) {
      payload.temperature = params.temperature;
    }
    if (params.enableTopP) {
      payload.top_p = params.topP;
    }
    if (params.enableMaxTokens) {
      payload.max_tokens = Math.max(1, Math.trunc(params.maxTokens));
    }
    if (params.enableFrequencyPenalty) {
      payload.frequency_penalty = params.frequencyPenalty;
    }
    if (params.enablePresencePenalty) {
      payload.presence_penalty = params.presencePenalty;
    }
    if (params.enableSeed) {
      payload.seed = Math.max(0, Math.trunc(params.seed));
    }
    return payload;
  };

  const executeChatCompletion = async (
    historyWithUserTurn: PlaygroundMessage[],
  ): Promise<void> => {
    if (!effectiveModel.trim()) {
      toast.error(t('Please select or enter a model name'));
      return;
    }

    const assistantId = `msg-${Date.now()}-assistant`;
    const placeholderAssistant: PlaygroundMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
    };
    setMessages([...historyWithUserTurn, placeholderAssistant]);
    setIsGenerating(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const startedAt = performance.now();
    let firstTokenMs: number | undefined;

    const patchAssistant = (patch: Partial<PlaygroundMessage>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? {...m, ...patch} : m)),
      );
    };

    try {
      const payload = buildRequestPayload(historyWithUserTurn);
      let token = useAuthStore.getState().accessToken;
      if (!token) {
        const resolved = await resolveAuthentication();
        if (resolved.kind === 'authenticated') {
          token = resolved.bundle.access_token;
        }
      }

      const sendFetch = async (bearer: string | null) =>
        fetch('/pg/chat/completions', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            ...(bearer ? {Authorization: `Bearer ${bearer}`} : {}),
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

      let response = await sendFetch(token);
      if (response.status === 401) {
        const refreshed = await resolveAuthentication();
        if (refreshed.kind === 'authenticated') {
          response = await sendFetch(refreshed.bundle.access_token);
        }
      }

      if (!response.ok) {
        let errText = `HTTP ${response.status}`;
        try {
          const errJson = (await response.json()) as {
            error?: {message?: string};
            message?: string;
          };
          errText = errJson.error?.message || errJson.message || errText;
        } catch {
          // Keep HTTP status fallback
        }
        patchAssistant({
          error: errText,
          latencyMs: Math.max(1, Math.trunc(performance.now() - startedAt)),
        });
        toast.error(errText);
        return;
      }

      const contentType = (
        response.headers.get('content-type') ?? ''
      ).toLowerCase();

      if (!params.stream || !contentType.includes('text/event-stream')) {
        const json = (await response.json()) as {
          error?: {message?: string};
          choices?: Array<{
            message?: {
              content?: string;
              reasoning_content?: string;
              reasoning?: string;
            };
          }>;
          usage?: {prompt_tokens?: number; completion_tokens?: number};
        };
        if (json.error?.message) {
          patchAssistant({error: json.error.message});
          toast.error(json.error.message);
          return;
        }
        const firstChoice = json.choices?.[0]?.message;
        patchAssistant({
          content: firstChoice?.content ?? '',
          reasoning:
            firstChoice?.reasoning_content ??
            firstChoice?.reasoning ??
            undefined,
          latencyMs: Math.max(1, Math.trunc(performance.now() - startedAt)),
          tokens: json.usage
            ? {
                prompt: json.usage.prompt_tokens ?? 0,
                completion: json.usage.completion_tokens ?? 0,
              }
            : undefined,
        });
        return;
      }

      // SSE Streaming reader
      const reader = response.body?.getReader();
      if (!reader) {
        patchAssistant({error: 'Empty SSE response stream'});
        return;
      }

      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let accContent = '';
      let accReasoning = '';
      let accUsage: {prompt: number; completion: number} | undefined;

      while (true) {
        const {done, value} = await reader.read();
        if (done) {
          buffer += decoder.decode();
        } else if (value) {
          buffer += decoder.decode(value, {stream: true});
        }

        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1 || (done && buffer.length > 0)) {
          const rawLine = nlIdx !== -1 ? buffer.slice(0, nlIdx) : buffer;
          buffer = nlIdx !== -1 ? buffer.slice(nlIdx + 1) : '';
          nlIdx = buffer.indexOf('\n');

          const line = rawLine.trim();
          if (!line.startsWith('data:')) {
            continue;
          }
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') {
            continue;
          }

          if (firstTokenMs === undefined) {
            firstTokenMs = Math.max(
              1,
              Math.trunc(performance.now() - startedAt),
            );
          }

          try {
            const parsedChunk = JSON.parse(dataStr) as {
              error?: {message?: string};
              choices?: Array<{
                delta?: {
                  content?: string;
                  reasoning_content?: string;
                  reasoning?: string;
                };
              }>;
              usage?: {prompt_tokens?: number; completion_tokens?: number};
            };

            if (parsedChunk.error?.message) {
              patchAssistant({
                content: accContent,
                reasoning: accReasoning || undefined,
                error: parsedChunk.error.message,
                ttftMs: firstTokenMs,
                latencyMs: Math.max(
                  1,
                  Math.trunc(performance.now() - startedAt),
                ),
              });
              toast.error(parsedChunk.error.message);
              return;
            }

            const delta = parsedChunk.choices?.[0]?.delta;
            if (delta) {
              if (typeof delta.content === 'string') {
                accContent += delta.content;
              }
              const rChunk = delta.reasoning_content ?? delta.reasoning;
              if (typeof rChunk === 'string') {
                accReasoning += rChunk;
              }
            }
            if (parsedChunk.usage) {
              accUsage = {
                prompt: parsedChunk.usage.prompt_tokens ?? 0,
                completion: parsedChunk.usage.completion_tokens ?? 0,
              };
            }

            patchAssistant({
              content: accContent,
              reasoning: accReasoning || undefined,
              ttftMs: firstTokenMs,
              tokens: accUsage,
            });
          } catch {
            // Skip non-JSON SSE comments
          }
        }

        if (done) {
          break;
        }
      }

      patchAssistant({
        content: accContent,
        reasoning: accReasoning || undefined,
        ttftMs: firstTokenMs,
        latencyMs: Math.max(1, Math.trunc(performance.now() - startedAt)),
        tokens: accUsage,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        patchAssistant({
          latencyMs: Math.max(1, Math.trunc(performance.now() - startedAt)),
        });
        return;
      }
      const msg = err instanceof Error ? err.message : t('Request failed');
      patchAssistant({error: msg});
      toast.error(msg);
    } finally {
      setIsGenerating(false);
      abortControllerRef.current = null;
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = promptInput.trim();
    if (!trimmed || isGenerating) {
      return;
    }
    const userTurn: PlaygroundMessage = {
      id: `msg-${Date.now()}-user`,
      role: 'user',
      content: trimmed,
    };
    const nextHistory = [...messages, userTurn];
    setPromptInput('');
    void executeChatCompletion(nextHistory);
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
  };

  const handleRegenerateLast = () => {
    if (isGenerating || messages.length === 0) {
      return;
    }
    const trimmedHistory =
      messages[messages.length - 1]?.role === 'assistant'
        ? messages.slice(0, -1)
        : [...messages];
    if (trimmedHistory.length === 0) {
      return;
    }
    void executeChatCompletion(trimmedHistory);
  };

  const handleDeleteMessage = (id: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== id));
  };

  const handleCopyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('Copied'));
    } catch {
      // Clipboard unavailable in test environments
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Playground')}
          </Heading>
          <Text size="small" className="text-ink-muted">
            {t(
              'Test multi-turn sync and SSE streaming chat completions across groups and models.',
            )}
          </Text>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {messages.length > 0 && (
            <>
              <Button
                type="button"
                size="small"
                variant="default"
                disabled={isGenerating}
                onClick={handleRegenerateLast}
              >
                {t('Regenerate')}
              </Button>
              <Button
                type="button"
                size="small"
                variant="danger"
                disabled={isGenerating}
                onClick={() => setMessages([])}
              >
                {t('Clear Chat')}
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left Parameter Configuration Panel */}
        <Card className="space-y-4 p-4 lg:col-span-4">
          <FormControl>
            <FormControl.Label>{t('Group')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Group')}
              value={params.group}
              onChange={(e) =>
                setParams((prev) => ({...prev, group: e.target.value}))
              }
            >
              {groupKeys.map((grp) => (
                <NativeSelect.Option key={grp} value={grp}>
                  {grp}
                </NativeSelect.Option>
              ))}
            </NativeSelect>
          </FormControl>

          <FormControl>
            <FormControl.Label>
              {t('Model')}{' '}
              {modelsLoading && (
                <Spinner className="ml-1 inline-block h-3 w-3" />
              )}
            </FormControl.Label>
            {availableModels && availableModels.length > 0 ? (
              <NativeSelect
                aria-label={t('Model')}
                value={effectiveModel}
                onChange={(e) =>
                  setParams((prev) => ({...prev, model: e.target.value}))
                }
              >
                {availableModels.map((m) => (
                  <NativeSelect.Option key={m} value={m}>
                    {m}
                  </NativeSelect.Option>
                ))}
              </NativeSelect>
            ) : (
              <TextInput
                aria-label={t('Model')}
                value={effectiveModel}
                onChange={(e) =>
                  setParams((prev) => ({...prev, model: e.target.value}))
                }
                placeholder="gpt-4o"
                block
              />
            )}
          </FormControl>

          <div className="flex items-center justify-between rounded border border-line px-3 py-2">
            <Text size="small" weight="medium">
              {t('Stream Response (SSE)')}
            </Text>
            <Switch
              aria-label={t('Stream Response (SSE)')}
              checked={params.stream}
              onCheckedChange={(checked) =>
                setParams((prev) => ({...prev, stream: checked}))
              }
            />
          </div>

          <FormControl>
            <FormControl.Label>{t('System Prompt')}</FormControl.Label>
            <Textarea
              rows={3}
              value={params.systemPrompt}
              onChange={(e) =>
                setParams((prev) => ({...prev, systemPrompt: e.target.value}))
              }
              placeholder={t('Optional system instructions...')}
              block
            />
          </FormControl>

          {/* Toggleable Sampling & Token Parameters */}
          <div className="space-y-3 border-t border-line pt-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">
                  Temperature ({params.temperature.toFixed(1)})
                </Text>
                <Switch
                  aria-label="Enable Temperature"
                  checked={params.enableTemperature}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enableTemperature: v}))
                  }
                />
              </div>
              {params.enableTemperature && (
                <input
                  type="range"
                  aria-label="Temperature"
                  min={0}
                  max={2}
                  step={0.1}
                  value={params.temperature}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      temperature: Number(e.target.value),
                    }))
                  }
                  className="w-full"
                />
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">Top P ({params.topP.toFixed(1)})</Text>
                <Switch
                  aria-label="Enable Top P"
                  checked={params.enableTopP}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enableTopP: v}))
                  }
                />
              </div>
              {params.enableTopP && (
                <input
                  type="range"
                  aria-label="Top P"
                  min={0}
                  max={1}
                  step={0.1}
                  value={params.topP}
                  onChange={(e) =>
                    setParams((p) => ({...p, topP: Number(e.target.value)}))
                  }
                  className="w-full"
                />
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">{t('Max Tokens')}</Text>
                <Switch
                  aria-label="Enable Max Tokens"
                  checked={params.enableMaxTokens}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enableMaxTokens: v}))
                  }
                />
              </div>
              {params.enableMaxTokens && (
                <TextInput
                  type="number"
                  aria-label={t('Max Tokens')}
                  value={String(params.maxTokens)}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      maxTokens: Math.max(1, Number(e.target.value) || 1),
                    }))
                  }
                  block
                />
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">
                  Frequency Penalty ({params.frequencyPenalty.toFixed(1)})
                </Text>
                <Switch
                  aria-label="Enable Frequency Penalty"
                  checked={params.enableFrequencyPenalty}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enableFrequencyPenalty: v}))
                  }
                />
              </div>
              {params.enableFrequencyPenalty && (
                <input
                  type="range"
                  aria-label="Frequency Penalty"
                  min={-2}
                  max={2}
                  step={0.1}
                  value={params.frequencyPenalty}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      frequencyPenalty: Number(e.target.value),
                    }))
                  }
                  className="w-full"
                />
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">
                  Presence Penalty ({params.presencePenalty.toFixed(1)})
                </Text>
                <Switch
                  aria-label="Enable Presence Penalty"
                  checked={params.enablePresencePenalty}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enablePresencePenalty: v}))
                  }
                />
              </div>
              {params.enablePresencePenalty && (
                <input
                  type="range"
                  aria-label="Presence Penalty"
                  min={-2}
                  max={2}
                  step={0.1}
                  value={params.presencePenalty}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      presencePenalty: Number(e.target.value),
                    }))
                  }
                  className="w-full"
                />
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Text size="small">Seed</Text>
                <Switch
                  aria-label="Enable Seed"
                  checked={params.enableSeed}
                  onCheckedChange={(v) =>
                    setParams((p) => ({...p, enableSeed: v}))
                  }
                />
              </div>
              {params.enableSeed && (
                <TextInput
                  type="number"
                  aria-label="Seed"
                  value={String(params.seed)}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      seed: Math.max(0, Number(e.target.value) || 0),
                    }))
                  }
                  block
                />
              )}
            </div>
          </div>
        </Card>

        {/* Right Conversation Transcript & Composer */}
        <Card className="flex min-h-[540px] flex-col justify-between p-4 lg:col-span-8">
          <div
            data-testid="playground-transcript"
            className="flex-1 space-y-3 overflow-y-auto pr-1"
          >
            {messages.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-center">
                <Text className="text-ink-muted">
                  {t('Send a message below to begin a multi-turn session.')}
                </Text>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-lg border p-3.5 ${
                    msg.role === 'user'
                      ? 'bg-surface-subtle ml-6 border-line'
                      : 'mr-6 border-line bg-surface'
                  }`}
                >
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={msg.role === 'user' ? 'default' : 'accent'}
                      >
                        {msg.role === 'user' ? t('User') : t('Assistant')}
                      </Badge>
                      {msg.ttftMs !== undefined && (
                        <Text size="small" className="text-ink-muted">
                          TTFT: {(msg.ttftMs / 1000).toFixed(2)}s
                        </Text>
                      )}
                      {msg.latencyMs !== undefined && (
                        <Text size="small" className="text-ink-muted">
                          {t('Latency')}: {(msg.latencyMs / 1000).toFixed(2)}s
                        </Text>
                      )}
                      {msg.tokens && (
                        <Text size="small" className="text-ink-muted">
                          Tokens: {formatNumber(msg.tokens.prompt, language)} /{' '}
                          {formatNumber(msg.tokens.completion, language)}
                        </Text>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="small"
                        variant="invisible"
                        onClick={() => void handleCopyText(msg.content)}
                      >
                        {t('Copy')}
                      </Button>
                      <Button
                        type="button"
                        size="small"
                        variant="invisible"
                        disabled={isGenerating}
                        onClick={() => handleDeleteMessage(msg.id)}
                      >
                        {t('Delete')}
                      </Button>
                    </div>
                  </div>

                  {msg.reasoning && (
                    <details className="bg-surface-subtle mb-2 rounded border border-line px-3 py-2 text-xs">
                      <summary className="cursor-pointer font-medium text-ink-muted">
                        {t('Reasoning')}
                      </summary>
                      <pre className="mt-1.5 font-sans whitespace-pre-wrap text-ink-muted">
                        {msg.reasoning}
                      </pre>
                    </details>
                  )}

                  {msg.error ? (
                    <Text size="small" className="text-danger-fg">
                      {msg.error}
                    </Text>
                  ) : (
                    <div className="text-sm whitespace-pre-wrap text-ink">
                      {msg.content || (isGenerating ? '...' : '')}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={handleSubmit}
            className="mt-4 space-y-2 border-t border-line pt-3"
          >
            <Textarea
              aria-label={t('Message Prompt')}
              rows={3}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder={t('Enter your message...')}
              block
            />
            <div className="flex items-center justify-end gap-2">
              {isGenerating ? (
                <Button type="button" variant="danger" onClick={handleStop}>
                  {t('Stop')}
                </Button>
              ) : (
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!promptInput.trim()}
                >
                  {t('Send')}
                </Button>
              )}
            </div>
          </form>
        </Card>
      </div>
    </div>
  );
}
