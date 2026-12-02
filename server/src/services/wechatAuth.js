import { config } from '../config.js';

/**
 * 微信小程序 code2session
 * @see https://developers.weixin.qq.com/miniprogram/dev/OpenApiDoc/user-login/code2Session.html
 */
export async function code2Session(code) {
  const { appId, secret } = config.wechat;
  if (!appId || !secret) {
    if (process.env.NODE_ENV === 'development') {
      return { openid: `dev_${code}`, session_key: 'dev_session' };
    }
    throw new Error('WECHAT_APPID / WECHAT_SECRET 未配置');
  }

  const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
  url.searchParams.set('appid', appId);
  url.searchParams.set('secret', secret);
  url.searchParams.set('js_code', code);
  url.searchParams.set('grant_type', 'authorization_code');

  const res = await fetch(url);
  const data = await res.json();
  if (data.errcode) {
    throw new Error(data.errmsg || '微信登录失败');
  }
  return { openid: data.openid, unionid: data.unionid, session_key: data.session_key };
}
