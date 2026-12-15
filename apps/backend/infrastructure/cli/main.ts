import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

import type {DatabaseClient} from '../../framework/database/postgresql.js';
import {isValidAccountEmail} from '../../framework/messaging/email_service.js';
import {
  hashAccountPassword,
  validateNewAccountPassword,
  type Argon2Params,
  type PasswordHashAlgorithm,
} from '../../framework/security/passwords.js';
import type {UserRow} from '../../services/user_service/domain/user.js';
import {
  INITIAL_ROOT_USER_QUOTA,
  checkUserExistsOrDeleted,
  createRootUser,
  ensureEmailAvailableInTx,
  normalizeEmail,
} from '../../services/user_service/repository/user_repository.js';
import {DEFAULT_API_PORT} from '../configuration/application.js';

/** Parsed command-line invocation mode and options. */
export type ParsedCliAction =
  | {kind: 'help'; helpText: string}
  | {kind: 'version'; version: string}
  | {kind: 'create-root'; username?: string; email?: string}
  | {kind: 'serve'; port?: number; logDir?: string};

/** Help banner printed when --help is passed. */
export const CLI_HELP_TEXT = [
  'Usage: openrouter [--port <port>] [--log-dir <log directory>] [--version] [--help]',
  '       openrouter create-root [--username <username>] [--email <email>]',
  '',
  'Commands:',
  '  create-root               Create a root administrator account interactively',
  '',
  'Flags:',
  `  --port <port>             The listening port (default: ${DEFAULT_API_PORT}; overridden by PORT env)`,
  '  --log-dir <directory>     Directory for rolling server logs (default: ./logs)',
  '  --version                 Print version and exit',
  '  --help                    Print help message and exit',
].join('\n');

/** Help banner printed when `openrouter create-root --help` is passed. */
export const CREATE_ROOT_HELP_TEXT = [
  'Usage: openrouter create-root [--username <username>] [--email <email>] [--help]',
  '',
  'Adds a root administrator account. Prompts interactively for username and login email',
  'when omitted, and always prompts for the password with hidden input so it never appears',
  'in shell history or ps.',
  '',
  'Options:',
  '  --username <username>     Root account username (1..20 characters)',
  '  --email <email>           Email address used to sign in to the root account',
  '  --help, -h                Print help message and exit',
].join('\n');

/**
 * Parses CLI arguments, dispatching the create-root subcommand before server flags.
 */
export function parseCliArgs(
  argv: readonly string[],
  version = '0.0.0',
): ParsedCliAction {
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
        if (!rawValue?.trim()) {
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
  email: string;
  password: string;
  confirmPassword?: string;
  passwordAlgorithm?: PasswordHashAlgorithm;
  argon2Overrides?: Argon2Params;
  quota?: number;
}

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

  const normalizedEmail = normalizeEmail(params.email);
  if (!isValidAccountEmail(normalizedEmail)) {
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
    if (!(await ensureEmailAvailableInTx(tx, normalizedEmail))) {
      throw new Error('Email address is already in use');
    }
    const exists = await checkUserExistsOrDeleted(tx, username);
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
        : await prompt.promptText('Login email');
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

    stdout.write(`Added ${created.username} (${created.email}) as root.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`Error: ${message}\n`);
    return 1;
  } finally {
    prompt.close?.();
  }
}
