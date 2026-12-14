import * as crypto from 'node:crypto';
import * as net from 'node:net';
import type {Duplex} from 'node:stream';
import * as tls from 'node:tls';

import type {BackendLanguage} from '../../api/enums/language.js';
import type {HybridCache} from '../database/hybrid_cache.js';
import {translateBackend} from '../i18n/translator.js';
import {createMessage} from '../web/envelopes.js';
import {ResponseError} from '../web/error_handler.js';
import type {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  buildNtlmAuthenticateMessage,
  buildNtlmNegotiateMessage,
} from './ntlm.js';

/** Default 10-minute lifetime for registration verification and password-reset codes. */
export const VERIFICATION_VALID_MINUTES = 10;

const VERIFICATION_TTL_MS = VERIFICATION_VALID_MINUTES * 60 * 1000;
const LOGIN_AUTH_SERVERS = new Set([
  'smtp.sendcloud.net',
  'smtp.azurecomm.net',
]);

/** Socket factory contract used by SMTP transport (injectable in unit tests). */
export interface SmtpSocketDialer {
  connectPlain(host: string, port: number): Promise<Duplex>;
  connectTls(
    host: string,
    port: number,
    options: {servername: string; rejectUnauthorized: boolean},
  ): Promise<Duplex>;
  upgradeStartTls(
    socket: Duplex,
    options: {servername: string; rejectUnauthorized: boolean},
  ): Promise<Duplex>;
}

const defaultSmtpDialer: SmtpSocketDialer = {
  connectPlain(host, port) {
    return new Promise<Duplex>((resolve, reject) => {
      const sock = net.createConnection({host, port});
      sock.setTimeout(20_000, () => {
        sock.destroy(new Error('SMTP connection timed out'));
      });
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.removeListener('error', reject);
        resolve(sock);
      });
    });
  },
  connectTls(host, port, options) {
    return new Promise<Duplex>((resolve, reject) => {
      const sock = tls.connect({
        host,
        port,
        servername: options.servername,
        rejectUnauthorized: options.rejectUnauthorized,
      });
      sock.setTimeout(20_000, () => {
        sock.destroy(new Error('SMTP TLS connection timed out'));
      });
      sock.once('error', reject);
      sock.once('secureConnect', () => {
        sock.removeListener('error', reject);
        resolve(sock);
      });
    });
  },
  upgradeStartTls(socket, options) {
    return new Promise<Duplex>((resolve, reject) => {
      const tlsSock = tls.connect({
        socket: socket as net.Socket,
        servername: options.servername,
        rejectUnauthorized: options.rejectUnauthorized,
      });
      tlsSock.setTimeout(20_000, () => {
        tlsSock.destroy(new Error('SMTP STARTTLS handshake timed out'));
      });
      tlsSock.once('error', reject);
      tlsSock.once('secureConnect', () => {
        tlsSock.removeListener('error', reject);
        resolve(tlsSock);
      });
    });
  },
};

function hasControlChars(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\x00');
}

function parseSingleEmailAddress(
  raw: string,
): {displayName: string; address: string} | undefined {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return undefined;
  }
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  const displayName = angleMatch ? angleMatch[1].trim() : '';
  const addr = (angleMatch ? angleMatch[2] : trimmed).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr)) {
    return undefined;
  }
  return {displayName, address: addr};
}

/** Validates Resend configuration (`ResendApiKey` and `ResendFrom`) per `new-api` rules. */
export function validateResendConfiguration(
  apiKey: string,
  from: string,
): string | undefined {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey || hasControlChars(trimmedKey)) {
    return 'Resend API key is not configured or invalid';
  }
  if (!parseSingleEmailAddress(from)) {
    return 'Resend sender address is not configured or invalid';
  }
  return undefined;
}

/**
 * Validates an account email address against syntax (`<= 50` chars), domain allowlist
 * (`EmailDomainRestrictionEnabled`), and alias restriction (`EmailAliasRestrictionEnabled`).
 */
