import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

import {
  PluginValidationError,
  validateJsPluginSourceStatic,
  validatePluginIconDataUri,
} from '../../services/plugin_service/service/aho_corasick_and_utils.js';
import {
  JsPluginSandboxPool,
  type PluginHookKind,
  type PluginSurfaceCategory,
} from '../../services/plugin_service/service/js_plugin_sandbox.js';

/** Parsed command-line invocation mode and options. */
export type ParsedCliAction =
  | {kind: 'help'; helpText: string}
  | {kind: 'version'; version: string}
  | {kind: 'subcommand'; name: 'plugin'; args: string[]}
  | {kind: 'serve'; port?: number; logDir?: string};

/** Help banner printed when --help is passed. */
export const CLI_HELP_TEXT = [
  'Usage: openrouter [--port <port>] [--log-dir <log directory>] [--version] [--help]',
  '       openrouter plugin <lint|test> [options]',
  '',
  'Flags:',
  '  --port <port>             The listening port (default: 3000; overridden by PORT env)',
  '  --log-dir <directory>     Directory for rolling server logs (default: ./logs)',
  '  --version                 Print version and exit',
  '  --help                    Print help message and exit',
].join('\n');

/**
 * Parses CLI arguments, dispatching subcommands (such as `plugin`) before server flags.
 */
export function parseCliArgs(
  argv: readonly string[],
  version = 'v0.0.0',
): ParsedCliAction {
  if (argv.length > 0 && argv[0] === 'plugin') {
    return {
      kind: 'subcommand',
      name: 'plugin',
      args: argv.slice(1),
    };
  }

  let port: number | undefined;
  let logDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return {kind: 'help', helpText: CLI_HELP_TEXT};
    }
    if (arg === '--version' || arg === '-v') {
      return {kind: 'version', version};
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const rawValue =
        arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (!rawValue || !/^\d+$/.test(rawValue)) {
        throw new Error(`Invalid --port value: "${rawValue ?? ''}"`);
      }
      const parsed = Number(rawValue);
      if (parsed < 0 || parsed > 65535) {
        throw new Error(`--port must be between 0 and 65535, got ${parsed}`);
      }
      port = parsed;
      continue;
    }
    if (arg === '--log-dir' || arg.startsWith('--log-dir=')) {
      const rawValue =
        arg === '--log-dir' ? argv[++i] : arg.slice('--log-dir='.length);
      if (!rawValue || rawValue.trim() === '') {
        throw new Error('Missing value for --log-dir');
      }
      logDir = rawValue;
      continue;
    }
    throw new Error(`Unknown CLI argument: "${arg}"`);
  }

  return {kind: 'serve', port, logDir};
}

/**
 * Dispatches the `openrouter plugin <lint|test>` CLI subcommand (`ROADMAP.md:379`).
 */
