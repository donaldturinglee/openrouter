import * as crypto from 'node:crypto';

import {
  quotaRoundChecked,
  type QuotaClamp,
  type QuotaSysErrorLogger,
} from '../domain/quota_math.js';

/** Token quantity parameters passed to `tiered_expr` evaluation (`pkg/billingexpr.TokenParams`). */
export interface TieredTokenParams {
  p: number;
  c: number;
  len: number;
  cr?: number;
  cc?: number;
  cc1h?: number;
  cc12h?: number;
  img?: number;
  img_cr?: number;
  img_o?: number;
  ai?: number;
  ao?: number;
  image_count?: number;
  /** Reserved for Phase 9 async task `u("key")` facts. */
  usageFacts?: Readonly<Record<string, number | string | boolean>>;
}

/** Optional HTTP request context used by `param(gjsonPath)` and `header(key)` probes. */
export interface TieredRequestContext {
  readonly body?: unknown;
  readonly rawBodyJson?: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

/** Frozen request-start snapshot for `tiered_expr` billing (`ROADMAP.md:209`). */
export interface TieredBillingSnapshot {
  readonly billingMode: 'tiered_expr';
  readonly modelName: string;
  readonly exprString: string;
  readonly exprHash: string;
  readonly quotaPerUnit: number;
  readonly estimatedPromptTokens: number;
  readonly estimatedTier: string;
  readonly estimatedBillingUnit: 'token' | 'request';
  readonly estimatedFixedPrice?: number;
  readonly estimatedImageCount?: number;
  readonly requestContext?: TieredRequestContext;
}

/** Output produced by evaluating a `tiered_expr` expression. */
export interface TieredEvalResult {
  readonly rawCost: number;
  readonly matchedTier: string;
  readonly billingUnit: 'token' | 'request';
  readonly fixedPrice?: number;
  readonly imageCount?: number;
}

/** Raw usage input passed to `resolveAutoExcludedTokenParams` (`ROADMAP.md:307`). */
export interface RawUsageForAutoExclusion {
  readonly isClaudeSemantic: boolean;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly cacheCreation5mTokens?: number;
  readonly cacheCreation1hTokens?: number;
  readonly cacheCreation12hTokens?: number;
  readonly imageInputTokens?: number;
  readonly cachedImageInputTokens?: number;
  readonly imageOutputTokens?: number;
  readonly audioInputTokens?: number;
  readonly audioOutputTokens?: number;
  readonly imageCount?: number;
}

const CHAT_TOKEN_VARS = new Set([
  'p',
  'c',
  'len',
  'cr',
  'cc',
  'cc1h',
  'cc12h',
  'img',
  'img_cr',
  'img_o',
  'ai',
  'ao',
  'image_count',
]);

const SUPPORTED_USER_FUNCS = new Set([
  'tier',
  'fixed',
  'param',
  'header',
  'has',
  'max',
  'min',
  'abs',
  'ceil',
  'floor',
  'hour',
  'minute',
  'weekday',
  'month',
  'day',
  'u',
]);

/** 7 smoke-test token vectors (`ROADMAP.md:307`). */
export const SMOKE_TEST_TOKEN_VECTORS: readonly TieredTokenParams[] = [
  {p: 0, c: 0, len: 0},
  {p: 1_000, c: 500, len: 1_000},
  {p: 300_000, c: 20_000, len: 300_000},
  {p: 2_000, c: 1_000, len: 5_000, cr: 1_500, cc: 1_000, cc1h: 500},
  {p: 4_000, c: 1_000, len: 8_000, cr: 2_000, cc: 1_200, cc12h: 800},
  {
    p: 1_500,
    c: 800,
    len: 3_000,
    cr: 600,
    img: 900,
    img_cr: 300,
    img_o: 400,
    image_count: 2,
  },
  {p: 1_000, c: 1_000, len: 2_000, ai: 1_000, ao: 800},
];

/** 2 sample request contexts paired with the 7 token vectors (`7 × 2 = 14` runs, `ROADMAP.md:307`). */
export const SMOKE_TEST_SAMPLE_REQUESTS: readonly TieredRequestContext[] = [
  {body: {}, headers: {}},
  {
    body: {
      model: 'gpt-4o',
      stream: true,
      quality: 'hd',
      size: '1024x1792',
      resolution: '4k',
      service_tier: 'flex',
      n: 2,
      messages: [{role: 'user', content: 'hello'}],
    },
    headers: {
      'user-agent': 'OpenRouter-SmokeTest/1.0',
      'x-service-tier': 'priority',
    },
  },
];

interface Span {
  readonly start: number;
  readonly end: number;
}

type Token =
  | ({kind: 'number'; value: number} & Span)
  | ({kind: 'string'; value: string} & Span)
  | ({kind: 'ident'; value: string} & Span)
  | ({kind: 'op'; value: string} & Span)
  | ({kind: 'punct'; value: '(' | ')' | ',' | '?' | ':'} & Span)
  | ({kind: 'eof'} & Span);

function stripAndValidateVersionPrefix(raw: string): string {
  const trimmed = raw.trim();
  const versionMatch = /^v(\d+):(.*)$/s.exec(trimmed);
  if (!versionMatch) {
    return trimmed;
  }
  if (versionMatch[1] !== '1') {
    throw new Error(
      `Unsupported billing expression version "v${versionMatch[1]}:" (expected "v1:")`,
    );
  }
  return versionMatch[2]!;
}

function tokenizeExpr(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === '?' || ch === ':') {
      tokens.push({kind: 'punct', value: ch, start: i, end: i + 1});
      i += 1;
      continue;
    }
    const twoChar = expr.slice(i, i + 2);
    if (
      twoChar === '<=' ||
      twoChar === '>=' ||
      twoChar === '==' ||
      twoChar === '!=' ||
      twoChar === '&&' ||
      twoChar === '||'
    ) {
      tokens.push({kind: 'op', value: twoChar, start: i, end: i + 2});
      i += 2;
      continue;
    }
    if (
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '/' ||
      ch === '<' ||
      ch === '>' ||
      ch === '!'
    ) {
      tokens.push({kind: 'op', value: ch, start: i, end: i + 1});
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i += 1;
      let str = '';
      while (i < expr.length && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          i += 1;
          const esc = expr[i]!;
          str +=
            esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
        } else {
          str += expr[i]!;
        }
        i += 1;
      }
      if (expr[i] !== quote) {
        throw new Error('Unterminated string literal in billing expression');
      }
      i += 1;
      tokens.push({kind: 'string', value: str, start, end: i});
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      let numStr = '';
      let dotCount = 0;
      while (
        i < expr.length &&
        ((expr[i]! >= '0' && expr[i]! <= '9') || expr[i] === '.')
      ) {
        if (expr[i] === '.') {
          dotCount += 1;
          if (dotCount > 1) {
            throw new Error(`Invalid numeric literal "${numStr}."`);
          }
        }
        numStr += expr[i]!;
        i += 1;
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid numeric literal "${numStr}"`);
      }
      tokens.push({kind: 'number', value: parsed, start, end: i});
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      let ident = '';
      while (
        i < expr.length &&
        ((expr[i]! >= 'a' && expr[i]! <= 'z') ||
          (expr[i]! >= 'A' && expr[i]! <= 'Z') ||
          (expr[i]! >= '0' && expr[i]! <= '9') ||
          expr[i] === '_')
      ) {
        ident += expr[i]!;
        i += 1;
      }
      if (ident === '_trace' || ident === '_trace_int') {
        throw new Error(`Reserved identifier "${ident}" is not allowed`);
      }
      tokens.push({kind: 'ident', value: ident, start, end: i});
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in billing expression`);
  }

  tokens.push({kind: 'eof', start: expr.length, end: expr.length});
  return tokens;
}

