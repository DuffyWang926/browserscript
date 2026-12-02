import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// ─── 书 CRUD ───────────────────────────────────────────────

// GET /api/books/reading — 用户正在读的书（status=1）
// 必须在 /:id 之前，否则 reading 会被当成 :id
router.get('/reading', async (req, res, next) => {
  try {
    const userId = req.user.userId;

    const rows = await query(
      `SELECT b.id, b.title, b.level, b.follow_book_id,
              fb.title AS follow_book_title
       FROM user_book_status ubs
       JOIN books b ON ubs.book_id = b.id
       LEFT JOIN books fb ON b.follow_book_id = fb.id
       WHERE ubs.user_id = :userId AND ubs.status = 1
       ORDER BY ubs.updated_at DESC`,
      { userId }
    );

    // 附上每个书关联的能力列表
    if (rows.length > 0) {
      const bookIds = rows.map(r => r.id);
      const placeholders = bookIds.map(() => '?').join(',');
      const abilities = await query(
        `SELECT ab.book_id, a.id, a.name
         FROM ability_books ab
         JOIN abilities a ON ab.ability_id = a.id
         WHERE ab.book_id IN (${placeholders})
         ORDER BY a.name`,
        bookIds
      );
      const abilityMap = {};
      abilities.forEach(ab => {
        if (!abilityMap[ab.book_id]) abilityMap[ab.book_id] = [];
        abilityMap[ab.book_id].push({ id: ab.id, name: ab.name });
      });
      rows.forEach(r => {
        r.abilities = abilityMap[r.id] || [];
      });
    }

    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// GET /api/books/by-ability — 能力+书组合列表（能力分组，每组下挂书列表）
router.get('/by-ability', async (req, res, next) => {
  try {
    const userId = req.user.userId;

    // 查出当前用户的所有能力（树形平铺即可，用 abilities 表）
    const abilities = await query(
      'SELECT id, name, current_level FROM abilities WHERE user_id = :userId ORDER BY name',
      { userId }
    );

    if (abilities.length === 0) {
      return res.json({ code: 0, data: [] });
    }

    const abilityIds = abilities.map(a => a.id);
    const placeholders = abilityIds.map(() => '?').join(',');

    // 一次查出所有能力关联的书 + 用户阅读状态
    const bookRows = await query(
      `SELECT
         ab.ability_id,
         b.id, b.title, b.level, b.follow_book_id,
         fb.title AS follow_book_title,
         COALESCE(ubs.status, 0) AS read_status
       FROM ability_books ab
       JOIN books b ON ab.book_id = b.id
       LEFT JOIN books fb ON b.follow_book_id = fb.id
       LEFT JOIN user_book_status ubs
         ON ubs.book_id = b.id AND ubs.user_id = ?
       WHERE ab.ability_id IN (${placeholders})
       ORDER BY b.level, b.id`,
      [userId, ...abilityIds]
    );

    // 按 ability_id 分组
    const bookMap = {};
    bookRows.forEach(r => {
      if (!bookMap[r.ability_id]) bookMap[r.ability_id] = [];
      bookMap[r.ability_id].push({
        id: r.id,
        title: r.title,
        level: r.level,
        follow_book_id: r.follow_book_id,
        follow_book_title: r.follow_book_title,
        read_status: r.read_status,
      });
    });

    const data = abilities.map(a => ({
      id: a.id,
      name: a.name,
      current_level: a.current_level,
      books: bookMap[a.id] || [],
    }));

    res.json({ code: 0, data });
  } catch (err) { next(err); }
});

// GET /api/books — 查书列表（支持按能力筛选 + 当前用户阅读状态）
router.get('/', async (req, res, next) => {
  try {
    const { ability_id } = req.query;
    const userId = req.user.userId;

    let sql, params;

    if (ability_id) {
      sql = `
        SELECT
          b.id, b.title, b.level, b.follow_book_id,
          COALESCE(ubs.status, 0) AS read_status
        FROM ability_books ab
        JOIN books b ON ab.book_id = b.id
        LEFT JOIN user_book_status ubs
          ON ubs.book_id = b.id AND ubs.user_id = :userId
        WHERE ab.ability_id = :abilityId
        ORDER BY b.level, b.id
      `;
      params = { userId, abilityId: ability_id };
    } else {
      sql = `
        SELECT
          b.id, b.title, b.level, b.follow_book_id,
          fb.title AS follow_book_title,
          COALESCE(ubs.status, 0) AS read_status
        FROM books b
        LEFT JOIN books fb ON b.follow_book_id = fb.id
        LEFT JOIN user_book_status ubs
          ON ubs.book_id = b.id AND ubs.user_id = :userId
        ORDER BY b.level, b.id
      `;
      params = { userId };
    }

    const rows = await query(sql, params);

    // 附上每个书关联的能力列表
    if (rows.length > 0) {
      const bookIds = rows.map(r => r.id);
      const placeholders = bookIds.map(() => '?').join(',');
      const abilities = await query(
        `SELECT ab.book_id, a.id, a.name
         FROM ability_books ab
         JOIN abilities a ON ab.ability_id = a.id
         WHERE ab.book_id IN (${placeholders})
         ORDER BY a.name`,
        bookIds
      );
      const abilityMap = {};
      abilities.forEach(ab => {
        if (!abilityMap[ab.book_id]) abilityMap[ab.book_id] = [];
        abilityMap[ab.book_id].push({ id: ab.id, name: ab.name });
      });
      rows.forEach(r => {
        r.abilities = abilityMap[r.id] || [];
      });
    }

    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// GET /api/books/:id — 书详情（含章节 + 知识点）
router.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    const books = await query(
      `SELECT b.*, fb.title AS follow_book_title,
              COALESCE(ubs.status, 0) AS read_status
       FROM books b
       LEFT JOIN books fb ON b.follow_book_id = fb.id
       LEFT JOIN user_book_status ubs
         ON ubs.book_id = b.id AND ubs.user_id = :userId
       WHERE b.id = :id`,
      { id, userId }
    );
    if (books.length === 0) {
      return res.status(404).json({ code: 404, message: '书不存在' });
    }

    const book = books[0];

    // 关联能力
    const abilities = await query(
      `SELECT a.id, a.name FROM ability_books ab
       JOIN abilities a ON ab.ability_id = a.id
       WHERE ab.book_id = :bookId ORDER BY a.name`,
      { bookId: id }
    );
    book.abilities = abilities;

    // 章节 + 知识点（树形）
    const chapters = await query(
      'SELECT id, title, sort_order FROM chapters WHERE book_id = :bookId ORDER BY sort_order',
      { bookId: id }
    );

    if (chapters.length > 0) {
      const chapterIds = chapters.map(c => c.id);
      const placeholders = chapterIds.map(() => '?').join(',');
      const points = await query(
        `SELECT id, chapter_id, title, content, sort_order
         FROM knowledge_points
         WHERE chapter_id IN (${placeholders})
         ORDER BY sort_order`,
        chapterIds
      );
      const pointMap = {};
      points.forEach(p => {
        if (!pointMap[p.chapter_id]) pointMap[p.chapter_id] = [];
        pointMap[p.chapter_id].push({
          id: p.id,
          title: p.title,
          content: p.content,
          sort_order: p.sort_order,
        });
      });
      chapters.forEach(c => {
        c.knowledge_points = pointMap[c.id] || [];
      });
    }

    book.chapters = chapters;

    res.json({ code: 0, data: book });
  } catch (err) { next(err); }
});

// POST /api/books — 新建书
router.post('/', async (req, res, next) => {
  try {
    const { title, level, follow_book_id, ability_ids } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ code: 400, message: '书名不能为空' });
    }

    const result = await query(
      'INSERT INTO books (title, level, follow_book_id) VALUES (:title, :level, :followBookId)',
      { title: title.trim(), level: level ?? 1, followBookId: follow_book_id || null }
    );
    const bookId = result.insertId;

    // 关联能力
    if (ability_ids && Array.isArray(ability_ids) && ability_ids.length > 0) {
      for (const aid of ability_ids) {
        await query(
          'INSERT INTO ability_books (ability_id, book_id) VALUES (:aid, :bookId) ON DUPLICATE KEY UPDATE ability_id = ability_id',
          { aid, bookId }
        );
      }
    }

    res.json({ code: 0, data: { id: bookId } });
  } catch (err) { next(err); }
});

