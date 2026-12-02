import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();

// 所有接口需要登录
router.use(authRequired);

// ---- 静态路径优先定义（避免被 /:id 捕获） ----

// PUT /api/goals/tree — 批量保存整棵树
router.put('/tree', async (req, res, next) => {
  try {
    const { tree } = req.body;
    await saveTree(req.user.userId, null, tree);
    res.json({ code: 0 });
  } catch (err) {
    console.error('saveTree error:', err);
    next(err);
  }
});

// POST /api/goals/save-abilities — 保存目标-能力绑定
router.post('/save-abilities', async (req, res, next) => {
  try {
    const { goalId, abilities } = req.body;
    await query('DELETE FROM goal_abilities WHERE goal_id = :goalId', { goalId });
    for (const ab of abilities) {
      await query(
        'INSERT INTO goal_abilities (goal_id, ability_id, weight) VALUES (:goalId, :abilityId, :weight)',
        { goalId, abilityId: ab.id, weight: ab.weight ?? null }
      );
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ---- 动态参数路径 ----

// GET /api/goals — 获取用户完整目标树
router.get('/', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, parent_id, title, weight, is_leaf, is_expanded, collapsed_id, sort_order FROM goals WHERE user_id = :userId ORDER BY sort_order, id',
      { userId: req.user.userId }
    );
    const tree = buildTree(rows);
    res.json({ code: 0, data: tree });
  } catch (err) { next(err); }
});

// GET /api/goals/:goalId/abilities — 获取目标的已绑定能力
router.get('/:goalId/abilities', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT a.id, a.name, a.current_level, ga.weight
       FROM goal_abilities ga
       JOIN abilities a ON ga.ability_id = a.id
       WHERE ga.goal_id = :goalId`,
      { goalId: req.params.goalId }
    );
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// POST /api/goals — 创建新目标
router.post('/', async (req, res, next) => {
  try {
    const { parent_id, title, weight } = req.body;
    const result = await query(
      'INSERT INTO goals (user_id, parent_id, title, weight, is_leaf) VALUES (:userId, :parentId, :title, :weight, 1)',
      { userId: req.user.userId, parentId: parent_id || null, title, weight: weight ?? null }
    );
    if (parent_id) {
      await query('UPDATE goals SET is_leaf = 0 WHERE id = :id', { id: parent_id });
    }
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// PUT /api/goals/:id — 更新目标
router.put('/:id', async (req, res, next) => {
  try {
    const { title, weight, parent_id, sort_order, is_leaf } = req.body;
    const sets = [];
    const params = { id: req.params.id, userId: req.user.userId };
    if (title !== undefined) { sets.push('title = :title'); params.title = title; }
    if (weight !== undefined) { sets.push('weight = :weight'); params.weight = weight; }
    if (parent_id !== undefined) { sets.push('parent_id = :parentId'); params.parentId = parent_id; }
    if (sort_order !== undefined) { sets.push('sort_order = :sortOrder'); params.sortOrder = sort_order; }
    if (is_leaf !== undefined) { sets.push('is_leaf = :isLeaf'); params.isLeaf = is_leaf; }
    if (sets.length === 0) {
      return res.json({ code: 0 });
    }
    await query(
      `UPDATE goals SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`,
      params
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/goals/:id — 删除目标及其子目标
router.delete('/:id', async (req, res, next) => {
  try {
    const allIds = await collectDescendantIds(req.params.id, req.user.userId);
    if (allIds.length === 0) {
      return res.status(404).json({ code: 404, message: '目标不存在' });
    }
    const placeholders = allIds.map(() => '?').join(',');
    await query(`DELETE FROM goals WHERE id IN (${placeholders}) AND user_id = ?`, [...allIds, req.user.userId]);
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ---- 工具函数 ----

function buildTree(rows) {
  const map = {};
  const roots = [];
  rows.forEach(r => { map[r.id] = { ...r, is_expanded: r.is_expanded === 1, collapsed_id: r.collapsed_id, children: [] }; });
  rows.forEach(r => {
    if (r.parent_id && map[r.parent_id]) {
      map[r.parent_id].children.push(map[r.id]);
    } else {
      roots.push(map[r.id]);
    }
  });
  return roots;
}

async function collectDescendantIds(id, userId) {
  const ids = [Number(id)];
  const children = await query('SELECT id FROM goals WHERE parent_id = :id AND user_id = :userId', { id, userId });
  for (const child of children) {
    const childIds = await collectDescendantIds(child.id, userId);
    ids.push(...childIds);
  }
  return ids;
}

async function saveTree(userId, parentId, node) {
  // 普通节点：数字 ID 为更新，字符串/空 ID 为插入
  if (typeof node.id === 'number' && node.id > 0) {
    const sets = ['title = :title'];
    const params = { id: node.id, userId, title: node.name || node.title };
    if (node.weight !== undefined) { sets.push('weight = :weight'); params.weight = node.weight; }
    if (node.isExpanded !== undefined) { sets.push('is_expanded = :isExpanded'); params.isExpanded = node.isExpanded ? 1 : 0; }
    if (node.collapsed_id !== undefined) { sets.push('collapsed_id = :collapsedId'); params.collapsedId = node.collapsed_id || null; }
    if (parentId !== undefined) { sets.push('parent_id = :parentId'); params.parentId = parentId; }
    const isLeaf = node.children && node.children.length > 0 ? 0 : 1;
    sets.push('is_leaf = :isLeaf');
    params.isLeaf = isLeaf;
    await query(
      `UPDATE goals SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`,
      params
    );
  } else {
    const title = node.name || node.title;
    const isLeaf = node.children && node.children.length > 0 ? 0 : 1;
    const result = await query(
      'INSERT INTO goals (user_id, parent_id, title, weight, is_expanded, is_leaf) VALUES (:userId, :parentId, :title, :weight, :isExpanded, :isLeaf)',
      { userId, parentId, title, weight: node.weight ?? null, isExpanded: node.isExpanded ? 1 : 0, isLeaf }
    );
    node.id = result.insertId;
  }
  if (node.children) {
    for (const child of node.children) {
      await saveTree(userId, node.id, child);
    }
  }
}

export default router;
