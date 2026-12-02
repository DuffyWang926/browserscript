// wechat.js
import { exec } from 'child_process';
import { promisify } from 'util';
const execPromise = promisify(exec);

const URL = 'https://mp.weixin.qq.com';

async function opencli(cmd) {
  const fullCmd = `opencli ${cmd}`;
  console.log(`▶️ 执行: ${fullCmd}`);

  const { stdout, stderr } = await execPromise(fullCmd);

  if (stderr) {
    console.warn('⚠️ stderr:', stderr);
  }

  if (stdout) {
     const out = stdout.trim();
     const preview = out.length > 500 ? out.slice(0, 500) : out
    console.log('📄 stdout:', preview);
  }

  return stdout.trim();
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

try {
    console.log(`🌐 打开网站: ${URL}`);
    const session = 'skills-session';

    const result = await opencli(
        `browser ${session} open "${URL}"`
    );

    console.log('📄 open 返回:', result);

    // 等待页面加载
    await delay(5000);

    await opencli(
        `browser ${session} scroll down --amount 200`
    );

    await delay(4000);

    // 2. 查找「文章」
    console.log('🔍 查找「文章」...');
    await opencli(
        `browser ${session} find --css ".new-creation__menu-item"`
    );

    // 3. 点击「文章」
    console.log('🖱️ 点击「文章」...');

    await opencli(
        `browser ${session} click ".new-creation__menu-item" --nth 0`
    );
    // await opencli(
    //     `browser ${session} eval "document.querySelectorAll('.new-creation__menu-item')[0].click()"`
    // );

    // 4. 等待页面跳转
    await delay(10000);

    console.log('✅ 已点击「文章」');

    console.log('✅ 网站已打开');
    

    await opencli(
        `browser ${session} state`
    );
    // 重新 bind 当前 Chrome Tab
await opencli(`browser ${session} bind`);
    console.log('📑 查看页面列表...');
const tabs = await opencli(
  `browser ${session} tab list`
);

console.log('📑 tabs:', tabs);
const currentUrl = await opencli(
  `browser ${session} get url`
);

console.log('📍 当前 URL:', currentUrl);
// await opencli(
//   `browser ${session} tab select ${targetId}`
// );

} catch (error) {
    console.error('❌ 错误:', error.message);

    if (error.stderr) {
        console.error(error.stderr.toString());
    }

    process.exit(1);
}