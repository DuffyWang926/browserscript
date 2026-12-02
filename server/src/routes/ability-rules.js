import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);
// GET /api/ability-rules/:ability_id/:ability_lv — 查询单条规则
router.get('/:ability_id/:ability_lv', async (req, res, next) => {
  try {
    const { ability_id, ability_lv } = req.params;
    const rows = await query(
      `SELECT r.id, r.ability_id, r.ability_lv, r.rule, r.validate,
              a.name as ability_name
       FROM abilities_rules r
       LEFT JOIN abilities a ON a.id = r.ability_id AND a.user_id = :userId
       WHERE r.ability_id = :abilityId AND r.ability_lv = :abilityLv`,
      { userId: req.user.userId, abilityId: ability_id, abilityLv: ability_lv }
    );
   
    res.json({ code: 0, data: rows[0] });
  } catch (err) { next(err); }
});

// ========== 创建 ==========

// POST /api/ability-rules — 创建规则
router.post('/', async (req, res, next) => {
  try {
    const { ability_id, ability_lv, rule, validate } = req.body;

    if (!ability_id || !rule || !validate) {
      return res.status(400).json({ code: 400, message: 'ability_id, rule, validate 不能为空' });
    }

    const lv = ability_lv ?? 1;

    let result = null

    // 检查是否已存在（唯一索引冲突）
    const existing = await query(
      'SELECT id FROM abilities_rules WHERE ability_id = :abilityId AND ability_lv = :abilityLv',
      { abilityId: ability_id, abilityLv: lv }
    );
    
    if (existing.length > 0) {
      const params = { abilityId: ability_id, abilityLv: ability_lv, rule, validate };
       
      result = await query(
        'UPDATE abilities_rules SET rule = :rule, validate = :validate WHERE ability_id = :abilityId AND ability_lv = :abilityLv',
        { abilityId: ability_id, abilityLv: lv, rule: rule.trim(), validate: validate.trim() }
      );


    }else{
      result = await query(
      'INSERT INTO abilities_rules (ability_id, ability_lv, rule, validate) VALUES (:abilityId, :abilityLv, :rule, :validate)',
      { abilityId: ability_id, abilityLv: lv, rule: rule.trim(), validate: validate.trim() }
    );

    }

    

    res.json({
      code: 0,
      data: {
        id: result.insertId,
        ability_id: Number(ability_id),
        ability_lv: lv,
        rule: rule.trim(),
        validate: validate.trim()
      }
    });
  } catch (err) { next(err); }
});

// ========== 更新 ==========

// PUT /api/ability-rules/:ability_id/:ability_lv — 更新规则
router.put('/:ability_id/:ability_lv', async (req, res, next) => {
  try {
    const { ability_id, ability_lv } = req.params;
    const { rule, validate } = req.body;

    const sets = [];
    const params = { abilityId: ability_id, abilityLv: ability_lv };

    if (rule !== undefined) {
      sets.push('rule = :rule');
      params.rule = rule.trim();
    }
    if (validate !== undefined) {
      sets.push('validate = :validate');
      params.validate = validate.trim();
    }

    if (sets.length === 0) {
      return res.status(400).json({ code: 400, message: '没有要更新的字段' });
    }

    const affected = await query(
      `UPDATE abilities_rules SET ${sets.join(', ')} WHERE ability_id = :abilityId AND ability_lv = :abilityLv`,
      params
    );

    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '规则不存在' });
    }

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ========== 删除 ==========

// DELETE /api/ability-rules/:ability_id/:ability_lv — 删除规则
router.delete('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    const affected = await query(
      'DELETE FROM abilities_rules WHERE id = :id',
      { id: id }
    );

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;