type AstNode =
  | ({kind: 'num'; value: number} & Span)
  | ({kind: 'str'; value: string} & Span)
  | ({kind: 'bool'; value: boolean} & Span)
  | ({kind: 'var'; name: string} & Span)
  | ({kind: 'unary'; op: string; arg: AstNode} & Span)
  | ({kind: 'binary'; op: string; left: AstNode; right: AstNode} & Span)
  | ({kind: 'ternary'; cond: AstNode; truthy: AstNode; falsy: AstNode} & Span)
  | ({kind: 'call'; name: string; args: AstNode[]} & Span);

class ExprParser {
  private pos = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token {
    return (
      this.tokens[this.pos] ?? {
        kind: 'eof',
        start: 0,
        end: 0,
      }
    );
  }

  private next(): Token {
    const tok = this.peek();
    this.pos += 1;
    return tok;
  }

  private expectPunct(val: '(' | ')' | ',' | '?' | ':'): Token {
    const tok = this.next();
    if (tok.kind !== 'punct' || tok.value !== val) {
      throw new Error(`Expected "${val}" in billing expression`);
    }
    return tok;
  }

  parseFull(): AstNode {
    const node = this.parseTernary();
    if (this.peek().kind !== 'eof') {
      throw new Error('Unexpected trailing tokens in billing expression');
    }
    return node;
  }

  private parseTernary(): AstNode {
    const cond = this.parseOr();
    const nextTok = this.peek();
    if (nextTok.kind === 'punct' && nextTok.value === '?') {
      this.next();
      const truthy = this.parseTernary();
      this.expectPunct(':');
      const falsy = this.parseTernary();
      return {
        kind: 'ternary',
        cond,
        truthy,
        falsy,
        start: cond.start,
        end: falsy.end,
      };
    }
    return cond;
  }

