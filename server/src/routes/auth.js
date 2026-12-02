import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db.js';
import { config } from '../config.js';
import { code2Session } from '../services/wechatAuth.js';

const router = Router();

// 密码登录/注册接口
router.post('/password-login', async (req, res, next) => {
  try {
    const { nickname, phone, password, wechatid } = req.body;
    let userId;


    if(wechatid){

      const rows = await query(
        'SELECT id, nickname, phone FROM users WHERE wechatid = :wechatid',
        { wechatid }
      );
      if (rows.length == 0) {
        if (!nickname || !phone) {
          return res.status(400).json({ code: 400, message: '第一次登录，手机号和密码不能为空' });
        }else{
           // 查用户（按手机号）
          const rows = await query(
            'SELECT id, password, phone FROM users WHERE phone = :phone',
            { phone }
          );

          if (rows.length > 0) { 
            let pwd = rows[0].password
            if( pwd ==  password){
              const result = await query(
                'UPDATE users SET wechatid = :wechatid WHERE phone = :phone',
                { wechatid, phone }
              );
            }else{
              return res.status(400).json({ code: 400, message: '密码错误，忘记密码请重置密码' });
            }

          }else{
            const result = await query(
              'INSERT INTO users (wechatid, nickname, phone, password) VALUES (:wechatid, :nickname, :phone, :password)',
              { wechatid: wechatid, nickname, phone, password: password  }
            );
            userId = result.insertId;

          }

        }
        
      }else{

        userId = rows[0].id;

      }


    }else{
      if (!nickname || !phone) {
        return res.status(400).json({ code: 400, message: '昵称和手机号不能为空' });
      }

      // 查用户（按手机号）
      const rows = await query(
        'SELECT id, nickname, phone FROM users WHERE phone = :phone',
        { phone }
      );

      if (rows.length > 0) {
        // 已存在用户 — 直接登录，更新昵称
        userId = rows[0].id;
        if( nickname != rows[0].id.nickname){
          await query(
            'UPDATE users SET nickname = :nickname WHERE id = :id',
            { nickname, id: userId }
          );
        }
        
      } else {
        // 不存在用户 — 自动注册（openid 用 pwd_+手机号 占位）
        const result = await query(
          'INSERT INTO users (openid, nickname, phone, password) VALUES (:openid, :nickname, :phone, :password)',
          { openid: `pwd_${phone}`, nickname, phone, password: password || '' }
        );
        userId = result.insertId;
      }
    }

      const token = jwt.sign({ userId }, config.jwt.secret, {
        expiresIn: config.jwt.expiresIn,
      });

      res.json({
        code: 0,
        data: {
          token,
          userId,
          nickname,
          phone,

        },
      });

    
    
  } catch (err) {
    next(err);
  }
});

export default router;