export function runPluginSubcommand(
  args: readonly string[],
  stdout: Pick<NodeJS.WriteStream, 'write'> = process.stdout,
  stderr: Pick<NodeJS.WriteStream, 'write'> = process.stderr,
): number {
  const usage =
    'Usage:\n  openrouter plugin lint <plugin.js>\n  openrouter plugin test <plugin.js> --fixture <fixture.json>\n';
  if (args.length < 2) {
    stderr.write(usage);
    return 2;
  }

  const command = args[0];
  if (command === 'lint') {
    if (args.length !== 2) {
      stderr.write(usage);
      return 2;
    }
    const target = path.resolve(args[1]!);
    if (!fs.existsSync(target)) {
      stderr.write(`plugin file not found: ${target}\n`);
      return 1;
    }
    try {
      const source = fs.readFileSync(target, 'utf8');
      validateJsPluginSourceStatic(source);
      const transformed = source.replace(
        /^\s*export\s+default\s+/m,
        'module.exports = ',
      );
      new vm.Script(transformed, {filename: path.basename(target)});

      // Optional sidecar icon validation (`<plugin>.icon.txt` if present)
      const sidecarIconPath = `${target}.icon`;
      if (fs.existsSync(sidecarIconPath)) {
        validatePluginIconDataUri(fs.readFileSync(sidecarIconPath, 'utf8'));
      }
      stdout.write(`OK: ${path.basename(target)} passed static plugin lint\n`);
      return 0;
    } catch (err) {
      const msg =
        err instanceof PluginValidationError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      stderr.write(`plugin lint failed: ${msg}\n`);
      return 1;
    }
  }

  if (command === 'test') {
    const fixtureIdx = args.indexOf('--fixture');
    if (args.length !== 4 || fixtureIdx !== 2 || !args[3]) {
      stderr.write(usage);
      return 2;
    }
    const target = path.resolve(args[1]!);
    const fixture = path.resolve(args[3]);
    if (!fs.existsSync(target) || !fs.existsSync(fixture)) {
      stderr.write('plugin or fixture file not found\n');
      return 1;
    }
    try {
      const source = fs.readFileSync(target, 'utf8');
      validateJsPluginSourceStatic(source);
      const fixtureObj = JSON.parse(fs.readFileSync(fixture, 'utf8')) as Record<
        string,
        unknown
      >;
      const transformed = source.replace(
        /^\s*export\s+default\s+/m,
        'module.exports = ',
      );
      if (
        typeof fixtureObj.hook === 'string' &&
        fixtureObj.hook.trim() !== ''
      ) {
        const modObj: {exports: Record<string, unknown>} = {exports: {}};
        const ctx = vm.createContext(
          {module: modObj, exports: modObj.exports, JSON, Math, Date},
          {codeGeneration: {strings: false, wasm: false}},
        );
        new vm.Script(transformed, {
          filename: path.basename(target),
        }).runInContext(ctx);
        const plugin = (modObj.exports.default ?? modObj.exports) as Record<
          string,
          unknown
        >;
        const fn = plugin[fixtureObj.hook];
        if (typeof fn !== 'function') {
          stderr.write(`hook "${fixtureObj.hook}" not found on plugin\n`);
          return 1;
        }
        const actual = (fn as (i: unknown, c: unknown) => unknown)(
          fixtureObj.input,
          fixtureObj.context ?? {},
        );
        if (
          fixtureObj.expected !== undefined &&
          JSON.stringify(actual) !== JSON.stringify(fixtureObj.expected)
        ) {
          stderr.write(
            `fixture assertion failed: expected ${JSON.stringify(fixtureObj.expected)}, got ${JSON.stringify(actual)}\n`,
          );
          return 1;
        }
      }
      stdout.write(`OK: ${path.basename(target)} passed fixture test\n`);
      return 0;
    } catch (err) {
      stderr.write(
        `plugin test failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  stderr.write(usage);
  return 2;
}

/**
 * Full isolated worker-thread fixture test runner (`openrouter plugin test <plugin.js> --fixture <fixture.json>`).
 */
export async function runPluginSubcommandAsync(
  args: readonly string[],
  stdout: Pick<NodeJS.WriteStream, 'write'> = process.stdout,
  stderr: Pick<NodeJS.WriteStream, 'write'> = process.stderr,
): Promise<number> {
  if (args[0] !== 'test') {
    return runPluginSubcommand(args, stdout, stderr);
  }
  const fixtureIdx = args.indexOf('--fixture');
  if (args.length !== 4 || fixtureIdx !== 2 || !args[1] || !args[3]) {
    return runPluginSubcommand(args, stdout, stderr);
  }
  const target = path.resolve(args[1]);
  const fixture = path.resolve(args[3]);
  if (!fs.existsSync(target) || !fs.existsSync(fixture)) {
    stderr.write('plugin or fixture file not found\n');
    return 1;
  }
  const pool = new JsPluginSandboxPool({maxIdleWorkers: 1});
  try {
    const source = fs.readFileSync(target, 'utf8');
    const inspected = await pool.inspectAndValidatePlugin({source});
    const fixtureObj = JSON.parse(fs.readFileSync(fixture, 'utf8')) as {
      hook?: PluginHookKind;
      category?: PluginSurfaceCategory;
      input?: unknown;
      context?: Record<string, unknown>;
      expected?: unknown;
    };
    if (fixtureObj.hook) {
      const execOut = await pool.executeHook({
        pluginKey: inspected.meta.key,
        source,
        hook: fixtureObj.hook,
        category: fixtureObj.category ?? 'task_driver',
        input: fixtureObj.input,
        ...(fixtureObj.context ? {context: fixtureObj.context} : {}),
        ...(inspected.meta.requiredCapabilities
          ? {capabilities: inspected.meta.requiredCapabilities}
          : {}),
        ...(inspected.meta.allowedHosts
          ? {declaredAllowedHosts: inspected.meta.allowedHosts}
          : {}),
      });
      if (
        fixtureObj.expected !== undefined &&
        JSON.stringify(execOut.result) !== JSON.stringify(fixtureObj.expected)
      ) {
        stderr.write(
          `fixture mismatch: expected ${JSON.stringify(fixtureObj.expected)}, got ${JSON.stringify(execOut.result)}\n`,
        );
        return 1;
      }
    }
    stdout.write(
      `OK: ${inspected.meta.key}@${inspected.meta.version} passed\n`,
    );
    return 0;
  } catch (err) {
    stderr.write(
      `plugin sandbox test failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  } finally {
    await pool.dispose();
  }
}

/** Handle to a rolling server log writer created for `--log-dir`. */
export interface FileLoggerHandle {
  writeLine(line: string): void;
  close(): void;
}

function formatLogTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * Ensures `logDir` exists and opens a rolling server log file (`maxLines = 1_000_000`).
 */
export function setupFileLogger(
  logDir: string,
  maxLines = 1_000_000,
): FileLoggerHandle {
  const resolvedDir = path.resolve(logDir);
  fs.mkdirSync(resolvedDir, {recursive: true});

  let lineCount = 0;
  let fd = openNextLogFile(resolvedDir);

  function openNextLogFile(dir: string): number {
    const filename = `oneapi-${formatLogTimestamp(new Date())}.log`;
    return fs.openSync(path.join(dir, filename), 'a', 0o644);
  }

  return {
    writeLine(line: string): void {
      const normalized = line.endsWith('\n') ? line : `${line}\n`;
      process.stdout.write(normalized);
      try {
        fs.writeSync(fd, normalized);
        lineCount += 1;
        if (lineCount >= maxLines) {
          fs.closeSync(fd);
          lineCount = 0;
          fd = openNextLogFile(resolvedDir);
        }
      } catch {
        // Ignore file write errors if stdout succeeded.
      }
    },
    close(): void {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed.
      }
    },
  };
}
