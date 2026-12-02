import { Router } from 'express';
import { query, getConnection } from '../db.js';
import { authRequired } from '../middleware/auth.js';
import { compareDate, calculateExecuteDates } from '../utils/date.js';
import { getWeekRange } from '../utils/week.js';

const router = Router();
router.use(authRequired);

// GET /api/daily-records?date=2026-05-23 — 获取某天的任务记录
router.get('/', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const { date } = req.query;
    if (!date) {
      return res.json({ code: 400, message: '日期不能为空'});
    }
    const result = await query(
      'SELECT * FROM daily_task_records WHERE user_id = ? AND task_date = ?',
      [userId, date]
    );
    let data = []
    if(result && result.length > 0){
      data = result

    }
    res.json({ code: 0, data: data})

  } catch (err) { next(err);throw err; }
});


// 获取本周任务记录
async function getWeeklyRecords(userId, date) {
  const { dates } = getWeekRange(date);
  let result = {};

  // 1. 查询本周已有记录（有数据直接返回，不重复生成）
  let isData = false
  let remainDates = []
  for (const dayStr of dates) {
    const records = await query(
      `SELECT r.*, w.ability_task_id
       FROM daily_task_records r
       LEFT JOIN weekly_pool_tasks w ON r.source_id = w.id AND r.task_type = 'ability'
       WHERE r.user_id = :userId AND r.task_date = :date`,
      { userId, date: dayStr }
    );
    if (records && records.length > 0) {
      result[dayStr] = records;
      isData = true

    }
    let inputDate = new Date(date)
    let compareDate = new Date(dayStr)
    if(compareDate >= inputDate){
      remainDates.push(dayStr)
    }
  }
  console.log('remainDates',remainDates,isData)

  if(!isData){
    // 2. 查询 routines 和 poolTasks
    const routines = await query('SELECT * FROM daily_routines WHERE user_id = :userId', { userId });
    const poolTasks = await query('SELECT * FROM weekly_pool_tasks WHERE user_id = :userId', { userId });

    const newRecordsAll = {};
    let addDays = []
    // 生成 routine 记录
    for (const dayStr of remainDates) {
      newRecordsAll[dayStr] = []
    }
    for (const rt of routines) {
      const { id, title, last_date, cycle_type, cycle_config } = rt;
      const config = cycle_config
      
      const executeDates = calculateExecuteDates(remainDates, last_date, cycle_type, config);
      for (const dayStr of executeDates) {
        const date = new Date(dayStr);
        let record = {
          userId,
          task_type: 'routine',
          source_id: id,
          title,
          date: dayStr,
          status: '0',
          dayOfWeek: date.getDay(),
        }
        newRecordsAll[dayStr].push(record);
      }

    }
    console.log('newRecordsAll',JSON.stringify(newRecordsAll))
    // 预查 ability_tasks 的 ability_id 映射
    const abilityTaskIdList = poolTasks.map(pt => pt.ability_task_id).filter(Boolean);
    let abilityIdMap = new Map();
    if (abilityTaskIdList.length > 0) {
      const abilityTaskRows = await query(
        `SELECT id, ability_id FROM ability_tasks WHERE id IN (${abilityTaskIdList.map(() => '?').join(',')})`,
        abilityTaskIdList
      );
      for (const row of abilityTaskRows || []) {
        abilityIdMap.set(row.id, row.ability_id);
      }
    }

    for (const pt of poolTasks) {
      const { id, ability_task_id, title, assign_date, frequency, frequency_config } = pt;
      console.log('executeDates',JSON.stringify(pt))

      // 确定锚点和是否需要更新 assign_date
      let anchorDate = assign_date;
      let needUpdateAssignDate = false;
      
      if (!anchorDate) {
        // 查 ability_tasks 表找 last_date
        const abilityTask = await query(
          'SELECT * FROM ability_tasks WHERE id = ?',
          [ability_task_id]
        );
        anchorDate = abilityTask?.[0]?.last_date;
        
        if (!anchorDate) {
          // 都没有，用范围第一天作为首次执行日
          anchorDate = remainDates[0];
          needUpdateAssignDate = true;
        }
      }
      
      const config = frequency_config
      
      const executeDates = calculateExecuteDates(remainDates, anchorDate, frequency, config);
      console.log('executeDates',JSON.stringify(executeDates))
      
      for (const dayStr of executeDates) {
        const date = new Date(dayStr);
        let pt = {
          userId,
          task_type: ability_task_id ? 'ability' : 'temp',
          source_id: id,
          ability_task_id: ability_task_id || null,
          ability_id: abilityIdMap.get(ability_task_id) || null,
          title: title || '',
          date: dayStr,
          status: '0',
          dayOfWeek: date.getDay(),
        }
        newRecordsAll[dayStr].push(pt);
      }
      
      // 首次执行，更新 assign_date
      if (needUpdateAssignDate && executeDates.length > 0) {
        await query(
          'UPDATE weekly_pool_tasks SET assign_date = ? WHERE id = ?',
          [executeDates[0], id]
        );
      }
    }
    // 收集所有记录
    const allRecords = [];
    for (const dayStr of remainDates) {
      const records = newRecordsAll[dayStr];
      if (records && records.length > 0) {
        allRecords.push(...records);
      }
    }

    // 事务批量插入
    const connection = await getConnection();
    try {
      await connection.beginTransaction();

      for (const re of allRecords) {
        await connection.query(
          `INSERT INTO daily_task_records 
          (user_id, task_type, source_id, ability_id, ability_task_id, title, task_date, status, day_of_week, created_at) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`, 
          [re.userId, re.task_type, re.source_id, re.ability_id || null, re.ability_task_id,
          re.title, re.date, re.status, re.dayOfWeek]
        );
      }

      await connection.commit();
      console.log('allRecords',allRecords.length)
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
    result = newRecordsAll
  }
  
  

  return result;
}

// GET /api/daily-records/today-score?date=2026-05-23 — 获取某天分数汇总
router.get('/today-score', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const date = req.query.date || new Date().toISOString().slice(0, 10);

    const rows = await query(
      'SELECT score, ability_scores FROM daily_scores WHERE user_id = :userId AND score_date = :date LIMIT 1',
      { userId, date }
    );

    let score = 0;
    let abilityScores = [];
    if (rows && rows.length > 0) {
      score = rows[0].score || 0;
      try {
        abilityScores = JSON.parse(rows[0].ability_scores || '[]');
      } catch (e) {
        abilityScores = [];
      }
    }

    res.json({
      code: 0,
      data: {
        score,
        ability_scores: abilityScores,
      },
    });
  } catch (err) { next(err); }
});