// PUT /api/books/:id — 更新书
router.put('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { title, level, follow_book_id, ability_ids } = req.body;

    const sets = [];
    const params = { id };
    if (title !== undefined) { sets.push('title = :title'); params.title = title.trim(); }
    if (level !== undefined) { sets.push('level = :level'); params.level = level; }
    if (follow_book_id !== undefined) { sets.push('follow_book_id = :followBookId'); params.followBookId = follow_book_id || null; }

    if (sets.length > 0) {
      const affected = await query(
        `UPDATE books SET ${sets.join(', ')} WHERE id = :id`, params
      );
      if (affected.affectedRows === 0) {
        return res.status(404).json({ code: 404, message: '书不存在' });
      }
    }

    // 更新能力关联（全量替换）
    if (ability_ids !== undefined && Array.isArray(ability_ids)) {
      await query('DELETE FROM ability_books WHERE book_id = :bookId', { bookId: id });
      for (const aid of ability_ids) {
        await query(
          'INSERT INTO ability_books (ability_id, book_id) VALUES (:aid, :bookId)',
          { aid, bookId: id }
        );
      }
    }

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/books/:id — 删除书（级联删章节、知识点、关联）
router.delete('/:id', async (req, res, next) => {
  try {
    const affected = await query('DELETE FROM books WHERE id = :id', { id: req.params.id });
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '书不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// PUT /api/books/:id/status — 更新用户阅读状态
router.put('/:id/status', async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const { status } = req.body;

    if (![0, 1, 2].includes(status)) {
      return res.status(400).json({ code: 400, message: '状态值无效（0=未读，1=在读，2=已读）' });
    }

    await query(
      `INSERT INTO user_book_status (user_id, book_id, status)
       VALUES (:userId, :bookId, :status)
       ON DUPLICATE KEY UPDATE status = :status2, updated_at = NOW()`,
      { userId, bookId: id, status, status2: status }
    );

    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// POST /api/books/:id/abilities — 单独添加能力关联
router.post('/:id/abilities', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { ability_id } = req.body;
    if (!ability_id) {
      return res.status(400).json({ code: 400, message: 'ability_id 必填' });
    }
    await query(
      'INSERT INTO ability_books (ability_id, book_id) VALUES (:aid, :bookId) ON DUPLICATE KEY UPDATE ability_id = ability_id',
      { aid: ability_id, bookId: id }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/books/:id/abilities/:abilityId — 移除能力关联
router.delete('/:id/abilities/:abilityId', async (req, res, next) => {
  try {
    await query(
      'DELETE FROM ability_books WHERE book_id = :bookId AND ability_id = :abilityId',
      { bookId: req.params.id, abilityId: req.params.abilityId }
    );
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 章节 CRUD ─────────────────────────────────────────────

// GET /api/books/:bookId/chapters — 查章节列表
router.get('/:bookId/chapters', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, title, sort_order FROM chapters WHERE book_id = :bookId ORDER BY sort_order',
      { bookId: req.params.bookId }
    );

    // 附上知识点数量
    if (rows.length > 0) {
      const chapterIds = rows.map(c => c.id);
      const placeholders = chapterIds.map(() => '?').join(',');
      const counts = await query(
        `SELECT chapter_id, COUNT(*) AS cnt FROM knowledge_points
         WHERE chapter_id IN (${placeholders}) GROUP BY chapter_id`,
        chapterIds
      );
      const countMap = {};
      counts.forEach(c => { countMap[c.chapter_id] = c.cnt; });
      rows.forEach(c => { c.knowledge_count = countMap[c.id] || 0; });
    }

    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// POST /api/books/:bookId/chapters — 新建章节
router.post('/:bookId/chapters', async (req, res, next) => {
  try {
    const { bookId } = req.params;
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ code: 400, message: '章名称不能为空' });
    }

    // 获取最大 sort_order
    const maxOrder = await query(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM chapters WHERE book_id = :bookId',
      { bookId }
    );

    const result = await query(
      'INSERT INTO chapters (book_id, title, sort_order) VALUES (:bookId, :title, :sortOrder)',
      { bookId, title: title.trim(), sortOrder: maxOrder[0].next_order }
    );
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// PUT /api/chapters/:id — 更新章节
router.put('/:bookId/chapters/:chapterId', async (req, res, next) => {
  try {
    const { title, sort_order } = req.body;
    const sets = [];
    const params = { id: req.params.chapterId };
    if (title !== undefined) { sets.push('title = :title'); params.title = title.trim(); }
    if (sort_order !== undefined) { sets.push('sort_order = :sortOrder'); params.sortOrder = sort_order; }

    if (sets.length === 0) return res.json({ code: 0 });

    const affected = await query(
      `UPDATE chapters SET ${sets.join(', ')} WHERE id = :id`, params
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '章节不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/chapters/:id — 删除章节（级联删知识点）
router.delete('/:bookId/chapters/:chapterId', async (req, res, next) => {
  try {
    const affected = await query('DELETE FROM chapters WHERE id = :id', { id: req.params.chapterId });
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '章节不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// ─── 知识点 CRUD ───────────────────────────────────────────

// GET /api/chapters/:chapterId/knowledge-points — 查知识点列表
router.get('/:bookId/chapters/:chapterId/knowledge-points', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, title, content, sort_order FROM knowledge_points WHERE chapter_id = :chapterId ORDER BY sort_order',
      { chapterId: req.params.chapterId }
    );
    res.json({ code: 0, data: rows });
  } catch (err) { next(err); }
});

// POST /api/chapters/:chapterId/knowledge-points — 新建知识点
router.post('/:bookId/chapters/:chapterId/knowledge-points', async (req, res, next) => {
  try {
    const { chapterId } = req.params;
    const { title, content } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ code: 400, message: '知识点名称不能为空' });
    }

    const maxOrder = await query(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM knowledge_points WHERE chapter_id = :chapterId',
      { chapterId }
    );

    const result = await query(
      'INSERT INTO knowledge_points (chapter_id, title, content, sort_order) VALUES (:chapterId, :title, :content, :sortOrder)',
      { chapterId, title: title.trim(), content: content || '', sortOrder: maxOrder[0].next_order }
    );
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); }
});

// PUT /api/knowledge-points/:id — 更新知识点
router.put('/:bookId/chapters/:chapterId/knowledge-points/:kpId', async (req, res, next) => {
  try {
    const { title, content, sort_order } = req.body;
    const sets = [];
    const params = { id: req.params.kpId };
    if (title !== undefined) { sets.push('title = :title'); params.title = title.trim(); }
    if (content !== undefined) { sets.push('content = :content'); params.content = content; }
    if (sort_order !== undefined) { sets.push('sort_order = :sortOrder'); params.sortOrder = sort_order; }

    if (sets.length === 0) return res.json({ code: 0 });

    const affected = await query(
      `UPDATE knowledge_points SET ${sets.join(', ')} WHERE id = :id`, params
    );
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '知识点不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

// DELETE /api/knowledge-points/:id — 删除知识点
router.delete('/:bookId/chapters/:chapterId/knowledge-points/:kpId', async (req, res, next) => {
  try {
    const affected = await query('DELETE FROM knowledge_points WHERE id = :id', { id: req.params.kpId });
    if (affected.affectedRows === 0) {
      return res.status(404).json({ code: 404, message: '知识点不存在' });
    }
    res.json({ code: 0 });
  } catch (err) { next(err); }
});

export default router;
