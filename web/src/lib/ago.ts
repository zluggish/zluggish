import { t } from './i18n/shared';

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

const steps = [
  { unit: 'minute', ms: 60_000, below: 60 },
  { unit: 'hour', ms: 3_600_000, below: 24 },
  { unit: 'day', ms: 86_400_000, below: 30 },
  { unit: 'month', ms: 2_629_800_000, below: 12 },
] as const;

const year = { unit: 'year', ms: 31_557_600_000 } as const;

export function ago(value: number) {
  const elapsed = Math.max(0, Date.now() - value);

  if (elapsed < 60_000) {
    return t('user_just_now');
  }
  const step = steps.find(({ ms, below }) => elapsed / ms < below) ?? year;

  return relative.format(-Math.floor(elapsed / step.ms), step.unit);
}