// GET /api/daily-records/weekly?date=2026-06-29 — 获取本周任务记录（周一到周日）
router.get('/weekly', async (req, res, next) => {
  try {
    const userId = req.user.userId;
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const result = await getWeeklyRecords(userId, date);
    res.json({ code: 0, data: result });
  } catch (err) { next(err);throw err; }
});

// POST /api/daily-records — 创建记录
router.post('/', async (req, res, next) => {
  try {
    const { task_type, source_id, title, task_date, start_time, end_time, status } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ code: 400, message: 'title 必填' });
    }
    const date = task_date || new Date().toISOString().slice(0, 10);
    const dayOfWeek = new Date(date).getDay();
    const result = await query(
      `INSERT INTO daily_task_records (user_id, task_type, source_id, title, task_date, day_of_week, start_time, end_time, status)
       VALUES (:userId, :taskType, :sourceId, :title, :date, :dayOfWeek, :startTime, :endTime, :status)`,
      {
        userId: req.user.userId,
        taskType: task_type || 'temp',
        sourceId: source_id || null,
        title: title.trim(),
        date,
        dayOfWeek: dayOfWeek === 0 ? 6 : dayOfWeek - 1, // 转为 0=周一
        startTime: start_time || null,
        endTime: end_time || null,
        status: status || '0',
      }
    );
    res.json({ code: 0, data: { id: result.insertId } });
  } catch (err) { next(err); throw err;}
});

