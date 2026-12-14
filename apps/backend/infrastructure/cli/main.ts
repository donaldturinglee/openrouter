import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import * as vm from 'node:vm';

import type {DatabaseClient} from '../../framework/database/postgresql.js';
import {
  hashAccountPassword,
  validateNewAccountPassword,
  type Argon2Params,
  type PasswordHashAlgorithm,
} from '../../framework/security/passwords.js';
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
import type {UserRow} from '../../services/user_service/domain/user.js';
import {
  INITIAL_ROOT_USER_QUOTA,
  checkUserExistsOrDeleted,
  createRootUser,
  ensureEmailAvailableInTx,
  normalizeEmail,
} from '../../services/user_service/repository/user_repository.js';

/** Parsed command-line invocation mode and options. */
export type ParsedCliAction =
  | {kind: 'help'; helpText: string}
  | {kind: 'version'; version: string}
  | {kind: 'subcommand'; name: 'plugin'; args: string[]}
  | {kind: 'create-root'; username?: string; email?: string}
  | {kind: 'serve'; port?: number; logDir?: string};

/** Help banner printed when --help is passed. */
export const CLI_HELP_TEXT = [
  'Usage: openrouter [--port <port>] [--log-dir <log directory>] [--version] [--help]',
  '       openrouter create-root [--username <username>] [--email <email>]',
  '       openrouter plugin <lint|test> [options]',
  '',
  'Commands:',
  '  create-root               Create a root administrator account interactively',
  '  plugin <lint|test>        Lint or test a JavaScript plugin in the sandbox',
  '',
  'Flags:',
  '  --port <port>             The listening port (default: 3000; overridden by PORT env)',
  '  --log-dir <directory>     Directory for rolling server logs (default: ./logs)',
  '  --version                 Print version and exit',
  '  --help                    Print help message and exit',
].join('\n');

/** Help banner printed when `openrouter create-root --help` is passed. */
export const CREATE_ROOT_HELP_TEXT = [
  'Usage: openrouter create-root [--username <username>] [--email <email>] [--help]',
  '',
  'Adds a root administrator account. Prompts interactively for username and optional email',
  'when omitted, and always prompts for the password with hidden input so it never appears',
  'in shell history or ps.',
  '',
  'Options:',
  '  --username <username>     Root account username (1..20 characters)',
  '  --email <email>           Optional email address for the root account',
  '  --help, -h                Print help message and exit',
].join('\n');

/**
 * Parses CLI arguments, dispatching subcommands (`create-root`, `plugin`) before server flags.
 */
export function parseCliArgs(
  argv: readonly string[],
  version = '0.0.0',
): ParsedCliAction {
  if (argv.length > 0 && argv[0] === 'plugin') {
    return {
      kind: 'subcommand',
      name: 'plugin',
      args: argv.slice(1),
    };
  }

  if (argv.length > 0 && argv[0] === 'create-root') {
    let username: string | undefined;
    let email: string | undefined;

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--help' || arg === '-h') {
        return {kind: 'help', helpText: CREATE_ROOT_HELP_TEXT};
      }
      if (arg === '--username' || arg.startsWith('--username=')) {
        const rawValue =
          arg === '--username' ? argv[++i] : arg.slice('--username='.length);
        if (!rawValue || rawValue.trim() === '') {
          throw new Error('Missing value for --username');
        }
        username = rawValue.trim();
        continue;
      }
      if (arg === '--email' || arg.startsWith('--email=')) {
        const rawValue =
          arg === '--email' ? argv[++i] : arg.slice('--email='.length);
        if (rawValue === undefined) {
          throw new Error('Missing value for --email');
        }
        email = rawValue.trim();
        continue;
      }
      if (arg === '--password' || arg.startsWith('--password=')) {
        throw new Error(
          '--password is not accepted on the command line; enter the password at the prompt',
        );
      }
      throw new Error(`Unknown create-root option: "${arg}"`);
    }

    return {
      kind: 'create-root',
      ...(username !== undefined ? {username} : {}),
      ...(email !== undefined ? {email} : {}),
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

/** Terminal prompt adapter used by interactive management commands such as `create-root`. */
export interface CliPromptAdapter {
  promptText(label: string): Promise<string>;
  promptHidden(label: string): Promise<string>;
  close?(): void;
}

/**
 * Creates a terminal prompt adapter supporting both interactive TTY sessions (with raw-mode
 * hidden password entry) and piped non-TTY line input.
 */
export function createTerminalPromptAdapter(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: Pick<NodeJS.WriteStream, 'write'> = process.stdout,
): CliPromptAdapter {
  if (!stdin.isTTY) {
    let bufferedLines: string[] | undefined;
    const loadLines = async (): Promise<string[]> => {
      if (bufferedLines) {
        return bufferedLines;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of stdin) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'),
        );
      }
      bufferedLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
      return bufferedLines;
    };
    let cursor = 0;
    const nextLine = async (label: string): Promise<string> => {
      stdout.write(`${label}: \n`);
      const lines = await loadLines();
      if (cursor >= lines.length) {
        throw new Error(`Unexpected end of input while reading ${label}`);
      }
      return lines[cursor++] ?? '';
    };
    return {
      promptText: async (label) => (await nextLine(label)).trim(),
      promptHidden: (label) => nextLine(label),
    };
  }

  return {
    promptText: (label: string) =>
      new Promise<string>((resolve, reject) => {
        const rl = readline.createInterface({
          input: stdin,
          output: stdout as NodeJS.WritableStream,
          terminal: true,
        });
        rl.on('SIGINT', () => {
          rl.close();
          stdout.write('\n');
          reject(new Error('Aborted'));
        });
        rl.question(`${label}: `, (answer) => {
          rl.close();
          resolve(answer.trim());
        });
      }),
    promptHidden: (label: string) =>
      new Promise<string>((resolve, reject) => {
        stdout.write(`${label}: `);
        const wasRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();

        const codePoints: string[] = [];
        const cleanup = () => {
          stdin.removeListener('data', onData);
          if (stdin.isTTY) {
            stdin.setRawMode(Boolean(wasRaw));
          }
          stdin.pause();
        };

        const onData = (chunk: Buffer | string) => {
          const text =
            typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          for (const ch of Array.from(text)) {
            if (ch === '\u0003') {
              cleanup();
              stdout.write('\n');
              reject(new Error('Aborted'));
              return;
            }
            if (ch === '\r' || ch === '\n') {
              cleanup();
              stdout.write('\n');
              resolve(codePoints.join(''));
              return;
            }
            if (ch === '\u007f' || ch === '\b') {
              codePoints.pop();
              continue;
            }
            if (ch >= ' ') {
              codePoints.push(ch);
            }
          }
        };

        stdin.on('data', onData);
      }),
  };
}

