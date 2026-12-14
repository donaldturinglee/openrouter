import * as crypto from 'node:crypto';
import {MessageChannel, Worker} from 'node:worker_threads';

import {
  extractMediaText,
  getCachedAhoCorasickMatcher,
  hostHmacSha256Hex,
  hostJwtSignHs256,
  hostSha256Hex,
  hostSignRs256Base64Url,
  hostVolcSignV4,
  validateJsPluginSourceStatic,
  validatePluginCapabilities,
} from './aho_corasick_and_utils.js';

/** Default V8 memory cap per plugin worker isolate (`PLUGIN_MEMORY_LIMIT_MB = 512`, `ROADMAP.md:376`). */
export const DEFAULT_PLUGIN_MEMORY_LIMIT_MB = 512;

/** Per-plugin semaphore: 8 execution slots + 8 parked I/O slots (`ROADMAP.md:376`). */
export const MAX_PLUGIN_EXECUTION_SLOTS = 8;
export const MAX_PLUGIN_PARKED_SLOTS = 8;

/** 5-second watchdog timeout per plugin hook (`ROADMAP.md:376`). */
export const DEFAULT_PLUGIN_TIMEOUT_MS = 5_000;

/** `utils.fetch` limits (`ROADMAP.md:378`). */
export const MAX_FETCH_CALLS_PER_HOOK = 4;
export const MAX_SINGLE_FETCH_TIMEOUT_MS = 15_000;
export const MAX_TOTAL_FETCH_TIMEOUT_MS = 30_000;
export const MAX_FETCH_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

export type PluginHookKind =
  // Task driver hooks (`GET`/`HEAD` only)
  | 'submit'
  | 'poll'
  | 'parseResult'
  | 'cancel'
  | 'adjustBillingOnSubmit'
  | 'adjustBillingOnComplete'
  // Provider relay hooks (`GET`/`HEAD`/`POST` for auth lifecycle & scheduled; no network for converters/signers/checkKey)
  | 'login'
  | 'refresh'
  | 'revoke'
  | 'exchangeKey'
  | 'scheduled'
  | 'checkKey'
  | 'convertRequest'
  | 'convertResponse'
  | 'convertStreamEvent'
  | 'prepareRequest'
  | 'signRequest'
  | 'credentialRejected'
  // 6-stage request-processing hooks (`GET`/`HEAD`/`POST` for ingress/egress/reply/report; no network for request/outbound)
  | 'ingress'
  | 'late_ingress'
  | 'request'
  | 'outbound'
  | 'egress'
  | 'reply'
  | 'report';

const NO_NETWORK_HOOKS = new Set<PluginHookKind>([
  'convertRequest',
  'convertResponse',
  'convertStreamEvent',
  'prepareRequest',
  'signRequest',
  'credentialRejected',
  'checkKey',
  'request',
  'outbound',
  'adjustBillingOnSubmit',
  'adjustBillingOnComplete',
]);

const GET_HEAD_ONLY_HOOKS = new Set<PluginHookKind>([
  'submit',
  'poll',
  'parseResult',
  'cancel',
]);

export type PluginSurfaceCategory =
  'task_driver' | 'provider_relay' | 'request_processing';

