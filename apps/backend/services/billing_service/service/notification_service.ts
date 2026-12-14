import * as crypto from 'node:crypto';
import {and, eq, gte, isNull} from 'drizzle-orm';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import type {EmailService} from '../../../framework/messaging/email_service.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  parseUserSetting,
  users,
  type UserSettingJson,
} from '../../user_service/domain/user.js';
import {getQuotaPerUnit} from './pricing_engine.js';

/** Maximum notices allowed per `(userId, noticeType)` within `NOTIFICATION_LIMIT_DURATION_MINUTE` (`constant/notify.go`). */
export const NOTIFY_LIMIT_COUNT = 2;

/** Sliding/fixed rate-limit window duration in minutes (`10` minutes). */
export const NOTIFICATION_LIMIT_DURATION_MINUTE = 10;

/** Canonical notice category constants (`new-api/relaykit/dto/notify.go`). */
export const NotifyType = {
  QuotaExceed: 'quota_exceed',
  ChannelUpdate: 'channel_update',
  ChannelTest: 'channel_test',
  ChannelAutoDisable: 'channel_auto_disable',
  ChannelAutoEnable: 'channel_auto_enable',
} as const;

const CONTENT_VALUE_PARAM = '{{value}}';

/** Atomic Valkey Lua fixed-window counter for `notify_limit:<userId>:<noticeType>`. */
export const NOTIFY_LIMIT_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
if count > tonumber(ARGV[1]) then
  return 0
