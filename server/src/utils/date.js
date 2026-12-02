/**
 * ISO 周：周一为一周开始
 */
export function compareDate(date,newDate) {
  if (!newDate) return false;
    
    const d1 = new Date(date);
    const d2 = new Date(newDate);
    
    // 清除时间部分，只比较日期
    d1.setHours(0, 0, 0, 0);
    d2.setHours(0, 0, 0, 0);
    
    const diffTime = d2 - d1;
    const diffDays = diffTime / (1000 * 60 * 60 * 24);
    
    return diffDays;
}
export function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 根据周期类型计算任务在候选日期中的可执行日期
 * @param {string[]} remainDates - 候选日期数组，格式 YYYY-MM-DD
 * @param {string|null} last_date - 锚点日期
 * @param {string} cycle_type - 周期类型：daily / weekly / monthly
 * @param {object} config - 周期配置
 * @returns {string[]} 可执行日期数组
 */
export function calculateExecuteDates(remainDates, last_date, cycle_type, config) {
  const executeDates = [];
  const endDay = remainDates[remainDates.length - 1];

  switch (cycle_type) {
    case 'daily': {
      return [...remainDates];
    }
    case 'weekly': {
      const { days, dayOfWeek } = config || {};
      if (days) {
        let current = new Date(last_date || remainDates[0]);
        const end = new Date(endDay);

        while (current <= end) {
          const dayStr = formatDate(current);
          if (remainDates.includes(dayStr)) {
            executeDates.push(dayStr);
          }
          current.setDate(current.getDate() + Number(days));
        }
      } else if (dayOfWeek !== undefined) {
        for (const dayStr of remainDates) {
          if (new Date(dayStr).getDay() === Number(dayOfWeek)) {
            executeDates.push(dayStr);
          }
        }
      }
      break;
    }
    case 'monthly': {
      const { dayOfMonth } = config || {};
      const targetDay = Number(dayOfMonth) || 1;

      for (const dayStr of remainDates) {
        if (new Date(dayStr).getDate() === targetDay) {
          executeDates.push(dayStr);
        }
      }
      break;
    }
  }

  return executeDates;
}