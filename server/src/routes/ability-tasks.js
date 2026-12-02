import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// ─── 工具函数：递归计算父节点进度 ─────────────────────────

/**
 * 从指定节点向上递归更新所有父节点的 progress
 * 父节点 progress = Σ(子节点 progress × 子节点权重) / Σ(子节点权重)
 * 权重为 NULL 的子节点均分
 */
async function recalcAncestors(taskId) {
  // 最多向上递归 10 层防止死循环
  for (let i = 0; i < 10; i++) {
    // 查父节点
    const parents = await query(
      'SELECT parent_id FROM ability_tasks WHERE id = :id AND parent_id IS NOT NULL',
      { id: taskId }
    );
    if (parents.length === 0) break;

    const parentId = parents[0].parent_id;

    // 查所有同层子节点
    const children = await query(
      'SELECT id, weight, progress FROM ability_tasks WHERE parent_id = :parentId ORDER BY sort_order',
      { parentId }
    );

    if (children.length === 0) {
      taskId = parentId;
      continue;
    }

    // 计算权重：NULL 的自动均分
    const nullWeightCount = children.filter(c => c.weight === null).length;
    const totalWeight = children.reduce((sum, c) => {
      return sum + (c.weight !== null ? Number(c.weight) : 0);
    }, 0);
    // 如果所有权重都是 NULL，均分
    const autoWeight = nullWeightCount > 0
      ? (1 - totalWeight) / nullWeightCount
      : 0;

    const parentProgress = children.reduce((sum, c) => {
      const w = c.weight !== null ? Number(c.weight) : autoWeight;
      return sum + Number(c.progress) * w;
    }, 0);

    // 更新父节点
    await query(
      'UPDATE ability_tasks SET progress = :progress WHERE id = :id',
      { progress: Math.min(parentProgress, 1), id: parentId }
    );

    taskId = parentId;
  }
}

// 任务进度更新后，同步到绑定的能力
async function syncAbilityProgressFromTask(taskId, userId) {
  await query(
    `UPDATE abilities a
     JOIN ability_tasks t ON a.task_id = t.id
     SET a.progress = t.progress
     WHERE t.id = :taskId AND t.user_id = :userId`,
    { taskId, userId }
  );
}

// ─── 获取任务树 ──────────────────────────────────────────

// GET /api/ability-tasks?ability_id=X — 获取某能力的任务树（扁平列表 + 前端自行构建）
// GET /api/ability-tasks?ability_id=X&task_type=year&date=2026-01-01 — 按类型+日期过滤
router.get('/', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { ability_id, task_type, date } = req.query;

    // 查出所有任务，构建一棵树
    let sql = `
      SELECT id, ability_id, parent_id, title, task_type, task_date,
             weight, progress, sort_order, frequency, frequency_day, created_at, updated_at
      FROM ability_tasks
      WHERE user_id = :userId
    `;
    const params = { userId };

    if (ability_id) {
      sql += ' AND ability_id = :abilityId';
      params.abilityId = ability_id;
    }
    if (task_type) {
      sql += ' AND task_type = :taskType';
      params.taskType = task_type;
    }
    if (date) {
      if (task_type === 'year') {
        sql += ' AND YEAR(task_date) = :yearVal';
        params.yearVal = parseInt(date.slice(0, 4), 10);
      } else if (task_type === 'month') {
        sql += ' AND YEAR(task_date) = :yearVal2 AND MONTH(task_date) = :monthVal';
        params.yearVal2 = parseInt(date.slice(0, 4), 10);
        params.monthVal = parseInt(date.slice(5, 7), 10);
      } else {
        sql += ' AND task_date = :dateVal';
        params.dateVal = date;
      }
    }

    sql += ' ORDER BY sort_order, created_at';

    let rows = await query(sql, params);

    // 确保根节点存在
    const root = await ensureRoot(userId);
    if (rows.length === 0 || !rows.find(r => r.id === root.id && r.parent_id === null)) {
      // 根节点不在 rows 里（比如 page有其他筛选条件时的场景），手动加入
      if (!rows.find(r => r.id === root.id)) {
        rows.unshift(root);
      }
    }

    // 构建一棵树
    const tree = buildTree(rows);

    res.json({ code: 0, data: { tree } });
  } catch (err) { next(err); }
});

