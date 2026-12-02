import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import goalsRouter from './routes/goals.js';
import abilitiesRouter from './routes/abilities.js';
import weeklyPoolRouter from './routes/weekly-pool.js';
import dailyRoutinesRouter from './routes/daily-routines.js';
import booksRouter from './routes/books.js';
import abilityTasksRouter from './routes/ability-tasks.js';
import abilityRulesRouter from './routes/ability-rules.js';
import abilityNotesRouter from './routes/ability-notes.js';
import dailyRecordsRouter from './routes/daily-records.js';
import schedulesRouter from './routes/schedules.js';

const app = express();

app.use(cors());
app.use(express.json());

app.use('/api', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/goals', goalsRouter);
app.use('/api/abilities', abilitiesRouter);
app.use('/api/weekly-pool', weeklyPoolRouter);
app.use('/api/daily-routines', dailyRoutinesRouter);
app.use('/api/books', booksRouter);
app.use('/api/ability-tasks', abilityTasksRouter);
app.use('/api/daily-records', dailyRecordsRouter);
app.use('/api/schedules', schedulesRouter);
app.use('/api/ability-rules', abilityRulesRouter);
app.use('/api/ability-notes', abilityNotesRouter);


app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ code: 500, message: err.message || '服务器错误' });
  // 开发环境直接退出，避免僵尸进程
  if (process.env.NODE_ENV !== 'production') {
    process.exit(1);
  }
});

app.listen(config.port, () => {
  console.log(`manage-time-server listening on http://localhost:${config.port}`);
});
const gracefulShutdown = () => {
  console.log('Shutting down...');
  
  // 1. 先关 HTTP 服务器
  server.close(() => {
    console.log('Server closed');
    
    // 2. 再关连接池
    pool.end().then(() => {
      console.log('Pool closed');
      process.exit(0);
    }).catch(() => process.exit(1));
  });
  
  // 5秒强制退出
  setTimeout(() => process.exit(1), 5000);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);