end
return 1`;

/** Structured notification payload (`dto.Notify`). */
export interface UserNotice {
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly values?: readonly unknown[];
}

/** Outbound webhook JSON body (`new-api/service/webhook.go:WebhookPayload`). */
export interface WebhookPayload {
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly values?: readonly unknown[];
  readonly timestamp: number;
}

/** Computes lowercase hex HMAC-SHA256 signature for `X-Webhook-Signature`. */
export function generateWebhookSignature(
  secret: string,
  payloadBytes: Uint8Array | string,
): string {
  return crypto.createHmac('sha256', secret).update(payloadBytes).digest('hex');
}

function renderValuePlaceholders(
  template: string,
  values?: readonly unknown[],
): string {
  if (!values || values.length === 0) {
    return template;
  }
  let out = template;
  for (const val of values) {
    const idx = out.indexOf(CONTENT_VALUE_PARAM);
    if (idx === -1) {
      break;
    }
    out =
      out.slice(0, idx) +
      String(val) +
      out.slice(idx + CONTENT_VALUE_PARAM.length);
  }
  return out;
}

/** Formats a raw integer quota into a display string (`$X.XXXXXX` or raw tokens). */
export function formatQuotaForNotice(
  quota: number,
  optionCenter: OptionCenter,
): string {
  const displayInCurrency = optionCenter.getBool(
    'DisplayInCurrencyEnabled',
    true,
  );
  const displayType =
    optionCenter.get('general_setting.quota_display_type') || 'USD';
  const quotaPerUnit = getQuotaPerUnit(optionCenter);
  if (!displayInCurrency || displayType === 'TOKENS' || quotaPerUnit <= 0) {
    return String(Math.trunc(quota));
  }
  const usd = quota / quotaPerUnit;
  if (displayType === 'CNY') {
    const rate = optionCenter.getFloat('USDExchangeRate', 7.3);
    return `¥${(usd * rate).toFixed(2)}`;
  }
  if (displayType === 'CUSTOM') {
    const sym =
      optionCenter.get('general_setting.custom_currency_symbol') || '¤';
    const rate = optionCenter.getFloat(
      'general_setting.custom_currency_exchange_rate',
      1,
    );
    return `${sym}${(usd * rate).toFixed(2)}`;
  }
  return `$${usd.toFixed(2)}`;
}

/**
 * Reports whether a charge moving balance from `beforeQuota` to `afterQuota` crosses the
 * low-balance warning threshold downward (`new-api/service/quota.go:quotaReminderDue`).
 */
export function isQuotaReminderDue(
  optionCenter: OptionCenter,
  userSetting: UserSettingJson,
  beforeQuota: number,
  afterQuota: number,
): boolean {
  if (!optionCenter.getBool('QuotaRemindEnabled', true)) {
    return false;
  }
  if (userSetting.quota_warning_enabled === false) {
    return false;
  }
  const threshold =
    userSetting.quota_warning_threshold !== undefined &&
    userSetting.quota_warning_threshold !== 0
      ? userSetting.quota_warning_threshold
      : optionCenter.getFloat('QuotaRemindThreshold', 1000);
  return beforeQuota >= threshold && afterQuota < threshold;
}

/** Dependencies for `UserNotificationService`. */
export interface UserNotificationServiceDeps {
  readonly db: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly emailService?: EmailService;
  readonly valkey?: ValkeyClientLike;
  readonly fetchFn?: typeof fetch;
  readonly nowMs?: () => number;
  readonly onLog?: (line: string) => void;
}

/**
 * Multi-channel notification dispatcher (`email`, `webhook`, `bark`, `gotify`) with
 * per-user & per-notice-type rate limiting (`NOTIFY_LIMIT_COUNT=2` per `10` minutes)
 * matching `new-api/service/user_notify.go`, `webhook.go`, and `notify-limit.go`.
 */
export class UserNotificationService {
  private readonly fetchFn: typeof fetch;
  private readonly nowMs: () => number;
  private readonly memoryLimits = new Map<
    string,
    {count: number; windowStartMs: number}
  >();

  constructor(private readonly deps: UserNotificationServiceDeps) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  private nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  /** Checks and increments the `(userId, noticeType)` rate limit (`2` per `10` minutes). */
  async checkNotificationLimit(
    userId: number,
    noticeType: string,
  ): Promise<boolean> {
    const durationSec = NOTIFICATION_LIMIT_DURATION_MINUTE * 60;

    if (this.deps.valkey) {
      const key = `notify_limit:${userId}:${noticeType}`;
      const res = await this.deps.valkey.eval(
        NOTIFY_LIMIT_LUA,
        1,
        key,
        String(NOTIFY_LIMIT_COUNT),
        String(durationSec),
      );
      return Number(res) === 1;
    }

    const key = `${userId}:${noticeType}`;
    const now = this.nowMs();
    const durationMs = durationSec * 1000;

    const existing = this.memoryLimits.get(key);
    if (!existing || now - existing.windowStartMs >= durationMs) {
      this.memoryLimits.set(key, {count: 1, windowStartMs: now});
      return 1 <= NOTIFY_LIMIT_COUNT;
    }
    existing.count += 1;
    return existing.count <= NOTIFY_LIMIT_COUNT;
  }

  private async sendHttpRequest(params: {
    url: string;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
  }): Promise<void> {
    const workerUrl = this.deps.optionCenter.get('WorkerUrl').trim();
    const workerKey = this.deps.optionCenter.get('WorkerValidKey').trim();

    if (workerUrl !== '') {
      const targetEndpoint = `${workerUrl.replace(/\/+$/, '')}/`;
      const resp = await this.fetchFn(targetEndpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          ...(workerKey ? {Authorization: `Bearer ${workerKey}`} : {}),
        },
        body: JSON.stringify({
          url: params.url,
          key: workerKey,
          method: params.method,
          headers: params.headers,
          body: params.body ?? '',
        }),
      });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(
          `worker notify request failed with status ${resp.status}`,
        );
      }
      return;
    }

    const resp = await this.fetchFn(params.url, {
      method: params.method,
      redirect: 'manual',
      headers: params.headers,
      body: params.method === 'POST' ? params.body : undefined,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`notify request failed with status code: ${resp.status}`);
    }
  }

  /** Sends a notification to a single user across their configured channel (`email`/`webhook`/`bark`/`gotify`). */
  async notifyUser(
    userId: number,
    userEmail: string,
    userSetting: UserSettingJson,
    notice: UserNotice,
  ): Promise<void> {
    const channel = userSetting.notify_type || 'email';
    const allowed = await this.checkNotificationLimit(userId, notice.type);
    if (!allowed) {
      throw new Error(
        `notification limit exceeded for user ${userId} with type ${channel}`,
      );
    }

    const renderedContent = renderValuePlaceholders(
      notice.content,
      notice.values,
    );

    switch (channel) {
      case 'email': {
        const to =
          (userSetting.notification_email ?? '').trim() || userEmail.trim();
        if (!to || !this.deps.emailService) {
          this.deps.onLog?.(
            `[SYS] user ${userId} has no email or email service unavailable, skip sending email`,
          );
          return;
        }
        await this.deps.emailService.sendEmail({
          to,
          subject: notice.title,
          html: renderedContent,
        });
        return;
      }

      case 'webhook': {
        const webhookUrl = (userSetting.webhook_url ?? '').trim();
        if (!webhookUrl) {
          this.deps.onLog?.(
            `[SYS] user ${userId} has no webhook url, skip sending webhook`,
          );
          return;
        }
        const payload: WebhookPayload = {
          type: notice.type,
          title: notice.title,
          content: renderedContent,
          ...(notice.values && notice.values.length > 0
            ? {values: notice.values}
            : {}),
          timestamp: this.nowSeconds(),
        };
        const payloadJson = JSON.stringify(payload);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        const secret = userSetting.webhook_secret ?? '';
        if (secret !== '') {
          headers['X-Webhook-Signature'] = generateWebhookSignature(
            secret,
            payloadJson,
          );
        }
        await this.sendHttpRequest({
          url: webhookUrl,
          method: 'POST',
          headers,
          body: payloadJson,
        });
        return;
      }

      case 'bark': {
        const barkUrl = (userSetting.bark_url ?? '').trim();
        if (!barkUrl) {
          this.deps.onLog?.(
            `[SYS] user ${userId} has no bark url, skip sending bark`,
          );
          return;
        }
        const finalUrl = barkUrl
          .replaceAll('{{title}}', encodeURIComponent(notice.title))
          .replaceAll('{{content}}', encodeURIComponent(renderedContent));
        await this.sendHttpRequest({
          url: finalUrl,
          method: 'GET',
          headers: {
            'User-Agent': 'OneAPI-Bark-Notify/1.0',
          },
        });
        return;
      }

      case 'gotify': {
        const gotifyUrl = (userSetting.gotify_url ?? '').trim();
        const gotifyToken = (userSetting.gotify_token ?? '').trim();
        if (!gotifyUrl || !gotifyToken) {
          this.deps.onLog?.(
            `[SYS] user ${userId} has no gotify url or token, skip sending gotify`,
          );
          return;
        }
        const rawPriority = userSetting.gotify_priority;
        const priority =
          typeof rawPriority === 'number' &&
          Number.isFinite(rawPriority) &&
          rawPriority >= 0 &&
          rawPriority <= 10
            ? Math.trunc(rawPriority)
            : 5;
        const finalUrl = `${gotifyUrl.replace(/\/+$/, '')}/message?token=${encodeURIComponent(gotifyToken)}`;
        await this.sendHttpRequest({
          url: finalUrl,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': 'NewAPI-Gotify-Notify/1.0',
          },
          body: JSON.stringify({
            title: notice.title,
            message: renderedContent,
            priority,
          }),
        });
        return;
      }

      default:
        return;
    }
  }

  /** Evaluates low-balance threshold crossing after settlement and dispatches an alert when due. */
  async checkAndSendQuotaNotify(params: {
    userId: number;
    userEmail: string;
    userSetting: UserSettingJson;
    beforeQuota: number;
    afterQuota: number;
    isSubscription?: boolean;
  }): Promise<boolean> {
    if (
      !isQuotaReminderDue(
        this.deps.optionCenter,
        params.userSetting,
        params.beforeQuota,
        params.afterQuota,
      )
    ) {
      return false;
    }
    const formattedRemain = formatQuotaForNotice(
      params.afterQuota,
      this.deps.optionCenter,
    );
    const title = params.isSubscription
      ? 'Subscription quota running low'
      : 'Account balance running low';
    const notifyType = params.userSetting.notify_type || 'email';
    const serverAddr =
      this.deps.optionCenter.get('ServerAddress').trim().replace(/\/+$/, '') ||
      '';
    const walletLink = serverAddr ? `${serverAddr}/wallet` : '/wallet';

    const content =
      notifyType === 'bark' || notifyType === 'gotify'
        ? `${title}: remaining quota ${formattedRemain}`
        : `<p>${title}: your remaining quota is <strong>${formattedRemain}</strong>. Top up at <a href="${walletLink}">${walletLink}</a>.</p>`;
    const values =
      notifyType === 'bark' || notifyType === 'gotify'
        ? [title, formattedRemain]
        : [title, formattedRemain, walletLink, walletLink];

    try {
      await this.notifyUser(
        params.userId,
        params.userEmail,
        params.userSetting,
        {
          type: NotifyType.QuotaExceed,
          title,
          content,
          values,
        },
      );
      return true;
    } catch (err) {
      this.deps.onLog?.(
        `[SYS_ERR] failed to send quota notify to user ${params.userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Sends channel health notices to administrators who enabled `channel_notify_enabled`
   * (root receives them by default unless opted out; non-root admins opt in explicitly).
   */
  async notifyChannelWatchers(
    noticeType: string,
    render: (lang: string) => {subject: string; content: string},
  ): Promise<number> {
    return this.notifyAdmins(
      noticeType,
      (role, setting) => {
        if (setting.channel_notify_enabled !== undefined) {
          return Boolean(setting.channel_notify_enabled);
        }
        return role >= USER_ROLE.ROOT;
      },
      render,
    );
  }

  /** Sends upstream model catalog update notices to opted-in administrators. */
  async notifyUpstreamModelUpdateWatchers(
    render: (lang: string) => {subject: string; content: string},
  ): Promise<number> {
    return this.notifyAdmins(
      NotifyType.ChannelUpdate,
      (_role, setting) => Boolean(setting.upstream_model_update_notify_enabled),
      render,
    );
  }

  private async notifyAdmins(
    noticeType: string,
    receives: (role: number, setting: UserSettingJson) => boolean,
    render: (lang: string) => {subject: string; content: string},
  ): Promise<number> {
    const adminRows = await this.deps.db
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        setting: users.setting,
      })
      .from(users)
      .where(
        and(
          eq(users.status, 1),
          gte(users.role, USER_ROLE.ADMIN),
          isNull(users.deletedAt),
        ),
      );

    let sentCount = 0;
    for (const admin of adminRows) {
      const setting = parseUserSetting(admin.setting);
      if (!receives(admin.role, setting)) {
        continue;
      }
      const {subject, content} = render(setting.language ?? '');
      try {
        await this.notifyUser(admin.id, admin.email, setting, {
          type: noticeType,
          title: subject,
          content,
        });
        sentCount += 1;
      } catch (err) {
        this.deps.onLog?.(
          `[SYS] failed to send notice ${noticeType} to user ${admin.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return sentCount;
  }
}
