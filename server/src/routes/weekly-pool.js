import { Router } from 'express';
import { query, getConnection } from '../db.js';
import { authRequired } from '../middleware/auth.js';
import { getIsoWeek, getWeekRange } from '../utils/week.js';
import { calculateExecuteDates, formatDate } from '../utils/date.js';

const router = Router();
router.use(authRequired);

// ============================
// 周任务池 CRUD
// ============================

/**
 * 辅助：获取当前 ISO 周
 */
function currentWeek() {
  return getIsoWeek(new Date());
}

/**
 * 同步指定周任务池任务的 daily_task_records
 * 根据 frequency / assign_date 计算本周可执行日期，增删对应 records
 * @param {object} connection - 数据库连接
 * @param {number} userId - 用户 ID
 */
async function syncPoolTaskRecords(connection,task, user_id) {
  const { ability_task_id, title, assign_date, frequency, frequency_config } = task;
  console.log('task',JSON.stringify(task))

  // 2. 获取本周可执行日期范围（当天到周日，与 getWeeklyRecords 逻辑一致）
  const { dates: weekDates } = getWeekRange(new Date());
  const todayStr = formatDate(new Date());
  const remainDates = weekDates.filter(d => d >= todayStr);
  // 4. 计算可执行日期
  const executeDates = calculateExecuteDates(remainDates, assign_date, frequency, frequency_config);
console.log('executeDates',JSON.stringify(executeDates))
  // 5. 查询当前任务在本周已有的 records（只查当天到周日）
  const datePlaceholders = remainDates.map(() => '?').join(',');
  const [allExisting] = await connection.query(
  `SELECT * FROM daily_task_records
   WHERE source_id = ? AND task_date IN (${datePlaceholders})`,
    [task.id, ...remainDates]
  );
console.log('allExisting',JSON.stringify(allExisting))
  // 6. 找出需要添加的日期
  const existingDateSet = new Set(allExisting.map(r => formatDate(new Date(r.task_date))));
  const datesToAdd = executeDates.filter(d => !existingDateSet.has(d));
console.log('datesToAdd',JSON.stringify(datesToAdd))
  // 7. 找出需要删除的 records（只删除未完成的，避免误删已完成记录）
  const executeDateSet = new Set(executeDates);
  const recordsToDelete = allExisting.filter(r => {
    const dateStr = formatDate(new Date(r.task_date));
    return !executeDateSet.has(dateStr);
  });
console.log('recordsToDelete',JSON.stringify(recordsToDelete))

  // 9. 插入缺失的 records
  for (const dayStr of datesToAdd) {
    const date = new Date(dayStr);
    console.log('dayStr',dayStr)
    await connection.query(
      `INSERT INTO daily_task_records 
       ( user_id, task_type, source_id, ability_id, ability_task_id, title, task_date, status, day_of_week, created_at) 
       VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        user_id,
        task.ability_id ? 'ability':'temp',
        task.id,
        task.ability_id,
        task.ability_task_id,
        title || '',
        dayStr,
        '0',
        date.getDay(),
      ]
    );
  }

  // 10. 删除多余的 records
  if (recordsToDelete.length > 0) {
    const deleteIds = recordsToDelete.map(r => r.id);
    await connection.query(
      `DELETE FROM daily_task_records WHERE id IN (${deleteIds.map(() => '?').join(',')})`,
      deleteIds
    );
  }
}

/**
 * GET /api/weekly-pool — 获取当前周的所有池内任务（关联 ability_tasks / abilities）
 *
 * 返回每个 pool_item 附带：
 *   - task_title, task_weight, task_progress (ability_task 原始字段)
 *   - ability_name (所属能力名)
 *   - ability_id
 */
router.get('/', async (req, res, next) => {
  try {
    const { week_year, week_number } = currentWeek();
    const rows = await query(
      `SELECT
         p.id,
         p.ability_task_id,
         p.week_year,
         p.week_number,
         p.priority,
         p.status,
         p.rolled_from_id,
         p.created_at,
         t.title AS task_title,
         t.weight AS task_weight,
         t.progress AS task_progress,
         a.id AS ability_id,
         a.name AS ability_name,
         a.current_level AS ability_level
       FROM weekly_pool_items p
       JOIN ability_tasks t ON t.id = p.ability_task_id
       JOIN abilities a ON a.id = t.ability_id
       WHERE p.user_id = :userId
         AND p.week_year = :weekYear
         AND p.week_number = :weekNumber
       ORDER BY p.priority DESC, p.created_at ASC`,
      { userId: req.user.userId, weekYear: week_year, weekNumber: week_number }
    );
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

/**
 * GET /api/weekly-pool/available-tasks
 * 获取可以加入周池的能力任务（仅叶子节点，不在本周池内 + progress < 1）
 * 返回按 ability_name 分组的数据
 */
router.get('/available-tasks', async (req, res, next) => {
  try {
    const { week_year, week_number } = currentWeek();
    const rows = await query(
      `SELECT
         t.id,
         t.title,
         t.weight,
         a.id AS ability_id,
         a.name AS ability_name
       FROM ability_tasks t
       JOIN abilities a ON a.id = t.ability_id AND a.user_id = :userId
       WHERE t.progress < 1
         AND t.id NOT IN (
           SELECT parent_id FROM ability_tasks WHERE parent_id IS NOT NULL
         )
         AND t.id NOT IN (
           SELECT ability_task_id FROM weekly_pool_items
           WHERE user_id = :userId2
             AND week_year = :weekYear
             AND week_number = :weekNumber
         )
       ORDER BY a.name, t.title`,
      { userId: req.user.userId, userId2: req.user.userId, weekYear: week_year, weekNumber: week_number }
    );
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

/**
 * POST /api/weekly-pool/add — 将单个 ability_task 加入周池
 * Body: { ability_task_id, priority? }
 */
router.post('/add', async (req, res, next) => {
  try {
    const { ability_task_id, priority } = req.body;
    if (!ability_task_id) {
      return res.status(400).json({ code: 400, message: 'ability_task_id 不能为空' });
    }
    const { week_year, week_number } = currentWeek();

    // 校验任务归属：该 ability_task 必须属于当前用户
    const ownerCheck = await query(
      `SELECT t.id FROM ability_tasks t
       JOIN abilities a ON a.id = t.ability_id AND a.user_id = :userId
       WHERE t.id = :taskId`,
      { userId: req.user.userId, taskId: ability_task_id }
    );
    if (ownerCheck.length === 0) {
      return res.status(404).json({ code: 404, message: '任务不存在或无权操作' });
    }

    // 校验是否已在池中
    const exists = await query(
      `SELECT id FROM weekly_pool_items
       WHERE user_id = :userId AND ability_task_id = :taskId AND week_year = :wy AND week_number = :wn`,
      { userId: req.user.userId, taskId: ability_task_id, wy: week_year, wn: week_number }
    );
    if (exists.length > 0) {
      return res.status(409).json({ code: 409, message: '该任务已在周池中' });
    }

    const result = await query(
      `INSERT INTO weekly_pool_items (user_id, ability_task_id, week_year, week_number, priority)
       VALUES (:userId, :taskId, :wy, :wn, :priority)`,
      { userId: req.user.userId, taskId: ability_task_id, wy: week_year, wn: week_number, priority: priority ?? 0 }
    );

    // 更新任务进度标记进行中（非0即可表示已进入周池）
    // 仅当 progress 为 0 时才设置为微小值（进入池中 = 开始做）
    const cur = await query('SELECT progress FROM ability_tasks WHERE id = :id', { id: ability_task_id });
    if (cur.length > 0 && Number(cur[0].progress) === 0) {
      await query('UPDATE ability_tasks SET progress = 0.0001 WHERE id = :id', { id: ability_task_id });
    }

    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

/**
 * POST /api/weekly-pool/batch-add — 批量添加任务到周池
 * Body: { ability_task_ids: number[], priority?: number }
 */
router.post('/batch-add', async (req, res, next) => {
  try {
    const { ability_task_ids, priority } = req.body;
    if (!ability_task_ids || !Array.isArray(ability_task_ids) || ability_task_ids.length === 0) {
      return res.status(400).json({ code: 400, message: '任务 ID 列表不能为空' });
    }
    const { week_year, week_number } = currentWeek();
    let addedCount = 0;

    for (const taskId of ability_task_ids) {
      // 校验归属
      const ownerCheck = await query(
        `SELECT t.id FROM ability_tasks t
         JOIN abilities a ON a.id = t.ability_id AND a.user_id = :userId
         WHERE t.id = :taskId`,
        { userId: req.user.userId, taskId }
      );
      if (ownerCheck.length === 0) continue;

      // 校验是否已在池中
      const exists = await query(
        `SELECT id FROM weekly_pool_items
         WHERE user_id = :userId AND ability_task_id = :taskId AND week_year = :wy AND week_number = :wn`,
        { userId: req.user.userId, taskId, wy: week_year, wn: week_number }
      );
      if (exists.length > 0) continue;

      await query(
        `INSERT INTO weekly_pool_items (user_id, ability_task_id, week_year, week_number, priority)
         VALUES (:userId, :taskId, :wy, :wn, :priority)`,
        { userId: req.user.userId, taskId, wy: week_year, wn: week_number, priority: priority ?? 0 }
      );
      const cur = await query('SELECT progress FROM ability_tasks WHERE id = :id', { id: taskId });
      if (cur.length > 0 && Number(cur[0].progress) === 0) {
        await query('UPDATE ability_tasks SET progress = 0.0001 WHERE id = :id', { id: taskId });
      }
      addedCount++;
    }

    res.json({ code: 0, data: { addedCount } });
  } catch (err) { next(err); }
});

/**
 * PUT /api/weekly-pool/:id/priority — 更新优先级
 * Body: { priority }
 */
router.put('/:id/priority', async (req, res, next) => {
  try {
    const { priority } = req.body;
    const affected = await query(
      `UPDATE weekly_pool_items SET priority = :priority
       WHERE id = :id AND user_id = :userId`,
      { id: req.params.id, userId: req.user.userId, priority: priority ?? 0 }
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '池内任务不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

/**
 * PUT /api/weekly-pool/:id/status — 更新状态
 * Body: { status: 'open' | 'moved_today' | 'done' | 'rolled' }
 */
router.put('/:id/status', async (req, res, next) => {
  try {
    const { status } = req.body;
    const valid = ['open', 'moved_today', 'done', 'rolled'];
    if (!valid.includes(status)) {
      return res.status(400).json({ code: 400, message: `状态值必须为: ${valid.join(', ')}` });
    }
    const affected = await query(
      `UPDATE weekly_pool_items SET status = :status
       WHERE id = :id AND user_id = :userId`,
      { id: req.params.id, userId: req.user.userId, status }
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '池内任务不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

/**
 * POST /api/weekly-pool/:id/move-to-today — 移入今日待办
 * Body: { priority? }
 */
router.post('/:id/move-to-today', async (req, res, next) => {
  try {
    // 查找 pool item 并校验归属
    const items = await query(
      `SELECT p.id, p.ability_task_id, t.title, p.priority
       FROM weekly_pool_items p
       JOIN ability_tasks t ON t.id = p.ability_task_id
       WHERE p.id = :id AND p.user_id = :userId`,
      { id: req.params.id, userId: req.user.userId }
    );
    if (items.length === 0) {
      return res.status(404).json({ code: 404, message: '池内任务不存在' });
    }
    const item = items[0];
    const today = new Date().toISOString().slice(0, 10);

    // 插入 today_todos
    const result = await query(
      `INSERT INTO today_todos (user_id, source, weekly_pool_item_id, title, priority, todo_date, status)
       VALUES (:userId, 'weekly_pool', :poolItemId, :title, :priority, :todoDate, 0)`,
      {
        userId: req.user.userId,
        poolItemId: item.id,
        title: item.title,
        priority: req.body.priority ?? item.priority,
        todoDate: today,
      }
    );

    // 更新 pool item 状态
    await query(
      `UPDATE weekly_pool_items SET status = 'moved_today' WHERE id = :id`,
      { id: item.id }
    );

    res.json({ code: 0, data: { todoId: result.insertId } });
  } catch (err) { next(err); }
});

/**
 * DELETE /api/weekly-pool/:id — 从周池移除（软删：实质是从池中删除）
 * 不会删除 ability_task 本身
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const affected = await query(
      'DELETE FROM weekly_pool_items WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '池内任务不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

/**
 * POST /api/weekly-pool/roll — 滚入下一周（本周未完成的自动滚入）
 * 返回 roll 操作详情
 */
router.post('/roll', async (req, res, next) => {
  try {
    const { week_year, week_number } = currentWeek();
    // 计算下周
    const nextWeekDate = new Date();
    nextWeekDate.setDate(nextWeekDate.getDate() + 7);
    const nextWeek = getIsoWeek(nextWeekDate);

    // 查找本周所有未完成的 pool item
    const unDone = await query(
      `SELECT id, ability_task_id, priority
       FROM weekly_pool_items
       WHERE user_id = :userId
         AND week_year = :wy
         AND week_number = :wn
         AND status IN ('open', 'moved_today')`,
      { userId: req.user.userId, wy: week_year, wn: week_number }
    );

    let rolledCount = 0;
    for (const item of unDone) {
      // 检查下周是否已存在同个任务
      const exists = await query(
        `SELECT id FROM weekly_pool_items
         WHERE user_id = :userId AND ability_task_id = :taskId AND week_year = :wy AND week_number = :wn`,
        { userId: req.user.userId, taskId: item.ability_task_id, wy: nextWeek.week_year, wn: nextWeek.week_number }
      );
      if (exists.length > 0) continue;

      await query(
        `INSERT INTO weekly_pool_items (user_id, ability_task_id, week_year, week_number, priority, status, rolled_from_id)
         VALUES (:userId, :taskId, :wy, :wn, :priority, 'open', :fromId)`,
        {
          userId: req.user.userId,
          taskId: item.ability_task_id,
          wy: nextWeek.week_year,
          wn: nextWeek.week_number,
          priority: item.priority,
          fromId: item.id,
        }
      );

      // 标记原 item 为 rolled
      await query(
        `UPDATE weekly_pool_items SET status = 'rolled' WHERE id = :id`,
        { id: item.id }
      );

      rolledCount++;
    }

    res.json({ code: 0, data: { rolledCount, nextWeek } });
  } catch (err) { next(err); }
});

// ─── 周任务池（能力任务进池，带频率） ──────────────────

// GET /api/weekly-pool/my-tasks — 获取池中任务列表
router.get('/my-tasks', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT wpt.id, wpt.ability_task_id, wpt.title AS temp_title, t.title, wpt.frequency, wpt.frequency_config, wpt.time_len, wpt.assign_date, wpt.priority, t.progress
       FROM weekly_pool_tasks wpt
       LEFT JOIN ability_tasks t ON wpt.ability_task_id = t.id
       WHERE wpt.user_id = :userId
       ORDER BY wpt.priority DESC, wpt.created_at`,
      { userId: req.user.userId }
    );
    // 整理返回
    const data = rows.map(r => ({
      id: r.id,
      ability_task_id: r.ability_task_id,
      title: r.ability_task_id ? r.title : r.temp_title,
      frequency: r.frequency,
      frequency_config: r.frequency_config,
      time_len: r.time_len,
      assign_date: r.assign_date,
      priority: r.priority,
      progress: r.progress,
    }));
    res.json({ code: 0, data });
  } catch (err) { next(err); }
});

