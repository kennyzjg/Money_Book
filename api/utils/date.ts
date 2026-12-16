/**
 * 日期与月份校验工具（统一使用东八区 Asia/Shanghai，避免 UTC 服务器跨日偏差）
 */

const BEIJING_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 返回东八区当天日期 YYYY-MM-DD */
export function getBeijingDate(date = new Date()): string {
  return BEIJING_DATE_FMT.format(date);
}

/** 返回东八区当月 YYYY-MM */
export function getBeijingMonth(date = new Date()): string {
  return getBeijingDate(date).slice(0, 7);
}

/** 校验 YYYY-MM 格式且月份在 01-12 之间 */
export function isValidMonth(month: unknown): month is string {
  if (typeof month !== 'string') return false;
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return false;
  const mon = Number(m[2]);
  return mon >= 1 && mon <= 12;
}

/** 校验 YYYY-MM-DD 格式且为真实存在的公历日期（拒绝 2026-02-30 等） */
export function isValidDate(date: unknown): date is string {
  if (typeof date !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return false;
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const d = Number(m[3]);
  if (mon < 1 || mon > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mon - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mon - 1 &&
    dt.getUTCDate() === d
  );
}
