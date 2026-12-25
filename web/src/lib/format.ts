import { t } from './i18n/index';

export const day = (iso: string) =>
  new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });

export const longDay = (iso: string) =>
  new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });

export const stamp = (value: string | number) =>
  new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

export const km = (metres: number) =>
  t('km', {
    value1: (metres / 1000).toLocaleString([], { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  });

export function duration(minutes: number) {
  const total = Math.round(minutes);

  return total < 60
    ? t('min', { value1: total })
    : t('h_min', { value1: Math.floor(total / 60).toLocaleString(), value2: total % 60 });
}

const pad = (value: number) => String(value).padStart(2, '0');

export function hms(ms: number) {
  const s = Math.round(ms / 1000);

  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

export function clock(ms: number) {
  const s = Math.round(ms / 1000);

  return s >= 3600 ? hms(ms) : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
