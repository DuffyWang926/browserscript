/**
 * 权重：用户有值用用户的，否则均分
 * @param {Array<{ weight?: number | null }>} items
 */
export function resolveWeights(items) {
  const defined = items.filter((i) => i.weight != null && !Number.isNaN(Number(i.weight)));
  if (defined.length === items.length && items.length > 0) {
    const sum = defined.reduce((s, i) => s + Number(i.weight), 0);
    return items.map((i) => ({ ...i, effectiveWeight: Number(i.weight) / (sum || 1) }));
  }
  const w = items.length ? 1 / items.length : 0;
  return items.map((i) => ({ ...i, effectiveWeight: w }));
}

/**
 * 能力对目标的贡献：等级占比 × 等级内完成度 × 关联权重
 */
export function abilityContribution(ability, linkWeight) {
  const levelRatio = ability.max_level > 0 ? ability.current_level / ability.max_level : 0;
  const taskProgress = Number(ability.progress) || 0;
  return levelRatio * taskProgress * linkWeight;
}

/**
 * 子任务完成度（仅 completed 计入）
 */
export function abilityTaskProgress(tasks) {
  if (!tasks.length) return 0;
  const weighted = resolveWeights(tasks);
  let done = 0;
  for (const t of weighted) {
    if (t.status === '2') done += t.effectiveWeight;
  }
  return done;
}

/**
 * 今日成长分：完成一项 +10，未完成不计
 */
export function dailyScore(completedTodoCount) {
  return completedTodoCount * 10;
}