// POST /api/weekly-pool/my-tasks — 添加任务到池
router.post('/my-tasks', async (req, res, next) => {
  try {
    const { ability_task_id, title, frequency, frequency_config, time_len } = req.body;
    if (!ability_task_id && !title) {
      return res.status(400).json({ code: 400, message: 'ability_task_id 或 title 必填' });
    }
    await query(
      `INSERT INTO weekly_pool_tasks (user_id, ability_task_id, title, frequency, frequency_config, time_len, priority)
       VALUES (:userId, :taskId, :title, :freq, :freqConfig, :timeLen, :priority)`,
      {
        userId: req.user.userId,
        taskId: ability_task_id || null,
        title: (title || '').trim(),
        freq: frequency || null,
        freqConfig: frequency_config != null ? JSON.stringify(frequency_config) : null,
        timeLen: time_len != null ? Math.min(Math.max(parseInt(time_len, 10) || 0, 0), 100) : null,
        priority: 1,
      }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// PUT /api/weekly-pool/my-tasks — 批量更新任务（无 id 则新建）
router.put('/my-tasks', async (req, res, next) => {
  const user_id = req.user.userId;
  try {
    const { tasks } = req.body;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).json({ code: 400, message: 'tasks 必须是数组且不能为空' });
    }

    const updates = [];
    const inserts = [];
    const originalAssignDateMap = new Map()
    const changedAssignDateTasks = [];

    for (const task of tasks) {
      const { id, ...fields } = task;
      // 无 id -> 走新建
      if (!id) {
        const insertFields = {
          user_id: req.user.userId,
          ability_task_id: fields.ability_task_id || null,
          title: (fields.title || '').trim(),
          frequency: fields.frequency || null,
          frequency_config: fields.frequency_config != null ? JSON.stringify(fields.frequency_config) : null,
          time_len: fields.time_len != null ? Math.min(Math.max(parseInt(fields.time_len, 10) || 0, 0), 100) : null,
          priority: fields.priority != null ? fields.priority : 1,
          assign_date: fields.assign_date || null,
        };
        inserts.push(insertFields);
        if(fields.assign_date){
          changedAssignDateTasks.push(task)
        }
        continue;
      }else{
        updates.push(task)
        if(task.assign_date){
          originalAssignDateMap.set(task.id, task.assign_date)
        }
      }
    }

    const connection = await getConnection();
    try {
      await connection.beginTransaction();

       // 检测 assign_date 发生变更的任务
      for (const task of updates) {
        const id = task.id;
        const originalDate = originalAssignDateMap.get(id);
        
        const [latestRows] = await connection.query(
          'SELECT assign_date FROM weekly_pool_tasks WHERE id = ?',
          [id]
        );
        if (latestRows && latestRows.length > 0) {
          const newDate = latestRows[0].assign_date;
          if (String(originalDate || '') !== String(newDate || '')) {
            changedAssignDateTasks.push(task);
          }
        }
      }
      // 根据 getWeeklyRecords 逻辑同步对应 records
      for (const task of changedAssignDateTasks) {
        await syncPoolTaskRecords(connection, task, user_id);
      }
      console.log('changedAssignDateTasks',JSON.stringify(changedAssignDateTasks))

      // 批量更新 — 只更新这 7 个字段
      for (const task of updates) {
        const { id, ...fields } = task;
        
        const sql = `UPDATE weekly_pool_tasks 
          SET ability_task_id = ?, title = ?, frequency = ?, 
              frequency_config = ?, time_len = ?, priority = ?, assign_date = ? 
          WHERE id = ?`;
          
        const params = [
          fields.ability_task_id || null,
          (fields.title || '').trim(),
          fields.frequency || null,
          fields.frequency_config != null ? JSON.stringify(fields.frequency_config) : null,
          fields.time_len != null ? Math.min(Math.max(parseInt(fields.time_len, 10) || 0, 0), 100) : null,
          fields.priority != null ? fields.priority : 1,
          fields.assign_date || null,
          id
        ];
        
        await connection.query(sql, params);
      }

      // 批量插入 — 固定 8 个字段
      if (inserts.length > 0) {
        const sql = `INSERT INTO weekly_pool_tasks 
          (user_id, ability_task_id, title, frequency, frequency_config, time_len, priority, assign_date) 
          VALUES ?`;
          
        const values = inserts.map(row => [
          req.user.userId,
          row.ability_task_id || null,
          (row.title || '').trim(),
          row.frequency || null,
          row.frequency_config != null ? JSON.stringify(row.frequency_config) : null,
          row.time_len != null ? Math.min(Math.max(parseInt(row.time_len, 10) || 0, 0), 100) : null,
          row.priority != null ? row.priority : 1,
          row.assign_date || null
        ]);
        
        await connection.query(sql, [values]);
      }

     

      await connection.commit();
      res.json({
        code: 0,
        message: `成功处理 ${updates.length} 条更新，${inserts.length} 条新建，同步 ${changedAssignDateTasks.length} 条任务记录`
      });
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
  } catch (err) { next(err); }
});

// PUT /api/weekly-pool/my-tasks/:id/priority — 更新优先级
router.put('/my-tasks/:id/priority', async (req, res, next) => {
  try {
    const { priority } = req.body;
    await query(
      'UPDATE weekly_pool_tasks SET priority = :priority WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId, priority: priority ?? 1 }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/weekly-pool/my-tasks/:id — 移除
router.delete('/my-tasks/:id', async (req, res, next) => {
  try {
    await query(
      'DELETE FROM weekly_pool_tasks WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// PUT /api/weekly-pool/my-tasks/:id/frequency — 切换频率
router.put('/my-tasks/:id/frequency', async (req, res, next) => {
  try {
    const { frequency, frequency_config } = req.body;
    if (!['daily', 'every_other', 'weekly'].includes(frequency)) {
      return res.status(400).json({ code: 400, message: '频率值无效' });
    }
    await query(
      'UPDATE weekly_pool_tasks SET frequency = :freq, frequency_config = :freqConfig WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId, freq: frequency, freqConfig: frequency_config != null ? JSON.stringify(frequency_config) : null }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// PUT /api/weekly-pool/my-tasks/:id/assign-date — 更新分配日期
router.put('/my-tasks/:id/assign-date', async (req, res, next) => {
  try {
    const { date } = req.body;
    await query(
      'UPDATE weekly_pool_tasks SET assign_date = :date WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId, date: date || new Date().toISOString().slice(0, 10) }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;