  private parseOr(): AstNode {
    let left = this.parseAnd();
    while (true) {
      const tok = this.peek();
      if (tok.kind !== 'op' || tok.value !== '||') {
        break;
      }
      this.next();
      const right = this.parseAnd();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseAnd(): AstNode {
    let left = this.parseEquality();
    while (true) {
      const tok = this.peek();
      if (tok.kind !== 'op' || tok.value !== '&&') {
        break;
      }
      this.next();
      const right = this.parseEquality();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseEquality(): AstNode {
    let left = this.parseComparison();
    while (true) {
      const tok = this.peek();
      if (tok.kind !== 'op' || (tok.value !== '==' && tok.value !== '!=')) {
        break;
      }
      this.next();
      const right = this.parseComparison();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseComparison(): AstNode {
    let left = this.parseAdditive();
    while (true) {
      const tok = this.peek();
      if (
        tok.kind !== 'op' ||
        (tok.value !== '<' &&
          tok.value !== '<=' &&
          tok.value !== '>' &&
          tok.value !== '>=')
      ) {
        break;
      }
      this.next();
      const right = this.parseAdditive();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative();
    while (true) {
      const tok = this.peek();
      if (tok.kind !== 'op' || (tok.value !== '+' && tok.value !== '-')) {
        break;
      }
      this.next();
      const right = this.parseMultiplicative();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseMultiplicative(): AstNode {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      if (tok.kind !== 'op' || (tok.value !== '*' && tok.value !== '/')) {
        break;
      }
      this.next();
      const right = this.parseUnary();
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right,
        start: left.start,
        end: right.end,
      };
    }
    return left;
  }

  private parseUnary(): AstNode {
    const tok = this.peek();
    if (
      tok.kind === 'op' &&
      (tok.value === '-' || tok.value === '+' || tok.value === '!')
    ) {
      this.next();
      const arg = this.parseUnary();
      return {
        kind: 'unary',
        op: tok.value,
        arg,
        start: tok.start,
        end: arg.end,
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): AstNode {
    const tok = this.next();
    if (tok.kind === 'number') {
      return {kind: 'num', value: tok.value, start: tok.start, end: tok.end};
    }
    if (tok.kind === 'string') {
      return {kind: 'str', value: tok.value, start: tok.start, end: tok.end};
    }
    if (tok.kind === 'punct' && tok.value === '(') {
      const inner = this.parseTernary();
      const close = this.expectPunct(')');
      return {...inner, start: tok.start, end: close.end};
    }
    if (tok.kind === 'ident') {
      if (tok.value === 'true' || tok.value === 'false') {
        return {
          kind: 'bool',
          value: tok.value === 'true',
          start: tok.start,
          end: tok.end,
        };
      }
      const openParen = this.peek();
      if (openParen.kind === 'punct' && openParen.value === '(') {
        this.next();
        const args: AstNode[] = [];
        const closeCheck = this.peek();
        if (!(closeCheck.kind === 'punct' && closeCheck.value === ')')) {
          args.push(this.parseTernary());
          while (true) {
            const commaTok = this.peek();
            if (commaTok.kind !== 'punct' || commaTok.value !== ',') {
              break;
            }
            this.next();
            args.push(this.parseTernary());
          }
        }
        const close = this.expectPunct(')');
        validateFunctionCallSyntax(tok.value, args);
        return {
          kind: 'call',
          name: tok.value,
          args,
          start: tok.start,
          end: close.end,
        };
      }
      if (!CHAT_TOKEN_VARS.has(tok.value)) {
        throw new Error(`Unknown billing variable "${tok.value}"`);
      }
      return {kind: 'var', name: tok.value, start: tok.start, end: tok.end};
    }
    throw new Error('Unexpected token in billing expression');
  }
}

function validateFunctionCallSyntax(
  name: string,
  args: readonly AstNode[],
): void {
  if (!SUPPORTED_USER_FUNCS.has(name)) {
    throw new Error(`Unsupported function "${name}"`);
  }
  switch (name) {
    case 'fixed':
      if (
        args.length !== 1 ||
        args[0]?.kind !== 'num' ||
        !Number.isFinite(args[0].value) ||
        args[0].value < 0
      ) {
        throw new Error(
          'fixed(amount) requires a single finite non-negative numeric literal',
        );
      }
      break;
    case 'tier':
      if (args.length !== 2 || args[0]?.kind !== 'str') {
        throw new Error(
          'tier(name, value) requires a string literal tier name and a numeric expression',
        );
      }
      break;
    case 'param':
    case 'header':
      if (
        args.length !== 1 ||
        args[0]?.kind !== 'str' ||
        args[0].value.trim() === ''
      ) {
        throw new Error(
          `${name}(key) requires a single non-empty string literal argument`,
        );
      }
      break;
    case 'has':
      if (args.length !== 2) {
        throw new Error('has(src, substr) requires 2 arguments');
      }
      break;
    case 'u':
      if (
        args.length !== 1 ||
        args[0]?.kind !== 'str' ||
        args[0].value.trim() === ''
      ) {
        throw new Error(
          'u("key") requires a single non-empty string literal argument',
        );
      }
      break;
    case 'abs':
    case 'ceil':
    case 'floor':
      if (args.length !== 1) {
        throw new Error(`${name}(x) requires 1 argument`);
      }
      break;
    case 'max':
    case 'min':
      if (args.length < 1) {
        throw new Error(`${name}(...) requires at least 1 argument`);
      }
      break;
    case 'hour':
    case 'minute':
    case 'weekday':
    case 'month':
    case 'day':
      if (args.length > 1 || (args.length === 1 && args[0]?.kind !== 'str')) {
        throw new Error(
          `${name}([timezone]) accepts at most 1 string literal timezone argument`,
        );
      }
      break;
    default:
      break;
  }
}

function astContainsCall(node: AstNode, targetName: string): boolean {
  switch (node.kind) {
    case 'call':
      return (
        node.name === targetName ||
        node.args.some((arg) => astContainsCall(arg, targetName))
      );
    case 'unary':
      return astContainsCall(node.arg, targetName);
    case 'binary':
      return (
        astContainsCall(node.left, targetName) ||
        astContainsCall(node.right, targetName)
      );
    case 'ternary':
      return (
        astContainsCall(node.cond, targetName) ||
        astContainsCall(node.truthy, targetName) ||
        astContainsCall(node.falsy, targetName)
      );
    default:
      return false;
  }
}

function isImageCount(node: AstNode): boolean {
  return node.kind === 'var' && node.name === 'image_count';
}

/**
 * Validates `fixed(amount)` usage on the pre-optimization AST (`ROADMAP.md:304, 328`):
 * - A per-image price can be combined with the delivered image count.
 * - Validated before any optimization/evaluation so dead branches (`0 == 1 ? fixed(1) * p : fixed(1)`) cannot bypass it.
 */
function validateFixedUsagePreOptimization(rawAst: AstNode): void {
  if (!astContainsCall(rawAst, 'fixed')) {
    return;
  }

  const checkFixedTree = (node: AstNode): void => {
    switch (node.kind) {
      case 'call':
        if (node.name === 'fixed') {
          return;
        }
        if (node.name === 'tier') {
          checkFixedTree(node.args[1]!);
          return;
        }
        throw new Error(
          `fixed() is leaf-only and cannot be nested inside ${node.name}()`,
        );
      case 'ternary':
        if (astContainsCall(node.cond, 'fixed')) {
          throw new Error('fixed() cannot be used inside a ternary condition');
        }
        if (exprTreeUsesChatVars(node.cond)) {
          throw new Error(
            'fixed() ternary conditions cannot depend on token variables',
          );
        }
        checkFixedTree(node.truthy);
        checkFixedTree(node.falsy);
        return;
      case 'binary':
        if (node.op === '*') {
          const leftHasFixed = astContainsCall(node.left, 'fixed');
          const rightHasFixed = astContainsCall(node.right, 'fixed');
          if (leftHasFixed && !rightHasFixed && isImageCount(node.right)) {
            checkFixedTree(node.left);
            return;
          }
          if (rightHasFixed && !leftHasFixed && isImageCount(node.left)) {
            checkFixedTree(node.right);
            return;
          }
        }
        throw new Error('fixed() can only be combined with image_count');
      default:
        throw new Error(
          'fixed() cannot be mixed with non-fixed expressions or arithmetic',
        );
    }
  };

  checkFixedTree(rawAst);
}

function exprTreeUsesChatVars(node: AstNode): boolean {
  switch (node.kind) {
    case 'var':
      return CHAT_TOKEN_VARS.has(node.name);
    case 'call':
      return node.args.some(exprTreeUsesChatVars);
    case 'unary':
      return exprTreeUsesChatVars(node.arg);
    case 'binary':
      return (
        exprTreeUsesChatVars(node.left) || exprTreeUsesChatVars(node.right)
      );
    case 'ternary':
      return (
        exprTreeUsesChatVars(node.cond) ||
        exprTreeUsesChatVars(node.truthy) ||
        exprTreeUsesChatVars(node.falsy)
      );
    default:
      return false;
  }
}

interface CompiledExprEntry {
  readonly exprHash: string;
  readonly rawAst: AstNode;
  readonly usedVars: ReadonlySet<string>;
  readonly usedUsageKeys: ReadonlySet<string>;
  readonly usesChatQuantities: boolean;
  readonly usesFixedPricing: boolean;
}

const COMPILED_CACHE = new Map<string, CompiledExprEntry>();

function collectUsedIdentifiers(rawAst: AstNode): Set<string> {
  const vars = new Set<string>();
  const visit = (node: AstNode): void => {
    switch (node.kind) {
      case 'var':
        vars.add(node.name);
        break;
      case 'call':
        vars.add(node.name);
        node.args.forEach(visit);
        break;
      case 'unary':
        visit(node.arg);
        break;
      case 'binary':
        visit(node.left);
        visit(node.right);
        break;
      case 'ternary':
        visit(node.cond);
        visit(node.truthy);
        visit(node.falsy);
        break;
      default:
        break;
    }
  };
  visit(rawAst);
  return vars;
}

function collectUsageKeys(rawAst: AstNode): Set<string> {
  const keys = new Set<string>();
  const visit = (node: AstNode): void => {
    switch (node.kind) {
      case 'call':
        if (node.name === 'u' && node.args[0]?.kind === 'str') {
          keys.add(node.args[0].value);
        }
        node.args.forEach(visit);
        break;
      case 'unary':
        visit(node.arg);
        break;
      case 'binary':
        visit(node.left);
        visit(node.right);
        break;
      case 'ternary':
        visit(node.cond);
        visit(node.truthy);
        visit(node.falsy);
        break;
      default:
        break;
    }
  };
  visit(rawAst);
  return keys;
}

function compileCached(exprStr: string): CompiledExprEntry {
  const exprHash = computeExprHash(exprStr);
  const existing = COMPILED_CACHE.get(exprHash);
  if (existing) {
    // Refresh insertion order for 256-entry LRU retention.
    COMPILED_CACHE.delete(exprHash);
    COMPILED_CACHE.set(exprHash, existing);
    return existing;
  }

  const stripped = stripAndValidateVersionPrefix(exprStr);
  if (stripped === '') {
    throw new Error('billing expression is required');
  }
  const rawAst = new ExprParser(tokenizeExpr(stripped)).parseFull();
  validateFixedUsagePreOptimization(rawAst);

  const entry: CompiledExprEntry = {
    exprHash,
    rawAst,
    usedVars: collectUsedIdentifiers(rawAst),
    usedUsageKeys: collectUsageKeys(rawAst),
    usesChatQuantities: exprTreeUsesChatVars(rawAst),
    usesFixedPricing: astContainsCall(rawAst, 'fixed'),
  };

  if (COMPILED_CACHE.size >= 256) {
    const oldestKey = COMPILED_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      COMPILED_CACHE.delete(oldestKey);
    }
  }
  COMPILED_CACHE.set(exprHash, entry);
  return entry;
}

export type TokenRates = Partial<
  Record<'p' | 'c' | 'cr' | 'cc' | 'cc1h' | 'cc12h', number>
>;

/** Upper bound of the shorter range, including the last whole token in it. */
function shortContextMax(condition: AstNode): number | undefined {
  if (condition.kind !== 'binary') return;
  const {left, right, op} = condition;
  const reversed = left.kind === 'num';
  const length = reversed ? right : left;
  const value = reversed ? left : right;
  if (length.kind !== 'var' || length.name !== 'len' || value.kind !== 'num')
    return;
  if (!['<', '<=', '>', '>='].includes(op)) return;
  const inclusive = reversed
    ? op === '>=' || op === '<'
    : op === '<=' || op === '>';
  const max = inclusive ? Math.floor(value.value) : Math.ceil(value.value) - 1;
  return max >= 0 && Number.isSafeInteger(max + 1) ? max : undefined;
}

/**
 * Project only linear, per-token prices with at most one length boundary.
 * Time, request, and non-linear formulas do not have a single pair of rates.
 * Use the billing evaluator for the actual coefficients, including explicit zeroes.
 */
export function describeTokenTiers(expression: string):
  | {
      rates: TokenRates;
      long?: {above: number; rates: TokenRates};
    }
  | undefined {
  const {rawAst, usedVars} = compileCached(expression);
  let above: number | undefined;
  const linear = (node: AstNode): boolean => {
    switch (node.kind) {
      case 'num':
        return true;
      case 'var':
        return node.name !== 'len' && node.name !== 'image_count';
      case 'call':
        return (
          node.name === 'tier' &&
          node.args.length === 2 &&
          linear(node.args[1]!)
        );
      case 'binary':
        if (node.op === '+' || node.op === '-')
          return linear(node.left) && linear(node.right);
        if (node.op === '*' && node.left.kind === 'num')
          return linear(node.right);
        return (
          (node.op === '*' || node.op === '/') &&
          node.right.kind === 'num' &&
          linear(node.left)
        );
      case 'ternary': {
        const max = shortContextMax(node.cond);
        if (max === undefined || (above !== undefined && above !== max))
          return false;
        above = max;
        return linear(node.truthy) && linear(node.falsy);
      }
      default:
        return false;
    }
  };
  if (!linear(rawAst)) return;
  const ratesAt = (len: number): TokenRates | undefined => {
    const base = {p: 0, c: 0, len};
    if (evaluateTieredExpr(expression, base).rawCost !== 0) return;
    const rates: TokenRates = {};
    for (const key of ['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h'] as const) {
      if (!usedVars.has(key)) continue;
      const value = evaluateTieredExpr(expression, {...base, [key]: 1}).rawCost;
      if (!Number.isFinite(value) || value < 0) return;
      rates[key] = value;
    }
    return rates;
  };
  const rates = ratesAt(0);
  if (!rates) return;
  if (above === undefined) return {rates};
  const long = ratesAt(above + 1);
  if (long) return {rates, long: {above, rates: long}};
}

/** Splits a gjson dot path (`a.b.0.c`, `a\.b.c`, `messages.#`) into segments. */
function splitGjsonPath(rawPath: string): string[] {
  const segments: string[] = [];
  let cur = '';
  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i]!;
    if (ch === '\\' && i + 1 < rawPath.length) {
      cur += rawPath[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '.') {
      segments.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments.filter((s) => s !== '');
}

/** Evaluates a gjson dot-path lookup on a request JSON payload (`param(gjsonPath)`). */
export function lookupGjsonPath(
  source: unknown,
  rawPath: string,
): string | number | boolean {
  if (source === null || source === undefined || rawPath.trim() === '') {
    return '';
  }
  let root: unknown = source;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root) as unknown;
    } catch {
      return '';
    }
  }
  const segments = splitGjsonPath(rawPath.trim());
  let current: unknown = root;

  for (const seg of segments) {
    if (current === null || current === undefined) {
      return '';
    }
    if (Array.isArray(current)) {
      if (seg === '#') {
        return current.length;
      }
      if (/^\d+$/.test(seg)) {
        current = current[Number(seg)];
        continue;
      }
      // Map projection across array elements (`items.#.type` / `messages.role`)
      current = current
        .map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? (item as Record<string, unknown>)[seg]
            : undefined,
        )
        .filter((v) => v !== undefined);
      continue;
    }
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (seg === '#') {
        return Object.keys(rec).length;
      }
      current = rec[seg];
      continue;
    }
    return '';
  }

  if (
    typeof current === 'string' ||
    typeof current === 'number' ||
    typeof current === 'boolean'
  ) {
    return current;
  }
  if (current === null || current === undefined) {
    return '';
  }
  return JSON.stringify(current);
}

function lookupHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | string[] | undefined>> | undefined,
  key: string,
): string {
  if (!headers || !key) {
    return '';
  }
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) {
        return v[0] ?? '';
      }
      return v ?? '';
    }
  }
  return '';
}