export function validateAccountEmailPolicy(
  rawEmail: string,
  optionCenter: OptionCenter,
): string {
  const normalized = rawEmail.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > 50 ||
    hasControlChars(normalized) ||
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(normalized)
  ) {
    throw new ResponseError({
      message: createMessage('Please enter a valid email address'),
      code: 'EMAIL_ADDRESS_REJECTED',
      includeMessageKey: true,
    });
  }

  const parts = normalized.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ResponseError({
      message: createMessage('Please enter a valid email address'),
      code: 'EMAIL_ADDRESS_REJECTED',
      includeMessageKey: true,
    });
  }
  const [localPart, domainPart] = parts;

  if (optionCenter.getBool('EmailDomainRestrictionEnabled')) {
    const allowedDomains = optionCenter
      .get('EmailDomainWhitelist')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!allowedDomains.includes(domainPart)) {
      throw new ResponseError({
        message: createMessage(
          "This email address is not allowed by the administrator's email policy.",
        ),
        code: 'EMAIL_ADDRESS_REJECTED',
        includeMessageKey: true,
      });
    }
  }

  if (optionCenter.getBool('EmailAliasRestrictionEnabled')) {
    if (localPart.includes('+') || localPart.includes('.')) {
      throw new ResponseError({
        message: createMessage(
          "This email address is not allowed by the administrator's email policy.",
        ),
        code: 'EMAIL_ADDRESS_REJECTED',
        includeMessageKey: true,
      });
    }
  }

  return normalized;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

class SmtpLineProtocol {
  private socket: Duplex;
  private buffer = '';
  private waiters: Array<{
    resolve: (reply: {code: number; lines: string[]}) => void;
    reject: (err: Error) => void;
  }> = [];
  private pendingLines: string[] = [];
  private closedError?: Error;

  constructor(socket: Duplex) {
    this.socket = socket;
    this.attachListeners(socket);
  }

  replaceSocket(nextSocket: Duplex): void {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');
    this.socket = nextSocket;
    this.buffer = '';
    this.pendingLines = [];
    this.attachListeners(nextSocket);
  }

  private attachListeners(sock: Duplex): void {
    sock.on('data', (chunk: Buffer | string) => {
      this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.drainLines();
    });
    sock.on('error', (err: Error) => {
      this.closedError = err;
      while (this.waiters.length > 0) {
        this.waiters.shift()?.reject(err);
      }
    });
    sock.on('close', () => {
      const err =
        this.closedError ?? new Error('SMTP connection closed unexpectedly');
      this.closedError = err;
      while (this.waiters.length > 0) {
        this.waiters.shift()?.reject(err);
      }
    });
  }

  private drainLines(): void {
    while (true) {
      const newlineIdx = this.buffer.indexOf('\n');
      if (newlineIdx < 0) {
        break;
      }
      const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.length < 3) {
        continue;
      }
      const code = Number(line.slice(0, 3));
      const sep = line[3] ?? ' ';
      this.pendingLines.push(line.slice(4));
      if (sep === ' ') {
        const lines = this.pendingLines;
        this.pendingLines = [];
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter.resolve({code, lines});
        }
      }
    }
  }

  readReply(): Promise<{code: number; lines: string[]}> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({resolve, reject});
    });
  }

  async sendCommand(command: string): Promise<{code: number; lines: string[]}> {
    this.socket.write(`${command}\r\n`);
    return this.readReply();
  }

  async sendRawData(payload: Buffer): Promise<{code: number; lines: string[]}> {
    this.socket.write(payload);
    return this.readReply();
  }

  close(): void {
    this.socket.destroy();
  }
}

function parseEhloCapabilities(lines: readonly string[]): {
  supportsStartTls: boolean;
  authMechanisms: string[];
} {
  let supportsStartTls = false;
  const authMechanisms: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const upper = trimmed.toUpperCase();
    if (upper === 'STARTTLS' || upper.startsWith('STARTTLS ')) {
      supportsStartTls = true;
    }
    if (upper.startsWith('AUTH ') || upper.startsWith('AUTH=')) {
      const rest = trimmed.slice(5).trim();
      for (const token of rest.split(/\s+/)) {
        if (token) {
          authMechanisms.push(token.toUpperCase());
        }
      }
    }
  }
  return {supportsStartTls, authMechanisms};
}

function shouldPreferLoginAuth(
  forceAuthLogin: boolean,
  smtpAccount: string,
  smtpServer: string,
): boolean {
  if (forceAuthLogin) {
    return true;
  }
  const lowerAccount = smtpAccount.toLowerCase();
  if (
    lowerAccount.includes('outlook') ||
    lowerAccount.includes('onmicrosoft')
  ) {
    return true;
  }
  return LOGIN_AUTH_SERVERS.has(smtpServer.toLowerCase());
}

