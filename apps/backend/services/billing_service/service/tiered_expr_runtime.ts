import * as crypto from 'node:crypto';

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
}

/** Frozen request-start snapshot for `tiered_expr` billing (`ROADMAP.md:209`). */
export interface TieredBillingSnapshot {
  readonly billingMode: 'tiered_expr';
  readonly modelName: string;
  readonly exprString: string;
  readonly exprHash: string;
  readonly quotaPerUnit: number;
  groupRatio: number;
  readonly preConsumeMultiplier: number;
  readonly estimatedPromptTokens: number;
  readonly estimatedQuotaBeforeGroup: number;
  estimatedQuotaAfterGroup: number;
  readonly estimatedTier: string;
  readonly estimatedBillingUnit: 'token' | 'request';
  readonly estimatedFixedPrice?: number;
  readonly estimatedImageCount?: number;
}

/** Output produced by evaluating a `tiered_expr` expression. */
export interface TieredEvalResult {
  readonly rawCost: number;
  readonly matchedTier: string;
  readonly billingUnit: 'token' | 'request';
  readonly fixedPrice?: number;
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

type Token =
  | {kind: 'number'; value: number}
  | {kind: 'string'; value: string}
  | {kind: 'ident'; value: string}
  | {kind: 'op'; value: string}
  | {kind: 'punct'; value: '(' | ')' | ',' | '?' | ':'}
  | {kind: 'eof'};

function tokenizeExpr(raw: string): Token[] {
  const expr = raw.startsWith('v1:') ? raw.slice(3) : raw;
  const tokens: Token[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === '?' || ch === ':') {
      tokens.push({kind: 'punct', value: ch});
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
      tokens.push({kind: 'op', value: twoChar});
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
      tokens.push({kind: 'op', value: ch});
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let str = '';
      while (i < expr.length && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          i += 1;
        }
        str += expr[i]!;
        i += 1;
      }
      if (expr[i] !== quote) {
        throw new Error('Unterminated string literal in billing expression');
      }
      i += 1;
      tokens.push({kind: 'string', value: str});
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let numStr = '';
      while (
        i < expr.length &&
        ((expr[i]! >= '0' && expr[i]! <= '9') || expr[i] === '.')
      ) {
        numStr += expr[i]!;
        i += 1;
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid numeric literal "${numStr}"`);
      }
      tokens.push({kind: 'number', value: parsed});
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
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
      tokens.push({kind: 'ident', value: ident});
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in billing expression`);
  }

  tokens.push({kind: 'eof'});
  return tokens;
}

type AstNode =
  | {kind: 'num'; value: number}
  | {kind: 'str'; value: string}
  | {kind: 'var'; name: string}
  | {kind: 'unary'; op: string; arg: AstNode}
  | {kind: 'binary'; op: string; left: AstNode; right: AstNode}
  | {kind: 'ternary'; cond: AstNode; truthy: AstNode; falsy: AstNode}
  | {kind: 'call'; name: string; args: AstNode[]};

class ExprParser {
  private pos = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos] ?? {kind: 'eof'};
  }

  private next(): Token {
    const tok = this.peek();
    this.pos += 1;
    return tok;
  }

  private expectPunct(val: '(' | ')' | ',' | '?' | ':'): void {
    const tok = this.next();
    if (tok.kind !== 'punct' || tok.value !== val) {
      throw new Error(`Expected "${val}" in billing expression`);
    }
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
      return {kind: 'ternary', cond, truthy, falsy};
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
      left = {kind: 'binary', op: tok.value, left, right: this.parseAnd()};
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
      left = {kind: 'binary', op: tok.value, left, right: this.parseEquality()};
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
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right: this.parseComparison(),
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
      left = {kind: 'binary', op: tok.value, left, right: this.parseAdditive()};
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
      left = {
        kind: 'binary',
        op: tok.value,
        left,
        right: this.parseMultiplicative(),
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
      left = {kind: 'binary', op: tok.value, left, right: this.parseUnary()};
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
      return {kind: 'unary', op: tok.value, arg: this.parseUnary()};
    }
    return this.parsePrimary();
  }

  private parsePrimary(): AstNode {
    const tok = this.next();
    if (tok.kind === 'number') {
      return {kind: 'num', value: tok.value};
    }
    if (tok.kind === 'string') {
      return {kind: 'str', value: tok.value};
    }
    if (tok.kind === 'punct' && tok.value === '(') {
      const inner = this.parseTernary();
      this.expectPunct(')');
      return inner;
    }
    if (tok.kind === 'ident') {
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
        this.expectPunct(')');
        if (tok.value === 'fixed') {
          if (
            args.length !== 1 ||
            args[0]?.kind !== 'num' ||
            args[0].value < 0
          ) {
            throw new Error(
              'fixed(amount) requires a single finite non-negative numeric literal',
            );
          }
        }
        return {kind: 'call', name: tok.value, args};
      }
      if (!CHAT_TOKEN_VARS.has(tok.value)) {
        throw new Error(`Unknown billing variable "${tok.value}"`);
      }
      return {kind: 'var', name: tok.value};
    }
    throw new Error('Unexpected token in billing expression');
  }
}

