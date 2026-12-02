/**
 * ISO 周：周一为一周开始
 */
export function getIsoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return { week_year: d.getUTCFullYear(), week_number: weekNo };
}

/**
 * 获取指定日期所在周的日期范围（周一到周日）
 * @param {Date|string} [date=new Date()] - 日期
 * @returns {{ monday: string, sunday: string, dates: string[] }}
 */
export function getWeekRange(date = new Date()) {
  const base = typeof date === 'string' ? new Date(date) : new Date(date);
  const day = base.getDay(); // 0=周日, 1=周一, ..., 6=周六
  const mondayOffset = day === 0 ? -6 : 1 - day;

  const monday = new Date(base);
  monday.setDate(base.getDate() + mondayOffset);
  monday.setHours(0, 0, 0, 0);

  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(0, 0, 0, 0);

  const format = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const dates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    dates.push(format(d));
  }

  return {
    monday: format(monday),
    sunday: format(sunday),
    dates,
  };
}
