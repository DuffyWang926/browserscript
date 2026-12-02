import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// GET /api/schedules — 查询日程
// 支持以下参数（优先级按顺序）：
//   ?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD  范围查询
//   ?date=YYYY-MM-DD                             精确到日
//   ?month=YYYY-MM                               精确到月
//   ?year=YYYY                                   精确到年
router.get('/', async (req, res, next) => {
  try {
    const { date, year, month, start_date, end_date } = req.query;
    const userId = req.user.userId;
    let sql = 'SELECT id, schedule_date, task_name, created_at FROM schedules WHERE user_id = :userId';
    const params = { userId };

    if (start_date && end_date) {
      sql += ' AND schedule_date BETWEEN :startDate AND :endDate';
      params.startDate = start_date;
      params.endDate = end_date;
    } else if (date) {
      sql += ' AND schedule_date = :date';
      params.date = date;
    } else if (month) {
      sql += ' AND DATE_FORMAT(schedule_date, "%Y-%m") = :month';
      params.month = month;
    } else if (year) {
      sql += ' AND YEAR(schedule_date) = :year';
      params.year = parseInt(year, 10);
    }

    sql += ' ORDER BY schedule_date ASC, created_at ASC';
    const rows = await query(sql, params);
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// POST /api/schedules — 新建日程
router.post('/', async (req, res, next) => {
  try {
    const { schedule_date, task_name } = req.body;
    if (!schedule_date || !task_name || !task_name.trim()) {
      return res.status(400).json({ code: 400, message: '日期和任务名称不能为空' });
    }
    const result = await query(
      'INSERT INTO schedules (user_id, schedule_date, task_name) VALUES (:userId, :scheduleDate, :taskName)',
      { userId: req.user.userId, scheduleDate: schedule_date, taskName: task_name.trim() }
    );
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// PUT /api/schedules/:id — 更新日程
router.put('/:id', async (req, res, next) => {
  try {
    const { schedule_date, task_name } = req.body;
    const sets = [];
    const params = { id: req.params.id, userId: req.user.userId };
    if (schedule_date !== undefined) { sets.push('schedule_date = :scheduleDate'); params.scheduleDate = schedule_date; }
    if (task_name !== undefined) { sets.push('task_name = :taskName'); params.taskName = task_name.trim(); }
    if (sets.length === 0) return res.json({ code: 0 });
    await query(
      `UPDATE schedules SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`,
      params
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/schedules/:id — 删除日程
router.delete('/:id', async (req, res, next) => {
  try {
    await query(
      'DELETE FROM schedules WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;
