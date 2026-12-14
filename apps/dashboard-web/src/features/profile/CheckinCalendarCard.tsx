import {
  Badge,
  Button,
  Card,
  Heading,
  Separator,
  Text,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';
import {toIntlLocale} from '@/utilities/i18n';

interface CheckinRecordDto {
  id: number;
  checkinDate: string;
  quotaAwarded: number;
  createdAt: number;
}

interface CheckinStatusDto {
  enabled: boolean;
  min_quota: number;
  max_quota: number;
  today: string;
  checked_in_today: boolean;
  today_quota: number;
  total_checkins: number;
  records: CheckinRecordDto[];
}

/**
 * Daily check-in calendar card rendered on `/profile` (`ROADMAP.md:324`):
 * displays monthly checked-in days and triggers `POST /api/user/checkin`.
 */
export function CheckinCalendarCard(props: {
  onCheckedIn?: () => Promise<unknown>;
}) {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  const [submitting, setSubmitting] = useState(false);

  const {data, mutate} = useSWR<CheckinStatusDto>(
    'profile-checkin-status',
    async () => {
      const res = await api.get<ApiEnvelope<CheckinStatusDto>>(
        '/api/user/checkin',
        {disableDuplicate: true},
      );
      return (
        requireServerSuccess(res.data).data ?? {
          enabled: false,
          min_quota: 0,
          max_quota: 0,
          today: new Date().toISOString().slice(0, 10),
          checked_in_today: false,
          today_quota: 0,
          total_checkins: 0,
          records: [],
        }
      );
    },
  );

  if (!data || !data.enabled || typeof data.today !== 'string') {
    return null;
  }

  const safeRecords = Array.isArray(data.records) ? data.records : [];
  const [yearStr, monthStr] = data.today.split('-');
  const year = Number(yearStr) || new Date().getUTCFullYear();
  const monthIdx = (Number(monthStr) || 1) - 1;
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  const monthLabel = new Intl.DateTimeFormat(toIntlLocale(language), {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, monthIdx, 1)));

  const checkedDateSet = new Set(safeRecords.map((r) => r.checkinDate));

  const handleCheckIn = async () => {
    setSubmitting(true);
    try {
      const res = await api.post<
        ApiEnvelope<{checkin_date: string; quota_awarded: number}>
      >('/api/user/checkin', {}, {skipErrorHandler: true});
      const awarded = requireServerSuccess(res.data).data?.quota_awarded ?? 0;
      toast.success(
        `${t('Check-in successful')}: +${formatQuotaWithCurrency(awarded, currency, language)}`,
      );
      await Promise.all([mutate(), props.onCheckedIn?.()]);
    } catch (err) {
      handleServerError(err, t('Daily check-in failed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card padding="normal" data-testid="checkin-calendar-card">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <Heading as="h2" size="medium">
              {t('Daily Check-In')}
            </Heading>
            <Text size="small" className="block text-ink-muted">
              {monthLabel} · {t('Total Check-Ins')}:{' '}
              {formatNumber(data.total_checkins, language)}
            </Text>
          </div>

          <div className="flex items-center gap-2">
            {data.checked_in_today ? (
              <Badge variant="primary" size="small">
                {t('Checked in today')} (+
                {formatQuotaWithCurrency(data.today_quota, currency, language)})
              </Badge>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="small"
                disabled={submitting}
                onClick={() => void handleCheckIn()}
              >
                {submitting ? t('Checking in...') : t('Check In Now')}
              </Button>
            )}
          </div>
        </div>
        <Separator />

        <div className="grid grid-cols-7 gap-1.5 text-center text-xs">
          {Array.from({length: daysInMonth}, (_, idx) => {
            const day = idx + 1;
            const dateStr = `${String(year).padStart(4, '0')}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const checked = checkedDateSet.has(dateStr);
            const isToday = dateStr === data.today;
            return (
              <div
                key={dateStr}
                className={`rounded border py-1.5 font-medium ${
                  checked
                    ? 'border-brand bg-brand/15 text-ink'
                    : isToday
                      ? 'border-brand/60 text-ink'
                      : 'border-line text-ink-muted'
                }`}
              >
                {day}
              </div>
            );
          })}
        </div>
      </div>
    </Card>
  );
}
