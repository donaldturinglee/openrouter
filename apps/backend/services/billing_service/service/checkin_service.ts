import {randomInt} from 'node:crypto';
import {and, desc, eq, isNull, lte, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {LogOther, LogType} from '../../relay_service/domain/log.js';
import {insertLogRow} from '../../relay_service/repository/log_repository.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {users} from '../../user_service/domain/user.js';
import type {AuthCacheManager} from '../../user_service/service/auth_cache_service.js';
import {checkins, type CheckinRow} from '../domain/checkin.js';
import {MAX_WALLET_QUOTA, validateWalletQuota} from '../domain/quota_math.js';

export class CheckinService {
  private readonly nowSeconds: () => number;
  private readonly logDb: DatabaseClient;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      logDb?: DatabaseClient;
      optionCenter: OptionCenter;
      authCache: AuthCacheManager;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.logDb = deps.logDb ?? deps.db;
  }

  private currentUtcDateString(): string {
    return new Date(this.nowSeconds() * 1000).toISOString().slice(0, 10);
  }

  async getCheckinStatus(
    userId: number,
    monthPrefix?: string,
  ): Promise<{
    enabled: boolean;
    min_quota: number;
    max_quota: number;
    today: string;
    checked_in_today: boolean;
    today_quota: number;
    total_checkins: number;
    records: CheckinRow[];
  }> {
    const oc = this.deps.optionCenter;
    const enabled = oc.getBool('checkin_setting.enabled', false);
    const minQuota = Math.max(0, oc.getInt('checkin_setting.min_quota', 1_000));
    const maxQuota = Math.max(
      minQuota,
      oc.getInt('checkin_setting.max_quota', 10_000),
    );
    const today = this.currentUtcDateString();
    const targetMonth =
      monthPrefix && /^\d{4}-\d{2}$/.test(monthPrefix.trim())
        ? monthPrefix.trim()
        : today.slice(0, 7);

    const allUserRows = await this.deps.db
      .select()
      .from(checkins)
      .where(eq(checkins.userId, userId))
      .orderBy(desc(checkins.checkinDate));

    const todayRow = allUserRows.find((r) => r.checkinDate === today);
    const monthRecords = allUserRows.filter((r) =>
      r.checkinDate.startsWith(targetMonth),
    );

    return {
      enabled,
      min_quota: minQuota,
      max_quota: maxQuota,
      today,
      checked_in_today: Boolean(todayRow),
      today_quota: todayRow?.quotaAwarded ?? 0,
      total_checkins: allUserRows.length,
      records: monthRecords,
    };
  }

  /** Performs daily check-in (`POST /api/user/checkin`, controlled by `checkin_setting.enabled` + `TurnstileCheck`). */
  async performDailyCheckin(userId: number): Promise<{
    checkin_date: string;
    quota_awarded: number;
  }> {
    const oc = this.deps.optionCenter;
    if (!oc.getBool('checkin_setting.enabled', false)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Daily check-in is not enabled',
      });
    }

    const minQuota = Math.max(0, oc.getInt('checkin_setting.min_quota', 1_000));
    const maxQuota = Math.max(
      minQuota,
      oc.getInt('checkin_setting.max_quota', 10_000),
    );
    const awarded =
      maxQuota > minQuota ? randomInt(minQuota, maxQuota + 1) : minQuota;
    if (awarded > 0) {
      validateWalletQuota(awarded);
    }

    const nowSec = this.nowSeconds();
    const today = this.currentUtcDateString();
    let username = '';

    await this.deps.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(checkins)
        .values({
          userId,
          checkinDate: today,
          quotaAwarded: awarded,
          createdAt: nowSec,
        })
        .onConflictDoNothing({
          target: [checkins.userId, checkins.checkinDate],
        })
        .returning({id: checkins.id});

      if (inserted.length !== 1) {
        throw new ResponseError({
          statusCode: 400,
          message: 'You have already checked in today',
        });
      }

      const updated = await tx
        .update(users)
        .set({
          quota: sql`${users.quota} + ${awarded}`,
        })
        .where(
          and(
            eq(users.id, userId),
            isNull(users.deletedAt),
            lte(users.quota, MAX_WALLET_QUOTA - awarded),
          ),
        )
        .returning({username: users.username});

      if (updated.length !== 1) {
        throw new ResponseError({
          statusCode: 400,
          message: `wallet quota exceeds ${MAX_WALLET_QUOTA}`,
        });
      }
      username = updated[0]!.username;
    });

    if (awarded > 0) {
      await this.deps.authCache.applyUserQuotaDelta(userId, awarded);
    }

    const other = new LogOther();
    other.setPublic('checkin_date', today);
    const content = other.setContent([
      {
        key: 'Daily check-in reward ({{date}})',
        params: {date: today},
      },
    ]);
    await insertLogRow(this.logDb, {
      userId,
      createdAt: nowSec,
      type: LogType.QuotaAdjustment,
      content,
      username,
      quota: awarded,
      other: other.jsonString(),
    });

    return {
      checkin_date: today,
      quota_awarded: awarded,
    };
  }
}