const COMPILED_CACHE = new Map<string, AstNode>();

function compileCached(exprStr: string): AstNode {
  const existing = COMPILED_CACHE.get(exprStr);
  if (existing) {
    return existing;
  }
  const ast = new ExprParser(tokenizeExpr(exprStr)).parseFull();
  if (COMPILED_CACHE.size >= 256) {
    const firstKey = COMPILED_CACHE.keys().next().value;
    if (firstKey !== undefined) {
      COMPILED_CACHE.delete(firstKey);
    }
  }
  COMPILED_CACHE.set(exprStr, ast);
  return ast;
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

/** Validates syntax and runs basic smoke vectors on a `tiered_expr` string without `eval`. */
export function validateTieredExprSyntax(exprStr: string): void {
  if (exprStr.trim() === '') {
    throw new Error('billing expression is required');
  }
  const usageKeys = exprUsedUsageKeys(exprStr);
  if (usageKeys.size > 0) {
    throw new Error(
      `expression references usage keys [${Array.from(usageKeys).sort().join(', ')}] without a task plugin schema`,
    );
  }
  compileCached(exprStr);
  for (const sample of [
    {p: 0, c: 0, len: 0},
    {p: 1000, c: 1000, len: 1000, cr: 100, cc: 50, img: 100, image_count: 1},
    {p: 300_000, c: 20_000, len: 300_000},
  ]) {
    const out = evaluateTieredExpr(exprStr, sample);
    if (!Number.isFinite(out.rawCost) || out.rawCost < 0) {
      throw new Error(
        `expression produced invalid output ${out.rawCost} on smoke vector`,
      );
    }
  }
}

/** Alias for `validateTieredExprSyntax` (`SmokeTestExpr`). */
export const smokeTestTieredExpr = validateTieredExprSyntax;

/** Collects all variable/function identifiers referenced inside `exprStr` (`UsedVars`). */
export function exprUsedVars(exprStr: string): Set<string> {
  const ast = compileCached(exprStr);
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
  visit(ast);
  return vars;
}

/** Collects literal string keys passed to `u("key")` calls inside `exprStr` (`UsedUsageKeys`). */
export function exprUsedUsageKeys(exprStr: string): Set<string> {
  const ast = compileCached(exprStr);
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
  visit(ast);
  return keys;
}

/** Reports whether `exprStr` references any chat token or `image_count` variable (`UsesChatQuantities`). */
export function exprUsesChatQuantities(exprStr: string): boolean {
  const ast = compileCached(exprStr);
  const visit = (node: AstNode): boolean => {
    switch (node.kind) {
      case 'var':
        return CHAT_TOKEN_VARS.has(node.name);
      case 'call':
        return node.args.some(visit);
      case 'unary':
        return visit(node.arg);
      case 'binary':
        return visit(node.left) || visit(node.right);
      case 'ternary':
        return visit(node.cond) || visit(node.truthy) || visit(node.falsy);
      default:
        return false;
    }
  };
  return visit(ast);
}

/** Reports whether the AST of `exprStr` contains any `fixed(...)` leaf. */
export function exprUsesFixedPricing(exprStr: string): boolean {
  const ast = compileCached(exprStr);
  const visit = (node: AstNode): boolean => {
    switch (node.kind) {
      case 'call':
        if (node.name === 'fixed') {
          return true;
        }
        return node.args.some(visit);
      case 'unary':
        return visit(node.arg);
      case 'binary':
        return visit(node.left) || visit(node.right);
      case 'ternary':
        return visit(node.cond) || visit(node.truthy) || visit(node.falsy);
      default:
        return false;
    }
  };
  return visit(ast);
}

/** Evaluates a `tiered_expr` safely against `tokens` with zero dynamic code generation. */
export function evaluateTieredExpr(
  exprStr: string,
  tokens: TieredTokenParams,
  nowMs: number = Date.now(),
): TieredEvalResult {
  const ast = compileCached(exprStr);
  let matchedTier = 'default';
  let billingUnit: 'token' | 'request' = 'token';
  let fixedPrice: number | undefined;
  let usedImageCount = false;

  const evalVal = (node: AstNode): number | string | boolean => {
    switch (node.kind) {
      case 'num':
        return node.value;
      case 'str':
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

  const rawCost = Number(evalVal(ast));
  return {
    rawCost,
    matchedTier,
    billingUnit,
    fixedPrice,
    imageCount: usedImageCount ? (tokens.image_count ?? 1) : undefined,
  };
}
