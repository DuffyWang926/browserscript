/**
 * 将 TIME 转为当日分钟数
 */
function toMinutes(timeStr) {
  const [h, m, s] = timeStr.split(':').map(Number);
  return h * 60 + m + (s ? s / 60 : 0);
}

/**
 * 检测时间段是否与已有块重叠（不允许重叠）
 * @param {{ start_time: string, end_time: string }} candidate
 * @param {Array<{ start_time: string, end_time: string, id?: number }>} existing
 * @param {number} [excludeId]
 */
export function hasOverlap(candidate, existing, excludeId) {
  const a0 = toMinutes(candidate.start_time);
  const a1 = toMinutes(candidate.end_time);
  if (a1 <= a0) return true;

  for (const block of existing) {
    if (excludeId && block.id === excludeId) continue;
    const b0 = toMinutes(block.start_time);
    const b1 = toMinutes(block.end_time);
    if (a0 < b1 && b0 < a1) return true;
  }
  return false;
}

/**
 * 未填开始时间时使用当前时间（HH:mm:ss）
 */
export function defaultStartTime(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}