function resolveTimezonePart(
  part: 'hour' | 'minute' | 'weekday' | 'month' | 'day',
  tzRaw: string,
  nowMs: number,
): number {
  let timeZone = tzRaw.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', {timeZone});
  } catch {
    timeZone = 'UTC';
  }
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const lookup = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  switch (part) {
    case 'hour': {
      const h = Number(lookup('hour'));
      return h === 24 ? 0 : h;
    }
    case 'minute':
      return Number(lookup('minute'));
    case 'month':
      return Number(lookup('month'));
    case 'day':
      return Number(lookup('day'));
    case 'weekday': {
      const wd = lookup('weekday');
      const map: Record<string, number> = {
        Sun: 0,
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6,
      };
      return map[wd] ?? 0;
    }
    default:
      return 0;
  }
}

/** Computes a deterministic SHA-256 hex digest of a billing expression string. */
export function computeExprHash(exprStr: string): string {
  return crypto.createHash('sha256').update(exprStr, 'utf8').digest('hex');
}

/** Compiles a `tiered_expr` string and caches its AST (`CompileFromCache`). */
export function compileTieredExpr(exprStr: string): void {
  if (exprStr.trim() === '') {
    throw new Error('billing expression is required');
  }
  compileCached(exprStr);
}

/**
 * Validates syntax, pre-optimization `fixed()` constraints, reserved `_trace` ban,
 * and runs 7 token smoke-test vectors × 2 sample requests (`ROADMAP.md:307`).
 */
