import { Router } from 'express';
import { query } from '../db.js';
import { authRequired } from '../middleware/auth.js';

const router = Router();
router.use(authRequired);

// GET /api/abilities — 获取能力树
router.get('/', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, parent_id, name, current_level, task_id, progress, score FROM abilities WHERE user_id = :userId ORDER BY id',
      { userId: req.user.userId }
    );
    res.json({ code: 0, data: buildTree(rows) });
  } catch (err) { next(err); }
});



export default router;
