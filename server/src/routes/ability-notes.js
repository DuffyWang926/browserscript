import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// ─── 获取笔记列表 ──────────────────────────────────────────
// GET /api/ability-notes?ability_id=X
// GET /api/ability-notes?ability_task_id=X
// GET /api/ability-notes?date=YYYY-MM-DD（返回当天所有能力任务笔记）
router.get('/', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { ability_id, ability_task_id, date } = req.query;

    let sql = `
      SELECT n.id, n.ability_id, n.parent_id, n.ability_task_id, n.level, n.note, n.created_at, n.updated_at
      FROM ability_notes n
      WHERE n.user_id = :userId
    `;
    const params = { userId };

    if (ability_id) {
      sql += ' AND n.ability_id = :abilityId';
      params.abilityId = ability_id;
    }
    if (ability_task_id) {
      sql += ' AND n.ability_task_id = :abilityTaskId';
      params.abilityTaskId = ability_task_id;
    }
    if (date) {
      sql += ` AND n.ability_task_id IN (
        SELECT ability_task_id FROM daily_task_records
        WHERE user_id = :userId AND task_date = :taskDate AND task_type = 'ability'
      )`;
      params.taskDate = date;
    }

    sql += ' ORDER BY n.level, n.created_at DESC';

    const rows = await query(sql, params);
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// ─── 获取单条笔记 ──────────────────────────────────────────
// GET /api/ability-notes/:id
router.get('/:id', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT id, ability_id, parent_id, ability_task_id, level, note, created_at, updated_at
       FROM ability_notes
       WHERE id = :id AND user_id = :userId`,
      { id: req.params.id, userId: req.user.userId }
    );
    if (rows.length === 0) {
      return res.status(404).json({ code: 404, message: '笔记不存在或无权操作' });
    }
    res.json({ code: 0, data: rows[0] });
  } catch (err) { next(err); }
});

// ─── 创建笔记 ──────────────────────────────────────────────
// POST /api/ability-notes
// Body: { ability_task_id, ability_id?, parent_id?, level, note }
router.post('/', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { ability_task_id, ability_id, parent_id, level, note } = req.body;

    if (!ability_task_id) {
      return res.status(400).json({ code: 400, message: 'ability_task_id 必填' });
    }
    if (!note || !note.trim()) {
      return res.status(400).json({ code: 400, message: 'note 必填' });
    }
    if (note.length > 500) {
      return res.status(400).json({ code: 400, message: 'note 长度不能超过 500 字' });
    }

    // 校验能力任务归属
    const task = await query(
      'SELECT id, ability_id FROM ability_tasks WHERE id = :id AND user_id = :userId',
      { id: ability_task_id, userId }
    );
    if (task.length === 0) {
      return res.status(404).json({ code: 404, message: '能力任务不存在或无权操作' });
    }

    // 若未传 ability_id，自动从任务上取
    const finalAbilityId = ability_id || task[0].ability_id;

    // 若传了 ability_id，校验能力归属
    if (ability_id) {
      const ability = await query(
        'SELECT id FROM abilities WHERE id = :id AND user_id = :userId',
        { id: ability_id, userId }
      );
      if (ability.length === 0) {
        return res.status(404).json({ code: 404, message: '能力不存在或无权操作' });
      }
    }

    const result = await query(
      `INSERT INTO ability_notes (user_id, ability_id, parent_id, ability_task_id, level, note)
       VALUES (:userId, :abilityId, :parentId, :abilityTaskId, :level, :note)`,
      {
        userId,
        abilityId: finalAbilityId || null,
        parentId: parent_id || null,
        abilityTaskId: ability_task_id,
        level: level ?? 1,
        note: note.trim(),
      }
    );

    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// ─── 更新笔记 ──────────────────────────────────────────────
// PUT /api/ability-notes/:id
// Body: { ability_task_id?, ability_id?, parent_id?, level?, note? }
router.put('/:id', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;
    const { ability_task_id, ability_id, parent_id, level, note } = req.body;

    // 校验归属
    const existing = await query(
      'SELECT id FROM ability_notes WHERE id = :id AND user_id = :userId',
      { id, userId }
    );
    if (existing.length === 0) {
      return res.status(404).json({ code: 404, message: '笔记不存在或无权操作' });
    }

    if (note !== undefined) {
      if (!note.trim()) {
        return res.status(400).json({ code: 400, message: 'note 不能为空' });
      }
      if (note.length > 500) {
        return res.status(400).json({ code: 400, message: 'note 长度不能超过 500 字' });
      }
    }

    // 若修改 ability_task_id，校验新任务归属
    if (ability_task_id !== undefined) {
      const task = await query(
        'SELECT id, ability_id FROM ability_tasks WHERE id = :id AND user_id = :userId',
        { id: ability_task_id, userId }
      );
      if (task.length === 0) {
        return res.status(404).json({ code: 404, message: '能力任务不存在或无权操作' });
      }
    }

    // 若修改 ability_id，校验能力归属
    if (ability_id !== undefined) {
      const ability = await query(
        'SELECT id FROM abilities WHERE id = :id AND user_id = :userId',
        { id: ability_id, userId }
      );
      if (ability.length === 0) {
        return res.status(404).json({ code: 404, message: '能力不存在或无权操作' });
      }
    }

    const sets = [];
    const params = { id };
    if (ability_task_id !== undefined) { sets.push('ability_task_id = :abilityTaskId'); params.abilityTaskId = ability_task_id; }
    if (ability_id !== undefined) { sets.push('ability_id = :abilityId'); params.abilityId = ability_id || null; }
    if (parent_id !== undefined) { sets.push('parent_id = :parentId'); params.parentId = parent_id || null; }
    if (level !== undefined) { sets.push('level = :level'); params.level = level; }
    if (note !== undefined) { sets.push('note = :note'); params.note = note.trim(); }

    if (sets.length === 0) return res.json({ code: 0 });

    await query(`UPDATE ability_notes SET ${sets.join(', ')} WHERE id = :id`, params);
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 删除笔记 ──────────────────────────────────────────────
// DELETE /api/ability-notes/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const affected = await query(
      'DELETE FROM ability_notes WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '笔记不存在或无权操作' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;
