import { Router } from 'express';
import { pool } from '../db.js';

const router = Router();

router.get('/health', async (_req, res) => {
  let dbOk = false;
  try {
    await pool.query('SELECT 1');
    dbOk = true;
  } catch {
    dbOk = false;
  }
  res.json({ code: 0, data: { status: 'ok', db: dbOk } });
});

export default router;
