const dateFormatter = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const relativeFormatter = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'always' });
const units = [
  ['year', 365 * 86400],
  ['month', 30 * 86400],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
] as const;

export function blameDate(iso: string, mode: 'date' | 'relative', now = Date.now()): string {
  const date = new Date(iso);
  if (mode === 'date') return dateFormatter.format(date);
  const diff = (date.getTime() - now) / 1000;
  for (const [unit, seconds] of units) {
    if (Math.abs(diff) >= seconds)
      return relativeFormatter.format(Math.trunc(diff / seconds), unit);
  }
  return '刚刚';
}
