import {
  FILE_TYPE_IMAGE,
  RELAY_FORMAT_OPENAI_DECISIONS,
  TOKEN_TYPE_TOKENIZER,
  tagRelayFormat,
  type FileMeta,
  type TokenCountMeta,
} from './types.js';
import {isPlainRecord} from './util.js';

type DecisionContent = string | Record<string, unknown>[];

export type DecisionQuestion = {
  name?: string;
  instructions: DecisionContent;
} & (
  | {type: 'predicate'}
  | {type: 'choice'; choices: {value: string | boolean; description?: string}[]}
  | {type: 'score'; levels: {label: string; description?: string}[]}
);

export interface DecisionRequest {
  model: string;
  input: DecisionContent;
  questions: DecisionQuestion[];
  prompt_cache_key?: string | null;
  prompt_cache_options?: Record<string, unknown> | null;
  safety_identifier?: string | null;
}

function isContent(value: unknown): value is DecisionContent {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.every(isPlainRecord))
  );
}

function assertQuestion(
  q: unknown,
  index: number,
): asserts q is DecisionQuestion {
  const path = `questions[${index}]`;
  if (
    !isPlainRecord(q) ||
    !isContent(q.instructions) ||
    (Array.isArray(q.instructions) && !q.instructions.length)
  ) {
    throw new Error(
      `${path}.instructions must be a string or an array of content parts`,
    );
  }
  if (q.name !== undefined && typeof q.name !== 'string') {
    throw new Error(`${path}.name must be a string`);
  }
  if (q.type === 'predicate') return;
  if (q.type === 'choice') {
    if (
      !Array.isArray(q.choices) ||
      q.choices.length < 2 ||
      q.choices.length > 255
    ) {
      throw new Error(`${path}.choices must contain 2 to 255 choices`);
    }
    const values = new Set<string | boolean>();
    for (const choice of q.choices) {
      if (
        !isPlainRecord(choice) ||
        (typeof choice.value !== 'string' &&
          typeof choice.value !== 'boolean') ||
        values.has(choice.value)
      ) {
        throw new Error(
          `${path}.choices must have distinct string or boolean values`,
        );
      }
      if (
        choice.description !== undefined &&
        typeof choice.description !== 'string'
      )
        throw new Error(`${path}.choices descriptions must be strings`);
      values.add(choice.value);
    }
    return;
  }
  if (q.type === 'score') {
    if (
      !Array.isArray(q.levels) ||
      q.levels.length < 2 ||
      q.levels.length > 10 ||
      !q.levels.every(
        (level) =>
          isPlainRecord(level) &&
          typeof level.label === 'string' &&
          (level.description === undefined ||
            typeof level.description === 'string'),
      )
    ) {
      throw new Error(`${path}.levels must contain 2 to 10 labeled levels`);
    }
    return;
  }
  throw new Error(`${path}.type must be predicate, choice or score`);
}

/** Preserve native input items, typed choice values, cache controls and future fields. */
export function parseDecisionRequest(
  body: Record<string, unknown>,
): DecisionRequest {
  if (typeof body.model !== 'string' || !body.model.trim())
    throw new Error('field model is required');
  if (!isContent(body.input))
    throw new Error('field input must be a string or an array of input items');
  if (
    !Array.isArray(body.questions) ||
    !body.questions.length ||
    body.questions.length > 400
  ) {
    throw new Error('field questions must contain 1 to 400 questions');
  }
  body.questions.forEach(assertQuestion);
  if (body.stream !== undefined && body.stream !== false)
    throw new Error('Decisions does not support streaming');
  const {stream: _stream, ...request} = body;
  return tagRelayFormat(RELAY_FORMAT_OPENAI_DECISIONS, {
    ...request,
    model: body.model,
    input: body.input,
    questions: body.questions,
  });
}

/** Estimate only actual media parts. JSON evidence is opaque, even if it contains image-like keys. */
export function extractDecisionTokenCountMeta(
  request: DecisionRequest,
): TokenCountMeta {
  const files: FileMeta[] = [];
  function content(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    return value.map((part) => {
      if (!isPlainRecord(part) || part.type !== 'input_image') return part;
      // Remote images are resolved by the provider. Do not fetch URLs or tokenize base64 here.
      files.push({
        fileType: FILE_TYPE_IMAGE,
        detail: typeof part.detail === 'string' ? part.detail : 'auto',
      });
      return {type: 'input_image'};
    });
  }
  const input =
    typeof request.input === 'string'
      ? request.input
      : request.input.map((item) => ({
          ...item,
          content: content(item.content),
          output: content(item.output),
        }));
  const questions = request.questions.map((q) => ({
    ...q,
    instructions: content(q.instructions),
  }));
  return {
    combineText: JSON.stringify({input, questions}),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount: 0,
    nameCount: 0,
    toolsCount: 0,
    maxTokens: 0,
    files,
  };
}