/** Validated input options for creating a root administrator account. */
export interface CreateRootAccountParams {
  username: string;
  email?: string;
  password: string;
  confirmPassword?: string;
  passwordAlgorithm?: PasswordHashAlgorithm;
  argon2Overrides?: Argon2Params;
  quota?: number;
}

const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates credentials and atomically inserts a `ROOT` (`role = 100`) administrator account.
 */
export async function createRootAccount(
  db: DatabaseClient,
  params: CreateRootAccountParams,
): Promise<UserRow> {
  const username = params.username.trim();
  if (!username || Array.from(username).length > 20) {
    throw new Error('Username must be 1 to 20 characters');
  }

  const rawEmail = (params.email ?? '').trim();
  const normalizedEmail = rawEmail ? normalizeEmail(rawEmail) : '';
  if (
    normalizedEmail &&
    (normalizedEmail.length > 50 || !BASIC_EMAIL_REGEX.test(normalizedEmail))
  ) {
    throw new Error('Invalid email address');
  }

  if (
    params.confirmPassword !== undefined &&
    params.password !== params.confirmPassword
  ) {
    throw new Error('Passwords do not match');
  }

  const passwordPolicyErr = validateNewAccountPassword(params.password);
  if (passwordPolicyErr) {
    throw new Error(passwordPolicyErr);
  }

  const passwordHash = await hashAccountPassword(
    params.password,
    params.passwordAlgorithm ?? 'argon2id',
    params.argon2Overrides,
  );

  return db.transaction(async (tx) => {
    if (normalizedEmail) {
      const available = await ensureEmailAvailableInTx(tx, normalizedEmail);
      if (!available) {
        throw new Error('Email address is already in use');
      }
    }
    const exists = await checkUserExistsOrDeleted(
      tx,
      username,
      normalizedEmail,
    );
    if (exists) {
      throw new Error('Username already exists or has been deleted');
    }

    return createRootUser(tx, {
      username,
      email: normalizedEmail,
      displayName: username,
      passwordHash,
      quota: params.quota ?? INITIAL_ROOT_USER_QUOTA,
    });
  });
}

/**
 * Runs the `openrouter create-root` management command, prompting interactively for missing
 * fields and hidden password confirmation.
 */
export async function runCreateRootCommand(options: {
  db: DatabaseClient;
  username?: string;
  email?: string;
  passwordAlgorithm?: PasswordHashAlgorithm;
  argon2Overrides?: Argon2Params;
  prompt?: CliPromptAdapter;
  stdout?: Pick<NodeJS.WriteStream, 'write'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const prompt =
    options.prompt ?? createTerminalPromptAdapter(process.stdin, stdout);

  try {
    const username =
      options.username !== undefined
        ? options.username
        : await prompt.promptText('Username');
    const email =
      options.email !== undefined
        ? options.email
        : await prompt.promptText('Email (optional)');
    const password = await prompt.promptHidden('Password');
    const confirmPassword = await prompt.promptHidden('Confirmation');

    const created = await createRootAccount(options.db, {
      username,
      email,
      password,
      confirmPassword,
      passwordAlgorithm: options.passwordAlgorithm,
      argon2Overrides: options.argon2Overrides,
    });

    const targetLabel = created.email
      ? `${created.username} (${created.email})`
      : created.username;
    stdout.write(`Added ${targetLabel} as root.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`Error: ${message}\n`);
    return 1;
  } finally {
    prompt.close?.();
  }
}