// ─── 创建任务 ──────────────────────────────────────────

// POST /api/ability-tasks
// Body: { ability_id, parent_id?, title, task_type, task_date, weight?, sort_order? }
router.post('/', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { ability_id, parent_id, title, task_type, task_date, weight, sort_order } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ code: 400, message: 'title 必填' });
    }

    if (ability_id) {
      // 校验能力归属
      const ability = await query(
        'SELECT id FROM abilities WHERE id = :id AND user_id = :userId',
        { id: ability_id, userId }
      );
      if (ability.length === 0) {
        return res.status(404).json({ code: 404, message: '能力不存在或无权操作' });
      }
    }

    // 如果指定了 parent_id，校验父任务归属
    if (parent_id) {
      const parent = await query(
        'SELECT id FROM ability_tasks WHERE id = :id AND user_id = :userId',
        { id: parent_id, userId }
      );
      if (parent.length === 0) {
        return res.status(404).json({ code: 404, message: '父任务不存在或无权操作' });
      }
    }

    // 自动计算 sort_order
    let nextOrder = sort_order;
    if (nextOrder === undefined || nextOrder === null) {
      const maxOrder = await query(
        'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM ability_tasks WHERE parent_id <=> :parentId',
        { parentId: parent_id ?? null }
      );
      nextOrder = maxOrder[0].next;
    }

    const result = await query(
      `INSERT INTO ability_tasks (user_id, ability_id, parent_id, title, task_type, task_date, weight, sort_order)
       VALUES (:userId, :abilityId, :parentId, :title, :taskType, :taskDate, :weight, :sortOrder)`,
      {
        userId,
        abilityId: ability_id ?? null,
        parentId: parent_id || null,
        title: title.trim(),
        taskType: task_type || 'day',
        taskDate: task_date || new Date().toISOString().slice(0, 10),
        weight: weight ?? null,
        sortOrder: nextOrder,
      }
    );

    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// ─── 批量保存任务树（TreeComponent 编辑保存） ───────────

// PUT /api/ability-tasks/tree
// 必须在 /:id 之前，否则 tree 会被当成 :id
// Body: { tree: { id, name, children } }
router.put('/tree', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { tree } = req.body;
    if (!tree) {
      return res.json({ code: 0 });
    }

    // 收集所有现有任务 ID（用于后续清理）
    const existing = await query(
      'SELECT id FROM ability_tasks WHERE user_id = :userId',
      { userId }
    );
    const existingIds = new Set(existing.map(r => r.id));
    const keptIds = new Set();

    // 先保存根节点本身
    const root = await ensureRoot(userId);
    const rootTitle = (tree.name || '').replace(/[🎯📋📅📆🗓💪]/g, '').trim() || '能力任务';
    if (root.title !== rootTitle) {
      await query('UPDATE ability_tasks SET title = :title WHERE id = :id', { title: rootTitle, id: root.id });
    }
    keptIds.add(root.id);

    // 递归保存子节点（parent = root.id）
    if (tree.children && tree.children.length > 0) {
      let sortIndex = 0;
      for (const child of tree.children) {
        sortIndex++;
        const savedId = await saveNode(child, root.id, userId, keptIds, sortIndex);
        if (!savedId) {
          console.error('[ability-tasks/tree] saveNode returned null for child:', child.name);
        }
      }
    }

    // 删除不在 keptIds 中的任务
    for (const id of existingIds) {
      if (!keptIds.has(id)) {
        await query(
          'DELETE FROM ability_tasks WHERE id = :id AND user_id = :userId',
          { id, userId }
        );
      }
    }

    // 同步所有有 ability_id 的任务进度到对应的能力
    const boundTasks = await query(
      'SELECT id FROM ability_tasks WHERE user_id = :userId AND ability_id IS NOT NULL',
      { userId }
    );
    for (const t of boundTasks) {
      await syncAbilityProgressFromTask(t.id, userId);
    }

    res.json({ code: 0 });
  } catch (err) {
    console.error('[ability-tasks/tree]', err);
    next(err);
  }
});