export function validateTieredExprSyntax(exprStr: string): void {
  if (exprStr.trim() === '') {
    throw new Error('billing expression is required');
  }
  const compiled = compileCached(exprStr);
  if (compiled.usedUsageKeys.size > 0) {
    throw new Error(
      `expression references usage keys [${Array.from(compiled.usedUsageKeys).sort().join(', ')}] without a task usage schema`,
    );
  }
  for (const sampleTokens of SMOKE_TEST_TOKEN_VECTORS) {
    for (const sampleReq of SMOKE_TEST_SAMPLE_REQUESTS) {
      const out = evaluateTieredExpr(
        exprStr,
        sampleTokens,
        Date.now(),
        sampleReq,
      );
      if (!Number.isFinite(out.rawCost) || out.rawCost < 0) {
        throw new Error(
          `expression produced invalid output ${out.rawCost} on smoke vector`,
        );
      }
    }
  }
}

/** Alias for `validateTieredExprSyntax` (`SmokeTestExpr`). */
export const smokeTestTieredExpr = validateTieredExprSyntax;

/** Collects all variable/function identifiers referenced inside `exprStr` (`UsedVars`). */
export function exprUsedVars(exprStr: string): Set<string> {
  return new Set(compileCached(exprStr).usedVars);
}

/** Collects literal string keys passed to `u("key")` calls inside `exprStr` (`UsedUsageKeys`). */
export function exprUsedUsageKeys(exprStr: string): Set<string> {
  return new Set(compileCached(exprStr).usedUsageKeys);
}