function dotStuffBody(rawMail: string): Buffer {
  const normalized = rawMail.replace(/\r?\n/g, '\r\n');
  const stuffed = normalized
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
  return Buffer.from(`${stuffed}\r\n.\r\n`, 'utf8');
}

function generateRandomAlphaNum12(): string {
  const chars =
    '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

/** Generates a hex verification/reset code (`length = 0` returns all 32 UUID hex characters). */
export function generateVerificationHexCode(length = 6): string {
  const raw = crypto.randomUUID().replaceAll('-', '').toLowerCase();
  if (length <= 0 || length >= raw.length) {
    return raw;
  }
  return raw.slice(0, length);
}

/**
 * Manages registration verification codes (`v:<email>`), password reset tokens (`r:<email>`),
 * and SMTP / Resend email delivery with strict provider isolation (never falling back between providers).
 */
export class EmailService {
  private readonly optionCenter: OptionCenter;
  private readonly codeCache: HybridCache<string>;
  private readonly fetchFn: typeof fetch;
  private readonly smtpDialer: SmtpSocketDialer;
  private readonly onLogError?: (message: string) => void;

  constructor(deps: {
    optionCenter: OptionCenter;
    codeCache: HybridCache<string>;
    fetchFn?: typeof fetch;
    smtpDialer?: SmtpSocketDialer;
    onLogError?: (message: string) => void;
  }) {
    this.optionCenter = deps.optionCenter;
    this.codeCache = deps.codeCache;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
    this.smtpDialer = deps.smtpDialer ?? defaultSmtpDialer;
    this.onLogError = deps.onLogError;
  }

  /** Registers a 10-minute verification or password-reset code (`purpose` = `'v'` | `'r'`). */
  async registerCode(
    purpose: 'v' | 'r',
    rawEmail: string,
    overrideCode?: string,
  ): Promise<string> {
    const email = rawEmail.trim().toLowerCase();
    const code =
      overrideCode ?? generateVerificationHexCode(purpose === 'v' ? 6 : 0);
    await this.codeCache.setWithTtl(
      `${purpose}:${email}`,
      code,
      VERIFICATION_TTL_MS,
    );
    return code;
  }

  /** Verifies a code in constant time without consuming it yet. */
  async verifyCode(
    purpose: 'v' | 'r',
    rawEmail: string,
    candidate: string,
  ): Promise<boolean> {
    const email = rawEmail.trim().toLowerCase();
    const trimmedCandidate = candidate.trim();
    if (!email || !trimmedCandidate) {
      return false;
    }
    const {value, found} = await this.codeCache.get(`${purpose}:${email}`);
    if (!found || !value) {
      return false;
    }
    const bufA = Buffer.from(value, 'utf8');
    const bufB = Buffer.from(trimmedCandidate, 'utf8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  /** Deletes a consumed verification or password-reset code. */
  async deleteCode(purpose: 'v' | 'r', rawEmail: string): Promise<void> {
    const email = rawEmail.trim().toLowerCase();
    await this.codeCache.deleteMany([`${purpose}:${email}`]);
  }

  /** Sends an HTML email via the configured `EmailProvider` (`smtp` or `resend`, never falling back). */
  async sendEmail(params: {
    to: string;
    subject: string;
    html: string;
  }): Promise<void> {
    const provider = this.optionCenter.get('EmailProvider').trim();
    if (provider === 'resend') {
      await this.sendViaResend(params);
      return;
    }
    if (provider === '' || provider === 'smtp') {
      await this.sendViaSmtp(params);
      return;
    }
    throw new ResponseError({
      message: createMessage('Email sending method must be SMTP or Resend'),
    });
  }

  private async sendViaResend(params: {
    to: string;
    subject: string;
    html: string;
  }): Promise<void> {
    const apiKey = this.optionCenter.get('ResendApiKey').trim();
    const rawFrom = this.optionCenter.get('ResendFrom').trim();
    const configErr = validateResendConfiguration(apiKey, rawFrom);
    if (configErr) {
      throw new ResponseError({message: createMessage(configErr)});
    }

    const parsedFrom = parseSingleEmailAddress(rawFrom)!;
    const systemName = this.optionCenter.get('SystemName').trim() || 'New API';
    const effectiveFrom = parsedFrom.displayName
      ? `${parsedFrom.displayName} <${parsedFrom.address}>`
      : `${systemName} <${parsedFrom.address}>`;

    const rawRecipients = params.to
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (rawRecipients.length === 0 || rawRecipients.length > 50) {
      throw new ResponseError({
        message: createMessage('Invalid email address'),
      });
    }
    const recipients: string[] = [];
    for (const r of rawRecipients) {
      const parsed = parseSingleEmailAddress(r);
      if (!parsed) {
        throw new ResponseError({
          message: createMessage('Invalid email address'),
        });
      }
      recipients.push(parsed.address);
    }

    let response: Response;
    try {
      response = await this.fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: effectiveFrom,
          to: recipients,
          subject: params.subject,
          html: params.html,
        }),
      });
    } catch (error) {
      this.onLogError?.(
        `[EMAIL] Resend network error: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ResponseError({
        message: createMessage('Resend request failed'),
      });
    }

    if (response.status < 200 || response.status >= 300) {
      let errDetail = '';
      try {
        errDetail = await response.text();
      } catch {
        // Ignore body read failures on non-2xx.
      }
      this.onLogError?.(
        `[EMAIL] Resend HTTP ${response.status}: ${errDetail.slice(0, 300)}`,
      );
      throw new ResponseError({
        message: createMessage(
          'Resend email delivery failed (HTTP {{status}})',
          {status: response.status},
        ),
      });
    }

    let bodyJson: unknown;
    try {
      bodyJson = await response.json();
    } catch {
      throw new ResponseError({
        message: createMessage('Invalid Resend delivery response'),
      });
    }
    const id =
      bodyJson && typeof bodyJson === 'object'
        ? (bodyJson as {id?: unknown}).id
        : undefined;
    if (typeof id !== 'string' || id.trim() === '') {
      throw new ResponseError({
        message: createMessage('Invalid Resend delivery response'),
      });
    }
  }

  private async sendViaSmtp(params: {
    to: string;
    subject: string;
    html: string;
  }): Promise<void> {
    const smtpServer = this.optionCenter.get('SMTPServer').trim();
    const smtpPort = this.optionCenter.getNumber('SMTPPort', 587);
    const smtpAccount = this.optionCenter.get('SMTPAccount').trim();
    const smtpToken = this.optionCenter.get('SMTPToken');
    const smtpFrom = this.optionCenter.get('SMTPFrom').trim() || smtpAccount;
    const sslEnabled = this.optionCenter.getBool('SMTPSSLEnabled');
    const startTlsEnabled = this.optionCenter.getBool('SMTPStartTLSEnabled');
    const insecureSkipVerify = this.optionCenter.getBool(
      'SMTPInsecureSkipVerify',
    );
    const forceAuthLogin = this.optionCenter.getBool('SMTPForceAuthLogin');
    const systemName = this.optionCenter.get('SystemName').trim() || 'New API';

    if (!smtpServer && !smtpAccount) {
      throw new ResponseError({
        message: createMessage('SMTP server is not configured'),
      });
    }

    const fromParts = smtpFrom.split('@');
    if (fromParts.length < 2 || !fromParts[1]) {
      throw new ResponseError({
        message: createMessage('invalid SMTP account'),
      });
    }
    const domain = fromParts[1];
    const messageId = `<${process.hrtime.bigint().toString()}.${generateRandomAlphaNum12()}@${domain}>`;
    const encodedSubject = `=?UTF-8?B?${Buffer.from(params.subject, 'utf8').toString('base64')}?=`;

    const recipients = params.to
      .split(';')
      .map((r) => r.trim())
      .filter(Boolean);
    if (recipients.length === 0) {
      throw new ResponseError({
        message: createMessage('Invalid email address'),
      });
    }

    const useImplicitTls = sslEnabled || (smtpPort === 465 && !startTlsEnabled);
    const tlsOptions = {
      servername: smtpServer,
      rejectUnauthorized: !insecureSkipVerify,
    };

    const socket = useImplicitTls
      ? await this.smtpDialer.connectTls(smtpServer, smtpPort, tlsOptions)
      : await this.smtpDialer.connectPlain(smtpServer, smtpPort);

    const proto = new SmtpLineProtocol(socket);
    try {
      const greeting = await proto.readReply();
      if (greeting.code !== 220) {
        throw new Error(`SMTP greeting failed (${greeting.code})`);
      }

      let ehlo = await proto.sendCommand('EHLO localhost');
      if (ehlo.code !== 250) {
        throw new Error(`SMTP EHLO failed (${ehlo.code})`);
      }
      let caps = parseEhloCapabilities(ehlo.lines);

      if (!useImplicitTls && startTlsEnabled) {
        if (!caps.supportsStartTls) {
          throw new Error('SMTP server does not support STARTTLS');
        }
        const startTlsReply = await proto.sendCommand('STARTTLS');
        if (startTlsReply.code !== 220) {
          throw new Error(`SMTP STARTTLS rejected (${startTlsReply.code})`);
        }
        const upgraded = await this.smtpDialer.upgradeStartTls(
          socket,
          tlsOptions,
        );
        proto.replaceSocket(upgraded);
        ehlo = await proto.sendCommand('EHLO localhost');
        if (ehlo.code !== 250) {
          throw new Error(`SMTP post-STARTTLS EHLO failed (${ehlo.code})`);
        }
        caps = parseEhloCapabilities(ehlo.lines);
      }

      if (smtpAccount !== '' && smtpToken !== '') {
        await this.authenticateSmtp(proto, {
          account: smtpAccount,
          token: smtpToken,
          server: smtpServer,
          forceAuthLogin,
          mechanisms: caps.authMechanisms,
        });
      }

      const mailFrom = await proto.sendCommand(`MAIL FROM:<${smtpFrom}>`);
      if (mailFrom.code !== 250) {
        throw new Error(`SMTP MAIL FROM failed (${mailFrom.code})`);
      }

      for (const rcpt of recipients) {
        const rcptReply = await proto.sendCommand(`RCPT TO:<${rcpt}>`);
        if (rcptReply.code !== 250 && rcptReply.code !== 251) {
          throw new Error(`SMTP RCPT TO failed (${rcptReply.code})`);
        }
      }

      const dataInit = await proto.sendCommand('DATA');
      if (dataInit.code !== 354) {
        throw new Error(`SMTP DATA rejected (${dataInit.code})`);
      }

      const rawMail =
        `To: ${params.to}\r\n` +
        `From: ${systemName} <${smtpFrom}>\r\n` +
        `Subject: ${encodedSubject}\r\n` +
        `Date: ${new Date().toUTCString()}\r\n` +
        `Message-ID: ${messageId}\r\n` +
        `Content-Type: text/html; charset=UTF-8\r\n\r\n` +
        `${params.html}`;

      const dataDone = await proto.sendRawData(dotStuffBody(rawMail));
      if (dataDone.code !== 250) {
        throw new Error(`SMTP DATA body rejected (${dataDone.code})`);
      }

      await proto.sendCommand('QUIT').catch(() => {
        // Ignore non-fatal QUIT close races after 250 acceptance.
      });
    } finally {
      proto.close();
    }
  }

  private async authenticateSmtp(
    proto: SmtpLineProtocol,
    params: {
      account: string;
      token: string;
      server: string;
      forceAuthLogin: boolean;
      mechanisms: string[];
    },
  ): Promise<void> {
    const onlyNtlm =
      params.mechanisms.length === 1 && params.mechanisms[0] === 'NTLM';
    const preferLogin =
      params.forceAuthLogin ||
      (!onlyNtlm &&
        shouldPreferLoginAuth(false, params.account, params.server));

    const mech = (() => {
      if (preferLogin) {
        return 'LOGIN';
      }
      if (params.mechanisms.includes('PLAIN')) {
        return 'PLAIN';
      }
      if (params.mechanisms.includes('LOGIN')) {
        return 'LOGIN';
      }
      if (params.mechanisms.includes('NTLM')) {
        return 'NTLM';
      }
      return 'PLAIN';
    })();

    if (mech === 'PLAIN') {
      const credentials = Buffer.from(
        `\x00${params.account}\x00${params.token}`,
        'utf8',
      ).toString('base64');
      const reply = await proto.sendCommand(`AUTH PLAIN ${credentials}`);
      if (reply.code !== 235) {
        throw new Error(`SMTP AUTH PLAIN failed (${reply.code})`);
      }
      return;
    }

    if (mech === 'LOGIN') {
      const step1 = await proto.sendCommand('AUTH LOGIN');
      if (step1.code !== 334) {
        throw new Error(`SMTP AUTH LOGIN rejected (${step1.code})`);
      }
      const step2 = await proto.sendCommand(
        Buffer.from(params.account, 'utf8').toString('base64'),
      );
      if (step2.code !== 334) {
        throw new Error(`SMTP AUTH LOGIN username rejected (${step2.code})`);
      }
      const step3 = await proto.sendCommand(
        Buffer.from(params.token, 'utf8').toString('base64'),
      );
      if (step3.code !== 235) {
        throw new Error(`SMTP AUTH LOGIN password rejected (${step3.code})`);
      }
      return;
    }

    // AUTH NTLM (NTLMSSP Type 1 -> Type 2 -> Type 3).
    const negotiateB64 = buildNtlmNegotiateMessage().toString('base64');
    const challengeReply = await proto.sendCommand(`AUTH NTLM ${negotiateB64}`);
    if (challengeReply.code !== 334 || !challengeReply.lines[0]) {
      throw new Error(
        `SMTP AUTH NTLM challenge failed (${challengeReply.code})`,
      );
    }
    const challengeBuf = Buffer.from(challengeReply.lines[0].trim(), 'base64');
    const authenticateB64 = buildNtlmAuthenticateMessage(
      challengeBuf,
      params.account,
      params.token,
    ).toString('base64');
    const finalReply = await proto.sendCommand(authenticateB64);
    if (finalReply.code !== 235) {
      throw new Error(`SMTP AUTH NTLM failed (${finalReply.code})`);
    }
  }

  /** Sends a localized registration verification code email (`GET /api/verification`). */
  async sendRegistrationVerificationEmail(
    email: string,
    code: string,
    language: BackendLanguage,
  ): Promise<void> {
    const systemName = this.optionCenter.get('SystemName').trim() || 'New API';
    const subject = translateBackend(language, 'email.verification.subject', {
      SystemName: systemName,
    });
    const greeting = escapeHtml(
      translateBackend(language, 'email.verification.greeting', {
        SystemName: systemName,
      }),
    );
    const codeLine = translateBackend(language, 'email.verification.code', {
      Code: `<strong>${escapeHtml(code)}</strong>`,
    });
    const validity = escapeHtml(
      translateBackend(language, 'email.verification.validity', {
        Minutes: VERIFICATION_VALID_MINUTES,
      }),
    );
    const html = `<p>${greeting}</p><p>${codeLine}</p><p>${validity}</p>`;
    await this.sendEmail({to: email, subject, html});
  }

  /** Sends a localized password reset link email (`GET /api/reset_password`). */
  async sendPasswordResetEmail(
    email: string,
    token: string,
    language: BackendLanguage,
  ): Promise<void> {
    const systemName = this.optionCenter.get('SystemName').trim() || 'New API';
    const rawServerAddress =
      this.optionCenter.get('ServerAddress').trim().replace(/\/+$/, '') ||
      'http://localhost:3000';
    const resetUrl = `${rawServerAddress}/user/reset?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;
    const escapedUrl = escapeHtml(resetUrl);

    const subject = translateBackend(language, 'email.password_reset.subject', {
      SystemName: systemName,
    });
    const greeting = escapeHtml(
      translateBackend(language, 'email.password_reset.greeting', {
        SystemName: systemName,
      }),
    );
    const linkLine = translateBackend(language, 'email.password_reset.link', {
      Link: `<a href="${escapedUrl}">${escapedUrl}</a>`,
    });
    const fallback = `${escapeHtml(
      translateBackend(language, 'email.password_reset.link_fallback'),
    )} ${escapedUrl}`;
    const validity = escapeHtml(
      translateBackend(language, 'email.password_reset.validity', {
        Minutes: VERIFICATION_VALID_MINUTES,
      }),
    );
    const html = `<p>${greeting}</p><p>${linkLine}</p><p>${fallback}</p><p>${validity}</p>`;
    await this.sendEmail({to: email, subject, html});
  }

  /** Sends a localized security change notice email (e.g. after password change). */
  async sendSecurityChangeNoticeEmail(
    email: string,
    eventKey: string,
    language: BackendLanguage,
  ): Promise<void> {
    const systemName = this.optionCenter.get('SystemName').trim() || 'New API';
    const subject = translateBackend(
      language,
      'email.security_notice.subject',
      {SystemName: systemName},
    );
    const eventText = escapeHtml(translateBackend(language, eventKey));
    const changed = translateBackend(
      language,
      'email.security_notice.changed',
      {
        SystemName: escapeHtml(systemName),
        Event: eventText,
      },
    );
    const advice = escapeHtml(
      translateBackend(language, 'email.security_notice.advice'),
    );
    const html = `<p>${changed}</p><p>${advice}</p>`;
    await this.sendEmail({to: email, subject, html});
  }
}
