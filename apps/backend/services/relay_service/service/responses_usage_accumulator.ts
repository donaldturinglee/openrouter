import {
  createEmptyUsage,
  isPlainRecord,
  mergeUsageNonZero,
  usageFromResponsesUsage,
  type ResponsesStreamEvent,
  type Usage,
} from '@openrouter/relaykit';

import type {RelayInfo} from './relay_info.js';

/**
 * Host-side streaming usage & tool-call accumulator for `/v1/responses` SSE & WebSocket
 * (`new-api/service/responses_usage.go:ResponsesUsageAccumulator`).
 */
export class ResponsesUsageAccumulator {
  private readonly info: RelayInfo;
  private readonly countTokensFn: (model: string, text: string) => number;
  private started = false;
  private outputText = '';
  private usage: Usage | null = null;

  constructor(
    info: RelayInfo,
    countTokensFn: (model: string, text: string) => number,
  ) {
    this.info = info;
    this.countTokensFn = countTokensFn;
  }

  /** Returns accumulated delta text emitted so far. */
  getOutputText(): string {
    return this.outputText;
  }

  /** Observes a single parsed `ResponsesStreamEvent` frame from upstream SSE. */
  observe(event: ResponsesStreamEvent): void {
    const t = event.type ?? '';
    this.started = true;

    if (event.response?.model) {
      this.info.responseModel = {
        requested_model: this.info.originModelName,
        upstream_model: this.info.getUpstreamModelName(),
        returned_model: event.response.model,
      };
    }

    if (
      t === 'response.output_text.delta' ||
      t === 'response.function_call_arguments.delta' ||
      t === 'response.reasoning_summary_text.delta' ||
      t === 'response.reasoning_text.delta' ||
      t === 'response.refusal.delta'
    ) {
      if (typeof event.delta === 'string' && event.delta !== '') {
        this.outputText += event.delta;
      }
      return;
    }

    if (t === 'response.output_item.done' && event.item) {
      const item = event.item;
      if (item.type === 'web_search_call') {
        this.info.countBillableToolCall('web_search_call', '');
      } else if (item.type === 'file_search_call') {
        this.info.countBillableToolCall('file_search_call', '');
      } else if (item.type === 'function_call' && item.name) {
        this.info.countBillableToolCall('function_call', item.name);
      }
      return;
    }

    if (
      t === 'response.completed' ||
      t === 'response.done' ||
      t === 'response.incomplete' ||
      t === 'response.failed' ||
      t === 'response.cancelled' ||
      t === 'response.canceled'
    ) {
      if (this.info.streamStatus) {
        if (t === 'response.completed' || t === 'response.done') {
          this.info.streamStatus.responseOutcome = 'completed';
        } else if (t === 'response.incomplete') {
          this.info.streamStatus.responseOutcome = 'incomplete';
        } else if (t === 'response.failed') {
          this.info.streamStatus.responseOutcome = 'failed';
        } else {
          this.info.streamStatus.responseOutcome = 'cancelled';
        }
      }

      if (event.response?.usage) {
        const normalized = usageFromResponsesUsage(event.response.usage);
        if (!this.usage) {
          this.usage = normalized;
        } else {
          mergeUsageNonZero(this.usage, normalized);
        }
      }

      if (this.outputText === '' && Array.isArray(event.response?.output)) {
        for (const item of event.response.output) {
          if (item.type === 'message' && Array.isArray(item.content)) {
            for (const p of item.content) {
              if (typeof p.text === 'string') {
                this.outputText += p.text;
              }
            }
          } else if (
            item.type === 'function_call' &&
            typeof item.arguments === 'string'
          ) {
            this.outputText += item.arguments;
          }
        }
      }

      // Vendor-reported server_tool_use / web_search_requests override
      if (isPlainRecord(event.response?.usage)) {
        const rawU = event.response.usage as Record<string, unknown>;
        if (
          isPlainRecord(rawU.server_tool_use) &&
          typeof rawU.server_tool_use.web_search_requests === 'number'
        ) {
          this.info.setBillableToolCount(
            'web_search',
            rawU.server_tool_use.web_search_requests,
          );
        }
      }
    }
  }

  /** Finalizes and returns canonical `Usage` (estimating partial output on abandoned streams). */
  finish(): Usage {
    const out = this.usage ? {...this.usage} : createEmptyUsage();
    if (out.completion_tokens === 0 && this.outputText !== '') {
      out.completion_tokens = this.countTokensFn(
        this.info.getUpstreamModelName(),
        this.outputText,
      );
      out.output_tokens = out.completion_tokens;
    }

    const failedOutcome = this.info.streamStatus?.responseOutcome === 'failed';
    if (
      out.prompt_tokens === 0 &&
      (out.completion_tokens > 0 || (this.started && !failedOutcome))
    ) {
      out.prompt_tokens = this.info.getEstimatePromptTokens();
      out.input_tokens = out.prompt_tokens;
    }

    out.total_tokens =
      out.total_tokens > 0
        ? out.total_tokens
        : out.prompt_tokens + out.completion_tokens;
    return out;
  }
}
