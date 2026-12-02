/**
 * AI 复盘提示词组装（MVP：仅生成文本，不调用模型）
 */
export function buildAiReviewPrompt({
  date,
  goalsSummary,
  abilitiesSummary,
  todayTodosSummary,
  timeBlocksSummary,
}) {
  return `你是一位个人成长教练。请根据以下数据，用简洁中文输出复盘报告。

## 复盘日期
${date}

## 一、目标推进对照
${goalsSummary || '（暂无目标数据）'}

## 二、能力修炼达成
${abilitiesSummary || '（暂无能力数据）'}

## 三、今日待办完成情况
${todayTodosSummary || '（暂无待办数据）'}

## 四、时间分配与浪费分析
根据用户当日录入的时间段（圆盘数据），分析：
1. 时间主要花在哪些类别（固定日常 / 能力修炼 / 临时事务 / 睡眠等）
2. 是否存在明显浪费时间或可以优化的时段
3. 给出次日或短期可执行的 2~3 条优化建议

### 当日时间录入
${timeBlocksSummary || '（用户今日未录入时间块，无法分析时间分布）'}

## 输出要求
- 分四段：目标对照、能力分析、待办总结、时间优化建议
- 对未完成任务与未达标能力给出提醒，语气建设性
- 不要编造用户未提供的数据`;
}
