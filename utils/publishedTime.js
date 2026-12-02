// Relative YouTube labels are estimates. Date-level labels use Shanghai midnight.
export function parsePublishedTime(value, reference = new Date()) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d{9,10}$/.test(String(value).trim())) {
    const timestamp = Number(value);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('发布时间必须为非负秒级 Unix 时间戳');
    return timestamp;
  }
  const input = String(value).trim().replace(/^(?:streamed|premiered)\s+/i, '').replace(/^直播于\s*/, '');
  const base = new Date(reference);
  if (!Number.isFinite(base.getTime())) throw new Error('无效参考日期');
  const local = new Date(base.getTime() + 8 * 3600000);
  const calendar = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  const dateTimestamp = date => Math.floor((date.getTime() - 8 * 3600000) / 1000);
  if (/^(today|今天|刚刚|just now)$/i.test(input)) return dateTimestamp(calendar);
  if (/^(yesterday|昨天)$/i.test(input)) {calendar.setUTCDate(calendar.getUTCDate()-1);return dateTimestamp(calendar);}
  const match = input.match(/^(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mo|years?|y)\s+ago$/i)
    || input.match(/^(\d+)\s*(秒|分钟|小时|天|周|星期|个月|月|年)前$/);
  if (match) {
    const count=Number(match[1]);const unit=match[2].toLowerCase();
    if (!Number.isSafeInteger(count)) throw new Error('发布时间偏移超出范围');
    if (/^(s|sec|second|秒)/.test(unit)) return Math.floor(base.getTime()/1000)-count;
    if (/^(m$|min|分钟)/.test(unit)) return Math.floor(base.getTime()/1000)-count*60;
    if (/^(h|hour|小时)/.test(unit)) return Math.floor(base.getTime()/1000)-count*3600;
    if (/^(d|day|天)/.test(unit)) calendar.setUTCDate(calendar.getUTCDate()-count);
    else if (/^(w|week|周|星期)/.test(unit)) calendar.setUTCDate(calendar.getUTCDate()-count*7);
    else {
      const day=calendar.getUTCDate();calendar.setUTCDate(1);
      if (/^(mo|month|个月|月)/.test(unit)) calendar.setUTCMonth(calendar.getUTCMonth()-count);
      else calendar.setUTCFullYear(calendar.getUTCFullYear()-count);
      const last=new Date(Date.UTC(calendar.getUTCFullYear(),calendar.getUTCMonth()+1,0)).getUTCDate();
      calendar.setUTCDate(Math.min(day,last));
    }
    return dateTimestamp(calendar);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const date=new Date(`${input}T00:00:00+08:00`);
    if (Number.isFinite(date.getTime()) && new Date(date.getTime()+8*3600000).toISOString().slice(0,10)===input) return Math.floor(date.getTime()/1000);
  }
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(input) && Number.isFinite(Date.parse(input))) return Math.floor(Date.parse(input)/1000);
  throw new Error(`无法解析发布时间：${value}，未写入数据库`);
}