// ─── 更新任务 ──────────────────────────────────────────

// PUT /api/ability-tasks/:id
// Body 中的字段可选：title, task_type, task_date, weight, sort_order
// 更新叶子节点的 progress 请用 PUT /:id/progress
router.put('/:id', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;
    const { title, task_type, task_date, weight, sort_order, ability_id, last_date } = req.body;

    // 校验归属
    const task = await query(
      'SELECT id, parent_id FROM ability_tasks WHERE id = :id AND user_id = :userId',
      { id, userId }
    );
    if (task.length === 0) {
      return res.status(404).json({ code: 404, message: '任务不存在或无权操作' });
    }

    const sets = [];
    const params = { id };
    if (title !== undefined) { sets.push('title = :title'); params.title = title.trim(); }
    if (task_type !== undefined) { sets.push('task_type = :taskType'); params.taskType = task_type; }
    if (task_date !== undefined) { sets.push('task_date = :taskDate'); params.taskDate = task_date; }
    if (weight !== undefined) { sets.push('weight = :weight'); params.weight = weight; }
    if (sort_order !== undefined) { sets.push('sort_order = :sortOrder'); params.sortOrder = sort_order; }
    if (ability_id !== undefined) { sets.push('ability_id = :abilityId'); params.abilityId = ability_id || null; }
    if (last_date !== undefined) { sets.push('last_date = :last_date'); params.last_date = last_date || null; }

    if (sets.length === 0) return res.json({ code: 0 });

    await query(`UPDATE ability_tasks SET ${sets.join(', ')} WHERE id = :id`, params);

    // 如果改了 weight，需要重算父节点进度
    if (weight !== undefined && task[0].parent_id) {
      await recalcAncestors(task[0].parent_id);
    }

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 更新叶子节点进度 ──────────────────────────────────

// PUT /api/ability-tasks/:id/progress
// Body: { progress: 0~1 }
router.put('/:id/progress', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;
    const { progress } = req.body;

    if (progress === undefined || progress < 0 || progress > 1) {
      return res.status(400).json({ code: 400, message: 'progress 必须在 0~1 之间' });
    }

    // 校验归属
    const task = await query(
      'SELECT id, parent_id FROM ability_tasks WHERE id = :id AND user_id = :userId',
      { id, userId }
    );
    if (task.length === 0) {
      return res.status(404).json({ code: 404, message: '任务不存在或无权操作' });
    }

    // 更新自身进度
    await query('UPDATE ability_tasks SET progress = :progress WHERE id = :id', {
      progress: Math.round(progress * 10000) / 10000,
      id,
    });

    // 递归更新所有祖先的进度
    if (task[0].parent_id) {
      await recalcAncestors(task[0].parent_id);
    }

    // 同步到绑定的能力
    await syncAbilityProgressFromTask(id, userId);

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 删除任务（级联删除子任务） ──────────────────────────

// DELETE /api/ability-tasks/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const affected = await query(
      'DELETE FROM ability_tasks WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '任务不存在或无权操作' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 工具函数 ──────────────────────────────────────────

function buildTree(rows) {
  const map = {};
  const roots = [];

  // 先排序以确保 stable 顺序
  const sorted = [...rows].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

  sorted.forEach(r => {
    map[r.id] = {
      id: r.id,
      ability_id: r.ability_id,
      parent_id: r.parent_id,
      title: r.title,
      task_type: r.task_type,
      task_date: r.task_date,
      weight: r.weight,
      progress: Number(r.progress),
      sort_order: r.sort_order,
      frequency: r.frequency,
      frequency_day: r.frequency_day,
      children: [],
    };
  });

  sorted.forEach(r => {
    const node = map[r.id];
    if (r.parent_id && map[r.parent_id]) {
      map[r.parent_id].children.push(node);
    } else {
      roots.push(node);
    }
  });

  return roots;
}

// 确保用户有根节点，不存在则自动创建（同时迁移孤立任务到根下）
async function ensureRoot(userId) {
  // 查找或创建根节点
  let roots = await query(
    "SELECT id, title FROM ability_tasks WHERE user_id = :userId AND parent_id IS NULL AND title LIKE '%能力任务%'",
    { userId }
  );

  let root;
  if (roots.length > 0) {
    root = roots[0];
  } else {
    // 看是否有孤立任务，把第一个升级为根
    const orphans = await query(
      'SELECT id, title FROM ability_tasks WHERE user_id = :userId AND parent_id IS NULL ORDER BY id LIMIT 1',
      { userId }
    );
    if (orphans.length > 0) {
      // 把第一个孤立任务改名为根
      await query(
        "UPDATE ability_tasks SET title = '能力任务', task_type = 'year' WHERE id = :id",
        { id: orphans[0].id }
      );
      root = await query('SELECT id, title FROM ability_tasks WHERE id = :id', { id: orphans[0].id }).then(r => r[0]);
    } else {
      // 完全新建
      const result = await query(
        "INSERT INTO ability_tasks (user_id, title, task_type, task_date) VALUES (:userId, '能力任务', 'year', :taskDate)",
        { userId, taskDate: new Date().toISOString().slice(0, 10) }
      );
      root = await query('SELECT id, title FROM ability_tasks WHERE id = :id', { id: result.insertId }).then(r => r[0]);
    }
  }

  // 将所有其他无父节点任务设为根的子节点
  const otherOrphans = await query(
    'SELECT id FROM ability_tasks WHERE user_id = :userId AND parent_id IS NULL AND id != :rootId ORDER BY id',
    { userId, rootId: root.id }
  );
  let sort = 1;
  for (const o of otherOrphans) {
    await query(
      'UPDATE ability_tasks SET parent_id = :parentId, sort_order = :sortOrder WHERE id = :id',
      { parentId: root.id, sortOrder: sort++, id: o.id }
    );
  }

  return await query(
    'SELECT id, ability_id, parent_id, title, task_type, task_date, weight, progress, sort_order FROM ability_tasks WHERE id = :id',
    { id: root.id }
  ).then(r => r[0]);
}

// 递归保存树的节点
async function saveNode(node, parentId, userId, keptIds, sortOrder) {
  const title = (node.name || '').trim();
  if (!title) return null;

  let nodeId;
  if (typeof node.id === 'number' && node.id > 0) {
    // 已有节点 — 更新
    nodeId = node.id;
    keptIds.add(nodeId);
    await query(
      `UPDATE ability_tasks SET title = :title, weight = :weight, sort_order = :sortOrder,
       frequency = :frequency, frequency_day = :frequencyDay
       WHERE id = :id AND user_id = :userId`,
      {
        title,
        weight: node.weight != null ? node.weight / 100 : null,
        sortOrder,
        frequency: node.frequency || null,
        frequencyDay: node.frequency_day != null ? node.frequency_day : null,
        id: nodeId,
        userId,
      }
    );
  } else {
    // 新节点 — 插入
    const result = await query(
      `INSERT INTO ability_tasks (user_id, ability_id, parent_id, title, task_type, task_date, weight, progress, sort_order, frequency, frequency_day)
       VALUES (:userId, :abilityId, :parentId, :title, :taskType, :taskDate, :weight, :progress, :sortOrder, :frequency, :frequencyDay)`,
      {
        userId,
        abilityId: node.ability_id || null,
        parentId: parentId || null,
        title,
        taskType: 'day',
        taskDate: new Date().toISOString().slice(0, 10),
        weight: node.weight != null ? node.weight / 100 : null,
        progress: node.progress || 0,
        sortOrder,
        frequency: node.frequency || null,
        frequencyDay: node.frequency_day != null ? node.frequency_day : null,
      }
    );
    nodeId = result.insertId;
    keptIds.add(nodeId);
  }

  // 递归子节点
  if (node.children && node.children.length > 0) {
    let childSort = 0;
    for (const child of node.children) {
      childSort++;
      await saveNode(child, nodeId, userId, keptIds, childSort);
    }
  }

  return nodeId;
}

export default router;