/** Normalizes a URL or host string to lowercase `host[:port]` (omitting default 80/443 when unspecified in host). */
export function normalizeAllowedHostPort(rawUrlOrHost: string): string | null {
  const trimmed = rawUrlOrHost.trim();
  if (!trimmed) {
    return null;
  }
  try {
    if (trimmed.includes('://')) {
      const u = new URL(trimmed);
      return u.host.toLowerCase();
    }
    const u = new URL(`https://${trimmed}`);
    return u.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Computes the exact `host[:port]` allowlist for `utils.fetch` (`ROADMAP.md:378`):
 * - `task_driver` & `provider_relay`: `channel.baseUrl` + `meta.allowedHosts`
 * - `request_processing`: `meta.allowedHosts` + `url` config fields — **NEVER `channel.baseUrl`**!
 */
export function buildHookHostAllowlist(params: {
  category: PluginSurfaceCategory;
  channelBaseUrl?: string;
  declaredAllowedHosts?: readonly string[];
  configUrlValues?: readonly string[];
}): Set<string> {
  const out = new Set<string>();
  for (const h of params.declaredAllowedHosts ?? []) {
    const norm = normalizeAllowedHostPort(h);
    if (norm) out.add(norm);
  }
  if (params.category === 'request_processing') {
    for (const urlVal of params.configUrlValues ?? []) {
      const norm = normalizeAllowedHostPort(urlVal);
      if (norm) out.add(norm);
    }
  } else if (params.channelBaseUrl) {
    const norm = normalizeAllowedHostPort(params.channelBaseUrl);
    if (norm) out.add(norm);
  }
  return out;
}

export function getAllowedFetchMethodsForHook(
  hook: PluginHookKind,
): ReadonlySet<string> {
  if (NO_NETWORK_HOOKS.has(hook)) {
    return new Set();
  }
  if (GET_HEAD_ONLY_HOOKS.has(hook)) {
    return new Set(['GET', 'HEAD']);
  }
  return new Set(['GET', 'HEAD', 'POST']);
}

/**
 * Per-plugin semaphore enforcing `8` execution slots + `8` parked slots (`ROADMAP.md:376, 378`).
 */
export class PluginSlotSemaphore {
  private execUsed = 0;
  private parkedUsed = 0;
  private readonly execWaiters: Array<() => void> = [];

  constructor(
    private readonly maxExec = MAX_PLUGIN_EXECUTION_SLOTS,
    private readonly maxParked = MAX_PLUGIN_PARKED_SLOTS,
  ) {}

  get stats(): {execUsed: number; parkedUsed: number} {
    return {execUsed: this.execUsed, parkedUsed: this.parkedUsed};
  }

  async acquireExecution(): Promise<void> {
    if (this.execUsed < this.maxExec) {
      this.execUsed += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.execWaiters.push(resolve);
    });
  }

  releaseExecution(): void {
    const next = this.execWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.execUsed = Math.max(0, this.execUsed - 1);
  }

  /**
   * Moves an execution slot into a parked I/O slot if one is free (`ROADMAP.md:378`);
   * returns `true` if parked (so `unparkToExecution()` must re-acquire execution).
   */
  tryParkForIo(): boolean {
    if (this.parkedUsed >= this.maxParked) {
      return false;
    }
    this.parkedUsed += 1;
    this.releaseExecution();
    return true;
  }

  async unparkToExecution(wasParked: boolean): Promise<void> {
    if (!wasParked) {
      return;
    }
    this.parkedUsed = Math.max(0, this.parkedUsed - 1);
    await this.acquireExecution();
  }
}

export class PluginSandboxError extends Error {
  readonly kind:
    'timeout' | 'oom' | 'eval_blocked' | 'fetch_denied' | 'runtime_error';

  constructor(kind: PluginSandboxError['kind'], message: string) {
    super(message);
    this.name = 'PluginSandboxError';
    this.kind = kind;
  }
}

export interface PluginMetadataManifest {
  key: string;
  version: string;
  name?: string;
  author?: string;
  description?: string;
  requiredCapabilities?: string[];
  allowedHosts?: string[];
  upstreams?: string[];
  models?: string[];
  pollingMode?: 'per_task' | 'batch';
  submitResponseTypes?: Array<'json' | 'sse'>;
  retainResult?: boolean;
  usageSchema?: Record<
    string,
    {
      type: 'number' | 'string' | 'boolean';
      min?: number;
      max?: number;
      enum?: Array<string | number>;
    }
  >;
  routes?: Array<{
    method: string;
    path: string;
    action?: string;
  }>;
  relay?: {
    models?: string[];
    loginSteps?: string[];
    hasScheduled?: boolean;
  };
  requestProcessing?: {
    stages?: Array<
      'ingress' | 'request' | 'outbound' | 'egress' | 'reply' | 'report'
    >;
    scope?: 'global' | 'group' | 'channel';
    configSchema?: Record<
      string,
      {
        type: 'string' | 'number' | 'boolean' | 'array' | 'object';
        format?: 'url' | 'secret' | string;
        default?: unknown;
        description?: string;
      }
    >;
  };
}

/**
 * Worker-thread bootstrap script (`eval: true` CommonJS).
 * Executes untrusted JS inside `vm.createContext(..., { codeGeneration: { strings: false, wasm: false } })`
 * so `eval` and `new Function` are blocked at the V8 engine level!
 */
const WORKER_BOOTSTRAP_SCRIPT = `
'use strict';
const { parentPort } = require('node:worker_threads');
const vm = require('node:vm');
const crypto = require('node:crypto');

function transformEsmDefaultExport(src) {
  return src.replace(/^\\s*export\\s+default\\s+/m, 'module.exports = ');
}

function callHostRpcSync(rpcPort, sab, reqObj) {
  const signal = new Int32Array(sab);
  Atomics.store(signal, 0, 0);
  const { port1, port2 } = new (require('node:worker_threads').MessageChannel)();
  rpcPort.postMessage({ req: reqObj, replyPort: port2 }, [port2]);
  Atomics.wait(signal, 0, 0);
  const msg = require('node:worker_threads').receiveMessageOnPort(port1);
  port1.close();
  if (!msg || !msg.message) {
    throw new Error('Sandbox host RPC returned empty response');
  }
  if (msg.message.error) {
    throw new Error(msg.message.error);
  }
  return msg.message.data;
}

const compiledPlugins = new Map();

function getOrLoadPlugin(cacheKey, source, capabilities, rpcPort, sab, logsSink) {
  if (compiledPlugins.has(cacheKey)) {
    const cached = compiledPlugins.get(cacheKey);
    cached.state.logsSink = logsSink;
    return cached.exported;
  }

  const state = { logsSink };
  const capSet = new Set(capabilities || []);

  const utils = Object.freeze({
    unixNow: () => Math.floor(Date.now() / 1000),
    uuid: () => crypto.randomUUID(),
    sha256: (d) => crypto.createHash('sha256').update(String(d ?? ''), 'utf8').digest('hex'),
    hmacSHA256: (k, d) => crypto.createHmac('sha256', String(k ?? '')).update(String(d ?? ''), 'utf8').digest('hex'),
    signRS256: (pem, d) => {
      const s = crypto.createSign('RSA-SHA256');
      s.update(String(d ?? ''), 'utf8');
      s.end();
      return s.sign(String(pem)).toString('base64url');
    },
    jwtSignHS256: (secret, claims) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
      const p = Buffer.from(JSON.stringify(claims || {}), 'utf8').toString('base64url');
      const sig = crypto.createHmac('sha256', String(secret ?? '')).update(h + '.' + p, 'utf8').digest('base64url');
      return h + '.' + p + '.' + sig;
    },
    base64Encode: (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64'),
    base64Decode: (b) => Buffer.from(String(b ?? ''), 'base64').toString('utf8'),
    base64UrlEncode: (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64url'),
    base64UrlDecode: (b) => Buffer.from(String(b ?? ''), 'base64url').toString('utf8'),
    volcSignV4: (p) => callHostRpcSync(rpcPort, sab, { op: 'volcSignV4', params: p }),
    json: Object.freeze({
      clone: (v) => JSON.parse(JSON.stringify(v)),
    }),
    hasCapability: (c) => capSet.has(String(c)),
    paramOverride: (body, overrides) => {
      const copy = JSON.parse(JSON.stringify(body || {}));
      if (overrides && typeof overrides === 'object') {
        for (const [k, v] of Object.entries(overrides)) {
          copy[k] = v;
        }
      }
      return copy;
    },
    attachments: Object.freeze({
      ref: (field, idx) => idx !== undefined ? 'request_file:' + field + '#' + idx : 'request_file:' + field,
      placeholder: (idx) => '[media:' + idx + ']',
    }),
    media: Object.freeze({
      fileRef: (ref) => ({ __fileRef: String(ref), $file: String(ref) }),
    }),
    mediaText: (content, mime) => callHostRpcSync(rpcPort, sab, { op: 'mediaText', content, mime }),
    keywords: Object.freeze({
      contains: (patterns, text, ci = true) =>
        callHostRpcSync(rpcPort, sab, { op: 'kw_contains', patterns, text, ci }),
      findAll: (patterns, text, ci = true) =>
        callHostRpcSync(rpcPort, sab, { op: 'kw_findAll', patterns, text, ci }),
      replaceAll: (patterns, text, mask = '***', ci = true) =>
        callHostRpcSync(rpcPort, sab, { op: 'kw_replaceAll', patterns, text, mask, ci }),
    }),
    fetch: (url, init) => callHostRpcSync(rpcPort, sab, { op: 'fetch', url: String(url ?? ''), init: init || {} }),
  });

  const safeConsole = Object.freeze({
    log: (...args) => {
      state.logsSink.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    },
    warn: (...args) => {
      state.logsSink.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    },
    error: (...args) => {
      state.logsSink.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    },
  });

  const moduleObj = { exports: {} };
  const sandbox = {
    module: moduleObj,
    exports: moduleObj.exports,
    utils,
    console: safeConsole,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Map,
    Set,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    URIError,
    encodeURIComponent,
    decodeURIComponent,
    encodeURI,
    decodeURI,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  };

  const context = vm.createContext(sandbox, {
    name: 'openrouter-jsplugin',
    codeGeneration: { strings: false, wasm: false },
  });

  // Harden Function constructor inside the context against constructor-chain escapes
  vm.runInContext(
    'Object.defineProperty(Function.prototype, "constructor", { value: function BlockedFunction() { throw new EvalError("Dynamic Function constructor is disabled in plugin sandbox"); }, writable: false, configurable: false });',
    context
  );

  const script = new vm.Script(transformEsmDefaultExport(source), {
    filename: cacheKey + '.plugin.js',
  });
  script.runInContext(context);

  const exported = moduleObj.exports && moduleObj.exports.default ? moduleObj.exports.default : moduleObj.exports;
  compiledPlugins.set(cacheKey, { exported, state });
  return exported;
}

parentPort.on('message', (msg) => {
  const logs = [];
  try {
    const plugin = getOrLoadPlugin(
      msg.cacheKey,
      msg.source,
      msg.capabilities,
      msg.rpcPort,
      msg.sab,
      logs
    );
    if (msg.mode === 'inspect_meta') {
      const meta = plugin && plugin.meta ? JSON.parse(JSON.stringify(plugin.meta)) : null;
      const hooks = plugin ? Object.keys(plugin).filter((k) => typeof plugin[k] === 'function') : [];
      parentPort.postMessage({ id: msg.id, ok: true, result: { meta, hooks }, logs });
      return;
    }

    // Resolve nested or top-level hook function (e.g. plugin.submit, plugin.driver.submit, plugin.relay.convertRequest, plugin.requestProcessing.ingress)
    let fn = plugin ? plugin[msg.hook] : undefined;
    if (typeof fn !== 'function' && plugin) {
      for (const sub of ['driver', 'relay', 'requestProcessing', 'stages', 'hooks']) {
        if (plugin[sub] && typeof plugin[sub][msg.hook] === 'function') {
          fn = plugin[sub][msg.hook].bind(plugin[sub]);
          break;
        }
      }
    }
    if (typeof fn !== 'function') {
      parentPort.postMessage({ id: msg.id, ok: true, result: undefined, missingHook: true, logs });
      return;
    }
    const out = fn(msg.input, msg.context || {});
    const clonedOut = out === undefined ? undefined : JSON.parse(JSON.stringify(out));
    parentPort.postMessage({ id: msg.id, ok: true, result: clonedOut, logs });
  } catch (err) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      errorName: err && err.name ? String(err.name) : 'Error',
      errorMessage: err && err.message ? String(err.message) : String(err),
      logs,
    });
  }
});
`;

interface PooledWorkerInstance {
  readonly worker: Worker;
  busy: boolean;
  destroyed: boolean;
}

export interface ExecutePluginHookOptions {
  readonly pluginKey: string;
  readonly source: string;
  readonly hook: PluginHookKind;
  readonly category: PluginSurfaceCategory;
  readonly input: unknown;
  readonly context?: Record<string, unknown>;
  readonly capabilities?: readonly string[];
  readonly channelBaseUrl?: string;
  readonly declaredAllowedHosts?: readonly string[];
  readonly configUrlValues?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ExecutePluginHookResult<T = unknown> {
  readonly result: T;
  readonly missingHook: boolean;
  readonly logs: string[];
  readonly fetchCallCount: number;
}

/**
 * Isolated Worker-Thread + V8 Context JS Plugin Sandbox Pool (`jsplugin`, `ROADMAP.md:375-379`).
 * - Disables `eval` and `new Function` at the V8 context level.
 * - Enforces `PLUGIN_MEMORY_LIMIT_MB` (`512` default) per isolate.
 * - Enforces `8` execution slots + `8` parked I/O slots per plugin.
 * - Enforces a `5s` timeout watchdog that terminates & destroys timed-out workers (never returning them to the pool).
 * - Implements synchronous `utils.fetch` with per-hook method & exact `host[:port]` allowlists, 4-call/15s/30s/1MiB bounds, and manual redirects.
 */
export class JsPluginSandboxPool {
  private readonly memoryLimitMb: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxIdleWorkers: number;
  private readonly fetchImpl: typeof fetch;
  private readonly idleWorkers: PooledWorkerInstance[] = [];
  private readonly allWorkers = new Set<PooledWorkerInstance>();
  private readonly semaphores = new Map<string, PluginSlotSemaphore>();
  private nextCallId = 1;
  private disposed = false;

  constructor(opts?: {
    memoryLimitMb?: number;
    defaultTimeoutMs?: number;
    maxIdleWorkers?: number;
    fetchFn?: typeof fetch;
  }) {
    this.memoryLimitMb = Math.max(
      16,
      opts?.memoryLimitMb ??
        (Number(process.env.PLUGIN_MEMORY_LIMIT_MB) ||
          DEFAULT_PLUGIN_MEMORY_LIMIT_MB),
    );
    this.defaultTimeoutMs = opts?.defaultTimeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
    this.maxIdleWorkers = opts?.maxIdleWorkers ?? 4;
    this.fetchImpl = opts?.fetchFn ?? globalThis.fetch;
  }

  getSemaphore(pluginKey: string): PluginSlotSemaphore {
    let sem = this.semaphores.get(pluginKey);
    if (!sem) {
      sem = new PluginSlotSemaphore(
        MAX_PLUGIN_EXECUTION_SLOTS,
        MAX_PLUGIN_PARKED_SLOTS,
      );
      this.semaphores.set(pluginKey, sem);
    }
    return sem;
  }

  private acquireWorker(): PooledWorkerInstance {
    while (this.idleWorkers.length > 0) {
      const candidate = this.idleWorkers.pop()!;
      if (!candidate.destroyed) {
        candidate.busy = true;
        return candidate;
      }
    }
    const worker = new Worker(WORKER_BOOTSTRAP_SCRIPT, {
      eval: true,
      resourceLimits: {
        maxOldGenerationSizeMb: this.memoryLimitMb,
        maxYoungGenerationSizeMb: Math.min(
          64,
          Math.max(8, Math.floor(this.memoryLimitMb / 4)),
        ),
      },
    });
    const inst: PooledWorkerInstance = {
      worker,
      busy: true,
      destroyed: false,
    };
    this.allWorkers.add(inst);
    return inst;
  }

  private releaseOrDestroyWorker(
    inst: PooledWorkerInstance,
    destroy: boolean,
  ): void {
    inst.busy = false;
    if (
      destroy ||
      this.disposed ||
      this.idleWorkers.length >= this.maxIdleWorkers
    ) {
      inst.destroyed = true;
      this.allWorkers.delete(inst);
      void inst.worker.terminate().catch(() => undefined);
      return;
    }
    this.idleWorkers.push(inst);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.idleWorkers.length = 0;
    const active = [...this.allWorkers];
    this.allWorkers.clear();
    await Promise.all(
      active.map((inst) => {
        inst.destroyed = true;
        return inst.worker.terminate().catch(() => undefined);
      }),
    );
  }

  /**
   * Validates static JS syntax rules, inspects `meta` inside the isolated sandbox, and checks `requiredCapabilities`.
   */
  async inspectAndValidatePlugin(params: {
    source: string;
    timeoutMs?: number;
  }): Promise<{meta: PluginMetadataManifest; hooks: string[]}> {
    validateJsPluginSourceStatic(params.source);

    const out = await this.runWorkerSession<{
      meta: PluginMetadataManifest | null;
      hooks: string[];
    }>({
      pluginKey: '__inspect__',
      source: params.source,
      mode: 'inspect_meta',
      hook: 'request',
      category: 'request_processing',
      input: undefined,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
    });

    const meta = out.result?.meta;
    if (!meta || typeof meta !== 'object' || !meta.key || !meta.version) {
      throw new PluginSandboxError(
        'runtime_error',
        'Plugin must export a valid meta object containing "key" and "version"',
      );
    }

    validatePluginCapabilities({
      ...(meta.requiredCapabilities
        ? {requiredCapabilities: meta.requiredCapabilities}
        : {}),
      ...(meta.submitResponseTypes
        ? {submitResponseTypes: meta.submitResponseTypes}
        : {}),
    });

    return {meta, hooks: out.result.hooks};
  }

  async executeHook<T = unknown>(
    opts: ExecutePluginHookOptions,
  ): Promise<ExecutePluginHookResult<T>> {
    return this.runWorkerSession<T>({
      ...opts,
      mode: 'hook',
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
    });
  }

  private async runWorkerSession<T>(params: {
    pluginKey: string;
    source: string;
    mode: 'inspect_meta' | 'hook';
    hook: PluginHookKind;
    category: PluginSurfaceCategory;
    input: unknown;
    context?: Record<string, unknown>;
    capabilities?: readonly string[];
    channelBaseUrl?: string;
    declaredAllowedHosts?: readonly string[];
    configUrlValues?: readonly string[];
    timeoutMs: number;
  }): Promise<ExecutePluginHookResult<T>> {
    const sem = this.getSemaphore(params.pluginKey);
    await sem.acquireExecution();

    const inst = this.acquireWorker();
    const callId = this.nextCallId++;
    const cacheKey = `${params.pluginKey}:${hostSha256Hex(params.source).slice(0, 16)}`;
    const sab = new SharedArrayBuffer(16);
    const signal = new Int32Array(sab);
    const {port1: hostRpcPort, port2: workerRpcPort} = new MessageChannel();

    const allowedMethods = getAllowedFetchMethodsForHook(params.hook);
    const allowedHosts = buildHookHostAllowlist({
      category: params.category,
      ...(params.channelBaseUrl !== undefined
        ? {channelBaseUrl: params.channelBaseUrl}
        : {}),
      ...(params.declaredAllowedHosts !== undefined
        ? {declaredAllowedHosts: params.declaredAllowedHosts}
        : {}),
      ...(params.configUrlValues !== undefined
        ? {configUrlValues: params.configUrlValues}
        : {}),
    });

    let fetchCalls = 0;
    let cumulativeFetchMs = 0;
    let lastSandboxErrKind: PluginSandboxError['kind'] | null = null;

    hostRpcPort.on(
      'message',
      (rpcMsg: {
        req: Record<string, unknown>;
        replyPort: MessageChannel['port2'];
      }) => {
        void (async () => {
          const sendRpcReply = (payload: {data?: unknown; error?: string}) => {
            try {
              rpcMsg.replyPort.postMessage(payload);
              rpcMsg.replyPort.close();
            } finally {
              Atomics.store(signal, 0, 1);
              Atomics.notify(signal, 0, 1);
            }
          };

          try {
            const op = String(rpcMsg.req.op ?? '');
            if (op === 'volcSignV4') {
              const signed = hostVolcSignV4(
                rpcMsg.req.params as Parameters<typeof hostVolcSignV4>[0],
              );
              sendRpcReply({data: signed});
              return;
            }
            if (op === 'mediaText') {
              const rawContent = rpcMsg.req.content;
              const buf =
                typeof rawContent === 'string'
                  ? Buffer.from(rawContent, 'base64')
                  : Buffer.from('');
              const text = extractMediaText(
                buf,
                String(rpcMsg.req.mime ?? 'text/plain'),
              );
              sendRpcReply({data: text});
              return;
            }
            if (
              op === 'kw_contains' ||
              op === 'kw_findAll' ||
              op === 'kw_replaceAll'
            ) {
              const patterns = Array.isArray(rpcMsg.req.patterns)
                ? rpcMsg.req.patterns.map((x) => String(x))
                : [];
              const text = String(rpcMsg.req.text ?? '');
              const ci = rpcMsg.req.ci !== false;
              const matcher = getCachedAhoCorasickMatcher(patterns, ci);
              if (op === 'kw_contains') {
                sendRpcReply({data: matcher.containsAny(text)});
              } else if (op === 'kw_findAll') {
                sendRpcReply({data: matcher.findAll(text)});
              } else {
                sendRpcReply({
                  data: matcher.replaceAll(
                    text,
                    String(rpcMsg.req.mask ?? '***'),
                  ),
                });
              }
              return;
            }

            if (op === 'fetch') {
              if (allowedMethods.size === 0) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: `FETCH_DENIED: utils.fetch is disabled during "${params.hook}" hook`,
                });
                return;
              }
              fetchCalls += 1;
              if (fetchCalls > MAX_FETCH_CALLS_PER_HOOK) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: `FETCH_DENIED: exceeded maximum ${MAX_FETCH_CALLS_PER_HOOK} utils.fetch calls per hook`,
                });
                return;
              }

              const rawUrl = String(rpcMsg.req.url ?? '').trim();
              let parsedUrl: URL;
              try {
                parsedUrl = new URL(rawUrl);
              } catch {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({error: `FETCH_DENIED: invalid URL "${rawUrl}"`});
                return;
              }
              if (
                parsedUrl.protocol !== 'http:' &&
                parsedUrl.protocol !== 'https:'
              ) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: `FETCH_DENIED: unsupported scheme "${parsedUrl.protocol}"`,
                });
                return;
              }

              const targetHostPort = parsedUrl.host.toLowerCase();
              if (!allowedHosts.has(targetHostPort)) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: `FETCH_DENIED: host "${targetHostPort}" is not in plugin allowlist`,
                });
                return;
              }

              const initObj = (rpcMsg.req.init ?? {}) as {
                method?: string;
                headers?: Record<string, string>;
                body?: string;
                timeoutMs?: number;
              };
              const method = (initObj.method ?? 'GET').trim().toUpperCase();
              if (!allowedMethods.has(method)) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: `FETCH_DENIED: HTTP method "${method}" is not permitted in "${params.hook}" hook`,
                });
                return;
              }

              const remainingBudgetMs =
                MAX_TOTAL_FETCH_TIMEOUT_MS - cumulativeFetchMs;
              if (remainingBudgetMs <= 0) {
                lastSandboxErrKind = 'fetch_denied';
                sendRpcReply({
                  error: 'FETCH_DENIED: cumulative 30s fetch budget exhausted',
                });
                return;
              }
              const callTimeoutMs = Math.min(
                MAX_SINGLE_FETCH_TIMEOUT_MS,
                remainingBudgetMs,
                Math.max(
                  50,
                  Number(initObj.timeoutMs) || MAX_SINGLE_FETCH_TIMEOUT_MS,
                ),
              );

              // Park execution slot into a parked I/O slot if one is available (`ROADMAP.md:378`)
              const parked = sem.tryParkForIo();
              const startedAt = Date.now();
              const ac = new AbortController();
              const timer = setTimeout(() => ac.abort(), callTimeoutMs);
              try {
                const resp = await this.fetchImpl(parsedUrl.toString(), {
                  method,
                  ...(initObj.headers ? {headers: initObj.headers} : {}),
                  ...(initObj.body !== undefined &&
                  method !== 'GET' &&
                  method !== 'HEAD'
                    ? {body: String(initObj.body)}
                    : {}),
                  redirect: 'manual', // Never follow automatic redirects (`ROADMAP.md:378`)!
                  signal: ac.signal,
                });

                const arrayBuf = await resp.arrayBuffer();
                if (arrayBuf.byteLength > MAX_FETCH_RESPONSE_BYTES) {
                  lastSandboxErrKind = 'fetch_denied';
                  sendRpcReply({
                    error: `FETCH_DENIED: response body exceeds 1 MiB limit (${arrayBuf.byteLength} bytes)`,
                  });
                  return;
                }
                const bodyText = Buffer.from(arrayBuf).toString('utf8');
                const respHeaders: Record<string, string> = {};
                resp.headers.forEach((v, k) => {
                  respHeaders[k.toLowerCase()] = v;
                });
                sendRpcReply({
                  data: {
                    status: resp.status,
                    ok: resp.status >= 200 && resp.status < 300,
                    headers: respHeaders,
                    body: bodyText,
                  },
                });
              } finally {
                clearTimeout(timer);
                cumulativeFetchMs += Date.now() - startedAt;
                await sem.unparkToExecution(parked);
              }
              return;
            }

            sendRpcReply({error: `Unsupported host RPC op "${op}"`});
          } catch (err) {
            sendRpcReply({
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
      },
    );

    let destroyWorker = false;
    try {
      const outcome = await new Promise<ExecutePluginHookResult<T>>(
        (resolve, reject) => {
          let settled = false;

          const cleanupListeners = () => {
            clearTimeout(watchdog);
            inst.worker.off('message', onMessage);
            inst.worker.off('error', onError);
            inst.worker.off('exit', onExit);
          };

          // 5-second watchdog: destroys timed-out isolate and NEVER returns it to the pool (`ROADMAP.md:376`)!
          const watchdog = setTimeout(() => {
            if (settled) return;
            settled = true;
            destroyWorker = true;
            cleanupListeners();
            reject(
              new PluginSandboxError(
                'timeout',
                `Plugin "${params.pluginKey}" hook "${params.hook}" timed out after ${params.timeoutMs}ms`,
              ),
            );
          }, params.timeoutMs);

          const onMessage = (msg: {
            id: number;
            ok: boolean;
            result?: T;
            missingHook?: boolean;
            logs?: string[];
            errorName?: string;
            errorMessage?: string;
          }) => {
            if (msg.id !== callId || settled) return;
            settled = true;
            cleanupListeners();
            if (msg.ok) {
              resolve({
                result: msg.result as T,
                missingHook: Boolean(msg.missingHook),
                logs: msg.logs ?? [],
                fetchCallCount: fetchCalls,
              });
              return;
            }
            const errMsg = msg.errorMessage ?? 'Plugin execution failed';
            if (
              msg.errorName === 'EvalError' ||
              errMsg.includes('Code generation from strings disallowed') ||
              errMsg.includes('Dynamic Function constructor is disabled')
            ) {
              reject(new PluginSandboxError('eval_blocked', errMsg));
              return;
            }
            if (
              lastSandboxErrKind === 'fetch_denied' ||
              errMsg.startsWith('FETCH_DENIED:')
            ) {
              reject(new PluginSandboxError('fetch_denied', errMsg));
              return;
            }
            reject(new PluginSandboxError('runtime_error', errMsg));
          };

          const onError = (err: Error & {code?: string}) => {
            if (settled) return;
            settled = true;
            destroyWorker = true;
            cleanupListeners();
            if (
              err.code === 'ERR_WORKER_OUT_OF_MEMORY' ||
              /out of memory/i.test(err.message)
            ) {
              reject(
                new PluginSandboxError(
                  'oom',
                  `Plugin "${params.pluginKey}" exceeded memory limit (${this.memoryLimitMb} MiB)`,
                ),
              );
              return;
            }
            reject(new PluginSandboxError('runtime_error', err.message));
          };

          const onExit = (exitCode: number) => {
            if (settled) return;
            settled = true;
            destroyWorker = true;
            cleanupListeners();
            reject(
              new PluginSandboxError(
                exitCode !== 0 ? 'oom' : 'runtime_error',
                `Plugin worker exited unexpectedly with code ${exitCode}`,
              ),
            );
          };

          inst.worker.on('message', onMessage);
          inst.worker.on('error', onError);
          inst.worker.on('exit', onExit);

          inst.worker.postMessage(
            {
              id: callId,
              cacheKey,
              source: params.source,
              mode: params.mode,
              hook: params.hook,
              input: params.input,
              context: params.context ?? {},
              capabilities: params.capabilities ?? [],
              rpcPort: workerRpcPort,
              sab,
            },
            [workerRpcPort],
          );
        },
      );

      return outcome;
    } finally {
      hostRpcPort.close();
      this.releaseOrDestroyWorker(inst, destroyWorker);
      sem.releaseExecution();
    }
  }
}

// Re-export host crypto helpers for convenience
export {
  hostSha256Hex,
  hostHmacSha256Hex,
  hostSignRs256Base64Url,
  hostJwtSignHs256,
  crypto,
};
