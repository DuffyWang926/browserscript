import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// GET /api/daily-routines — 获取用户所有日常任务
router.get('/', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, title, cycle_type, cycle_config, sort_order FROM daily_routines WHERE user_id = :userId ORDER BY sort_order, id',
      { userId: req.user.userId }
    );
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// POST /api/daily-routines — 新建日常任务
router.post('/', async (req, res, next) => {
  try {
    const { title, cycle_type, cycle_config } = req.body;
    const result = await query(
      'INSERT INTO daily_routines (user_id, title, cycle_type, cycle_config) VALUES (:userId, :title, :cycleType, :cycleConfig)',
      { userId: req.user.userId, title, cycleType: cycle_type || 'daily', cycleConfig: cycle_config ? JSON.stringify(cycle_config) : null }
    );
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// PUT /api/daily-routines/batch — 批量保存日常任务列表
router.put('/batch', async (req, res, next) => {
  try {
    const { routines } = req.body; // [{ id?, title, cycle_type, cycle_config }]
    if (!Array.isArray(routines)) {
      return res.status(400).json({ code: 400, message: 'routines 必须是数组' });
    }

    // 获取现有 ID
    const existing = await query('SELECT id FROM daily_routines WHERE user_id = :userId', { userId: req.user.userId });
    const existingIds = new Set(existing.map(r => r.id));
    const keptIds = new Set();

    for (const r of routines) {
      const config = r.cycle_config ? JSON.stringify(r.cycle_config) : null;
      if (r.id && existingIds.has(r.id)) {
        keptIds.add(r.id);
        await query(
          'UPDATE daily_routines SET title = :title, cycle_type = :cycleType, cycle_config = :cycleConfig WHERE id = :id AND user_id = :userId',
          { title: r.title, cycleType: r.cycle_type || 'daily', cycleConfig: config, id: r.id, userId: req.user.userId }
        );
      } else {
        const result = await query(
          'INSERT INTO daily_routines (user_id, title, cycle_type, cycle_config) VALUES (:userId, :title, :cycleType, :cycleConfig)',
          { userId: req.user.userId, title: r.title, cycleType: r.cycle_type || 'daily', cycleConfig: config }
        );
        keptIds.add(result.insertId);
      }
    }

    // 删除已不存在的
    for (const id of existingIds) {
      if (!keptIds.has(id)) {
        await query('DELETE FROM daily_routines WHERE id = :id AND user_id = :userId', { id, userId: req.user.userId });
      }
    }

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// PUT /api/daily-routines/:id — 更新单个
router.put('/:id', async (req, res, next) => {
  try {
    const { title, cycle_type, cycle_config } = req.body;
    const sets = [];
    const params = { id: req.params.id, userId: req.user.userId };
    if (title !== undefined) { sets.push('title = :title'); params.title = title; }
    if (cycle_type !== undefined) { sets.push('cycle_type = :cycleType'); params.cycleType = cycle_type; }
    if (cycle_config !== undefined) { sets.push('cycle_config = :cycleConfig'); params.cycleConfig = JSON.stringify(cycle_config); }
    if (sets.length === 0) return res.json({ code: 0 });
    await query(`UPDATE daily_routines SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`, params);
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/daily-routines/:id — 删除
router.delete('/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM daily_routines WHERE id = :id AND user_id = :userId', { id: req.params.id, userId: req.user.userId });
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;