/** Reports whether `exprStr` references any chat token or `image_count` variable (`UsesChatQuantities`). */
export function exprUsesChatQuantities(exprStr: string): boolean {
  return compileCached(exprStr).usesChatQuantities;
}

/** Reports whether the AST of `exprStr` contains any `fixed(...)` leaf. */
export function exprUsesFixedPricing(exprStr: string): boolean {
  return compileCached(exprStr).usesFixedPricing;
}

/**
 * Performs AST auto-exclusion across OpenAI and Anthropic usage semantics (`ROADMAP.md:303, 307`):
 * - Never reduces `len` (`prompt_tokens` for OpenAI; `input + cr + cc + cc1h` for Claude).
 * - Splits out referenced subcategories or counts writes without a distinct duration price once at the standard price.
 * - Clamps `p >= 0` and `c >= 0`.
 * - For non-Claude usage when `exprStr` references `img_cr` and upstream reports cached image tokens,
 *   runs subset consistency check (`img_cr <= cr`, `img_cr <= img`, `cr + img - img_cr <= promptTokens`)
 *   and subtracts `img_cr` from both `cr` and `img`, falling back to aggregate `cr` if inconsistent.
 */
export function resolveAutoExcludedTokenParams(
  exprStr: string,
  raw: RawUsageForAutoExclusion,
): TieredTokenParams {
  const used = compileCached(exprStr).usedVars;

  const rawPrompt = Math.max(0, raw.promptTokens);
  const rawCompletion = Math.max(0, raw.completionTokens);
  const rawCr = Math.max(0, raw.cacheReadTokens ?? 0);
  const rawCc5m = Math.max(0, raw.cacheCreation5mTokens ?? 0);
  const rawCc1h = Math.max(0, raw.cacheCreation1hTokens ?? 0);
  const rawCc12h = raw.isClaudeSemantic
    ? 0
    : Math.max(0, raw.cacheCreation12hTokens ?? 0);
  const rawCcTotal = Math.max(
    0,
    raw.cacheCreationTokens ?? 0,
    rawCc5m + rawCc1h + rawCc12h,
  );
  const ccBase = Math.max(0, rawCcTotal - rawCc1h - rawCc12h);

  const rawImg = Math.max(0, raw.imageInputTokens ?? 0);
  const rawImgCr = Math.max(0, raw.cachedImageInputTokens ?? 0);
  const rawImgO = Math.max(0, raw.imageOutputTokens ?? 0);
  const rawAi = Math.max(0, raw.audioInputTokens ?? 0);
  const rawAo = Math.max(0, raw.audioOutputTokens ?? 0);

  // `len` is NEVER reduced by auto-exclusion (`ROADMAP.md:303`)
  const contextLen = raw.isClaudeSemantic
    ? rawPrompt + rawCr + ccBase + rawCc1h
    : rawPrompt;

  let p = rawPrompt;
  let effectiveCr = rawCr;
  let effectiveImg = rawImg;
  let effectiveImgCr = 0;
  let effectiveCc = 0;
  let effectiveCc1h = 0;
  let effectiveCc12h = 0;

  if (raw.isClaudeSemantic) {
    // Anthropic: `rawPrompt` (`input_tokens`) is ALREADY exclusive of `cr` and `ccTotal`.
    if (!used.has('cr')) {
      p += rawCr;
    } else {
      effectiveCr = rawCr;
    }

    if (used.has('cc')) {
      effectiveCc = ccBase + (used.has('cc1h') ? 0 : rawCc1h);
      effectiveCc1h = used.has('cc1h') ? rawCc1h : 0;
    } else if (used.has('cc1h')) {
      p += ccBase;
      effectiveCc1h = rawCc1h;
    } else {
      p += ccBase + rawCc1h;
    }

    if (used.has('img')) {
      p -= rawImg;
    }
    if (used.has('ai')) {
      p -= rawAi;
    }
  } else {
    // OpenAI / non-Claude: `rawPrompt` (`prompt_tokens`) INCLUDES `cr`, `ccTotal`, `img`, `ai`.
    if (used.has('img_cr') && rawImgCr > 0) {
      const subsetConsistent =
        rawImgCr <= rawCr &&
        rawImgCr <= rawImg &&
        rawCr + rawImg - rawImgCr <= rawPrompt;
      if (subsetConsistent) {
        effectiveImgCr = rawImgCr;
        effectiveCr = rawCr - rawImgCr;
        effectiveImg = rawImg - rawImgCr;
      } else {
        // Subset consistency check failed: fall back to aggregate `cr` (`ROADMAP.md:307`).
        effectiveImgCr = 0;
        effectiveCr = rawCr;
        effectiveImg = rawImg;
      }
    }

    if (used.has('cr')) {
      p -= effectiveCr;
    }
    if (used.has('img')) {
      p -= effectiveImg;
    }
    if (used.has('img_cr')) {
      p -= effectiveImgCr;
    }
    if (used.has('ai')) {
      p -= rawAi;
    }

    if (used.has('cc')) {
      p -= rawCcTotal;
      effectiveCc =
        ccBase +
        (used.has('cc1h') ? 0 : rawCc1h) +
        (used.has('cc12h') ? 0 : rawCc12h);
      effectiveCc1h = used.has('cc1h') ? rawCc1h : 0;
      effectiveCc12h = used.has('cc12h') ? rawCc12h : 0;
    } else {
      if (used.has('cc1h')) {
        p -= rawCc1h;
        effectiveCc1h = rawCc1h;
      }
      if (used.has('cc12h')) {
        p -= rawCc12h;
        effectiveCc12h = rawCc12h;
      }
    }
  }

  let c = rawCompletion;
  const effectiveImgO = used.has('img_o') ? rawImgO : 0;
  const effectiveAo = used.has('ao') ? rawAo : 0;
  if (used.has('img_o')) {
    c -= rawImgO;
  }
  if (used.has('ao')) {
    c -= rawAo;
  }

  return {
    p: Math.max(0, p),
    c: Math.max(0, c),
    len: Math.max(0, contextLen),
    cr: used.has('cr') ? effectiveCr : 0,
    cc: used.has('cc') ? effectiveCc : 0,
    cc1h: used.has('cc1h') ? effectiveCc1h : 0,
    cc12h: used.has('cc12h') ? effectiveCc12h : 0,
    img: used.has('img') ? effectiveImg : 0,
    img_cr: used.has('img_cr') ? effectiveImgCr : 0,
    img_o: effectiveImgO,
    ai: used.has('ai') ? rawAi : 0,
    ao: effectiveAo,
    image_count: raw.imageCount ?? 1,
  };
}