// PUT /api/daily-records/:id — 更新记录
router.put('/:id', async (req, res, next) => {
  try {
    const recordId = req.params.id;
    const { start_time, end_time, review, knowledge_points } = req.body;

    // 查询当前记录
    const records = await query(
      `SELECT * FROM daily_task_records WHERE id = :id`,
      { id: recordId}
    );
    if (!records || records.length === 0) {
      return res.status(404).json({ code: 404, message: '记录不存在' });
    }
    const record = records[0];
    const date = new Date(record.task_date);
    const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    record.task_date = dateStr

    let oldStatus = record.status
    const userId = record.user_id

    const sets = [];
    let params = { id: recordId, userId };

    if (start_time !== undefined) { sets.push('start_time = :startTime'); params.startTime = start_time; }
    if (end_time !== undefined) { sets.push('end_time = :endTime'); params.endTime = end_time; }
    if (review !== undefined) { sets.push('review = :review'); params.review = review; }
    if (knowledge_points !== undefined) { sets.push('knowledge_points = :kp'); params.kp = knowledge_points; }

    let scoreDelta = 0;
    let abilityScoreDelta = 0;
    let abilityScore = 0;
    let abilitTitle = '';
    let status = '';


    // 完成：非 completed -> completed
    if (oldStatus !=='2' && end_time) {
      status = '2'
      if (record.ability_id) {
          const rows = await query(
            'SELECT * FROM abilities WHERE id = :abilityId ',
            { abilityId:record.ability_id }
          );
          if (rows && rows.length > 0) {
            abilityScoreDelta = (rows[0].current_level || 1) * 10;
            abilitTitle = rows[0].name;
            await query(
              'UPDATE abilities SET score = score + :abilityScoreDelta WHERE id = :abilityId',
              { abilityScoreDelta, abilityId: record.ability_id, userId }
            );
            abilityScore = (rows[0].score || 0) + abilityScoreDelta;

          }
          const existing = await query(
              'SELECT id, score, ability_scores FROM daily_scores WHERE user_id = :userId AND score_date = :taskDate',
              { userId, taskDate: record.task_date }
          );

          if (existing && existing.length > 0) {
            // let oldDaily = existing[0]
            // let newScore = oldDaily.score + abilityScoreDelta
            await query(
              `UPDATE daily_scores 
              SET score = score + :abilityScoreDelta,
                  ability_scores = JSON_ARRAY_APPEND(
                      IFNULL(ability_scores, JSON_ARRAY()),
                      '$',
                      JSON_OBJECT('title', :abilitTitle, 'score', :abilityScoreDelta, 'total', :abilityScore)
                  )
              WHERE id = :id`,
              {
                  id: existing[0].id,
                  abilityScoreDelta,
                  abilitTitle,
                  abilityScore
              }
            );

          }else{
            await query(
              `INSERT INTO daily_scores (user_id, score_date, score, ability_scores)
              VALUES (:userId, :taskDate, :abilityScoreDelta, JSON_ARRAY(
                  JSON_OBJECT('title', :abilitTitle, 'score', :abilityScoreDelta, 'total', :abilityScore)
              ))`,
              {
                  userId,
                  taskDate: record.task_date,
                  abilityScore: abilityScoreDelta,
                  abilityScoreDelta,
                  abilitTitle,
                  abilityScore
              }
            );
          }

      }else{
        scoreDelta = 10
        await query(
          `INSERT INTO daily_scores (user_id, score_date, score)
          VALUES (:userId, :date, :scoreDelta)
          ON DUPLICATE KEY UPDATE score = score + :scoreDelta`,
          { userId, date: record.task_date, scoreDelta }
        );

      }
      sets.push('status = :status'); params.status = status;
      sets.push('score = :score'); params.score = scoreDelta;
console.log('params',params)
      await query(
        `UPDATE daily_task_records SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`,
        params
      );
      
      return res.json({ code: 0, data: { scoreDelta, abilityScoreDelta } });
    }else if(oldStatus ==0){
      status = '1'
      sets.push('status = :status'); params.status = status;

    }

    if (sets.length > 0) {
      await query(
        `UPDATE daily_task_records SET ${sets.join(', ')} WHERE id = :id AND user_id = :userId`,
        params
      );
    }
    res.json({ code: 0, data: { scoreDelta, abilityScoreDelta } });
  } catch (err) { next(err); throw err;}
});

// DELETE /api/daily-records/:id — 删除记录
router.delete('/:id', async (req, res, next) => {
  try {
    await query(
      'DELETE FROM daily_task_records WHERE id = :id AND user_id = :userId',
      { id: req.params.id, userId: req.user.userId }
    );
    res.json({ code: 0 });
  } catch (err) { next(err);throw err; }
});


export default router;