/**
 * Two unit conversions (`quotaConversion`, `ROADMAP.md:306`):
 * - `'token'` (`$/1M tokens`): `(exprOutput / 1_000_000) * quotaPerUnit`
 * - `'task_usd'` (direct USD for Phase 9 `u()` expressions): `exprOutput * quotaPerUnit`
 */
export function convertExprCostToQuotaChecked(params: {
  rawCost: number;
  quotaPerUnit: number;
  mode?: 'token' | 'task_usd';
  onSysError?: QuotaSysErrorLogger;
}): {quota: number; clamp: QuotaClamp | null} {
  const rawQuota =
    params.mode === 'task_usd'
      ? params.rawCost * params.quotaPerUnit
      : (params.rawCost / 1_000_000) * params.quotaPerUnit;
  const rounded = quotaRoundChecked(rawQuota, params.onSysError);
  return {
    quota: rounded.quota,
    clamp: rounded.clamp,
  };
}

/** Evaluates a `tiered_expr` safely against `tokens` and optional `requestContext` with zero dynamic code generation. */
export function evaluateTieredExpr(
  exprStr: string,
  tokens: TieredTokenParams,
  nowMs: number = Date.now(),
  requestContext?: TieredRequestContext,
): TieredEvalResult {
  const compiled = compileCached(exprStr);
  let matchedTier = 'default';
  let billingUnit: 'token' | 'request' = 'token';
  let fixedPrice: number | undefined;
  let usedImageCount = false;

  const bodySource =
    requestContext?.body !== undefined
      ? requestContext.body
      : requestContext?.rawBodyJson;

  const evalVal = (node: AstNode): number | string | boolean => {
    switch (node.kind) {
      case 'num':
        return node.value;
      case 'str':
        return node.value;
      case 'bool':
        return node.value;
      case 'var': {
        if (node.name === 'image_count') {
          usedImageCount = true;
          return tokens.image_count ?? 1;
        }
        const rec = tokens as unknown as Record<string, number | undefined>;
        return rec[node.name] ?? 0;
      }
      case 'unary': {
        const v = evalVal(node.arg);
        if (node.op === '!') {
          return !v;
        }
        const n = Number(v);
        return node.op === '-' ? -n : n;
      }
      case 'ternary': {
        const cond = evalVal(node.cond);
        return cond ? evalVal(node.truthy) : evalVal(node.falsy);
      }
      case 'binary': {
        if (node.op === '&&') {
          const l = evalVal(node.left);
          return l ? Boolean(evalVal(node.right)) : false;
        }
        if (node.op === '||') {
          const l = evalVal(node.left);
          return l ? true : Boolean(evalVal(node.right));
        }
        const l = evalVal(node.left);
        const r = evalVal(node.right);
        switch (node.op) {
          case '==':
            return l === r;
          case '!=':
            return l !== r;
          case '<':
            return Number(l) < Number(r);
          case '<=':
            return Number(l) <= Number(r);
          case '>':
            return Number(l) > Number(r);
          case '>=':
            return Number(l) >= Number(r);
          case '+':
            return Number(l) + Number(r);
          case '-':
            return Number(l) - Number(r);
          case '*':
            return Number(l) * Number(r);
          case '/': {
            const denom = Number(r);
            if (denom === 0) {
              throw new Error('Division by zero in billing expression');
            }
            return Number(l) / denom;
          }
          default:
            throw new Error(`Unsupported operator "${node.op}"`);
        }
      }
      case 'call': {
        switch (node.name) {
          case 'tier': {
            if (node.args.length !== 2) {
              throw new Error('tier(name, value) expects 2 arguments');
            }
            const nameVal = String(evalVal(node.args[0]!));
            const costVal = Number(evalVal(node.args[1]!));
            matchedTier = nameVal;
            return costVal;
          }
          case 'fixed': {
            const amount = Number(evalVal(node.args[0]!));
            billingUnit = 'request';
            fixedPrice = amount;
            return amount * 1_000_000;
          }
          case 'param': {
            const pathArg = String(evalVal(node.args[0]!));
            return lookupGjsonPath(bodySource, pathArg);
          }
          case 'header': {
            const keyArg = String(evalVal(node.args[0]!));
            return lookupHeaderCaseInsensitive(requestContext?.headers, keyArg);
          }
          case 'has': {
            const src = String(evalVal(node.args[0]!));
            const substr = String(evalVal(node.args[1]!));
            return src.includes(substr);
          }
          case 'u': {
            const factKey = String(evalVal(node.args[0]!));
            return tokens.usageFacts?.[factKey] ?? 0;
          }
          case 'max':
            return Math.max(...node.args.map((a) => Number(evalVal(a))));
          case 'min':
            return Math.min(...node.args.map((a) => Number(evalVal(a))));
          case 'abs':
            return Math.abs(Number(evalVal(node.args[0]!)));
          case 'ceil':
            return Math.ceil(Number(evalVal(node.args[0]!)));
          case 'floor':
            return Math.floor(Number(evalVal(node.args[0]!)));
          case 'hour':
          case 'minute':
          case 'weekday':
          case 'month':
          case 'day': {
            const tz = node.args[0] ? String(evalVal(node.args[0])) : 'UTC';
            return resolveTimezonePart(node.name, tz, nowMs);
          }
          default:
            throw new Error(`Unsupported function "${node.name}"`);
        }
      }
      default:
        return 0;
    }
  };

  const rawCost = Number(evalVal(compiled.rawAst));
  return {
    rawCost,
    matchedTier,
    billingUnit,
    fixedPrice,
    imageCount: usedImageCount ? (tokens.image_count ?? 1) : undefined,
  };
}
