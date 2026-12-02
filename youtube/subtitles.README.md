# YouTube 字幕抓取

脚本目录：E:/myWorkplace/workplace/program/browser/youtube

- getSubtitles.js：GitMind，保留 getSubtitles(url, savePath, title, options?) 导出。
- getSubtitlesDownsub.js：DownSub，导出 getSubtitlesDownsub，也提供 getSubtitles 别名。
- get-subtitle-entry.js：先调用按需启动的 downYt Python 字幕服务；服务不可用或未返回可用字幕时回退到 DownSub。导出 getSubtitleEntry，也提供 getSubtitles 别名。
- ../utils/subtitles.js：共用参数校验、opencli 浏览器调用、下载检测、保存及 CLI 入口。
- monitor.js：已检查返回值 success；失败交给现有逐条错误处理。

两个脚本下载 TXT 字幕并以 UTF-8 保存为 <title>.md。标题中的 Windows 非法文件名字符替换为下划线。现有同名文件不会被覆盖；保存失败会返回 success:false。浏览器下载目录中的原 TXT 保留。

## 命令

```powershell
node "E:/myWorkplace/workplace/program/browser/youtube/get-subtitle-entry.js" --url "https://www.youtube.com/watch?v=rAjMOfKSAks" --save-path "E:/myWorkplace/workplace/program/browser/youtube/subtitles" --title "视频标题"
node "E:/myWorkplace/workplace/program/browser/youtube/getSubtitlesDownsub.js" --url "https://www.youtube.com/watch?v=rAjMOfKSAks" --save-path "E:/myWorkplace/workplace/program/browser/youtube/subtitles" --title "视频标题"
node "E:/myWorkplace/workplace/program/browser/youtube/getSubtitles.js" --url "https://www.youtube.com/watch?v=rAjMOfKSAks" --save-path "E:/myWorkplace/workplace/program/browser/youtube/subtitles" --title "视频标题"
```

`get-subtitle-entry.js` 在 `127.0.0.1:8000` 检查 downYt 服务；未运行时用 `python -m uvicorn main:app` 在 `E:/myWorkplace/workplace/program/downYt` 按需启动，处理完毕后关闭本次启动的服务。可用 `DOWNYT_URL` 更改本地服务地址、`PYTHON` 指定 Python 可执行文件。服务通过 `/subtitle` 调用 `download_subs()`，不下载视频。`monitor.js` 默认使用该入口（`--provider downsub`）；`--provider gitmind` 保留原 GitMind 优先路径。

默认下载目录为当前用户 Downloads。如果 Chrome 下载目录不同，用 --download-dir 指定实际目录。不要同时在该目录下载其他 TXT；发现多个新 TXT 会报告歧义。浏览器需要已连接 opencli，并允许自动下载。--timeout 是每个页面等待或下载步骤的超时时间，默认 120000 毫秒；不是整个任务的总时限。

DownSub 默认使用页面第一种 TXT 字幕。提交视频链接后若 5 秒内未出现字幕选项，会在原 DownSub 标签页再点一次 Download，以应对首击只触发广告的情况；最多补点一次，之后继续等待字幕选项或报告页面错误。可用 --language "English"、--language "English (auto-generated)" 或 --language "Chinese (Simplified)" 精确指定页面语言名称，不支持名称时返回失败。GitMind 沿用页面默认语言，--language 仅用于 DownSub。

## 函数调用和返回

```js
import { getSubtitlesDownsub } from './getSubtitlesDownsub.js';
const result = await getSubtitlesDownsub(url, savePath, title, {
  language: 'English',
  timeout: 120000,
  // downloadDir: 'D:/Downloads',
});
if (!result.success) {
  console.error(result.error);
} else {
  console.log(result.textPath);
}
```

成功：{ success: true, textPath: '字幕绝对路径.md', error: null }，DownSub 另含 language。
失败：{ success: false, textPath: null, error: '原因' }。
函数失败不退出调用方进程；命令行失败退出码为 1，成功/帮助为 0。

下载确认条件：与下载前文件快照不同、文件大小和修改时间稳定至少 1.5 秒、不是未完成下载、TXT 非空且不是 HTML 页面。保存后再次读取核对。无字幕、验证码、登录要求、页面变化、网络异常、下载超时和文件权限问题均会返回失败。
## monitor.js

```powershell
node "E:/myWorkplace/workplace/program/browser/youtube/monitor.js" --url "https://www.youtube.com/@DanKoeTalks/videos" --save-path "E:/myWorkplace/workplace/knowledgeBases/dankoe/en" --limit 1
```

也支持 `node monitor.js <URL> <保存目录>`。默认保存目录为上述知识库目录，默认 limit=1。每次运行最多新增 `--limit` 条数据库记录；若当前已加载的条目不足，会继续滚动加载并跳过已入库链接，直到凑足本轮数量或确认列表到底。字幕下载失败仍会停止本轮并保留失败项供下次重试。

添加 `--latest-only` 后，从频道列表顶部检查最多 `--limit` 条视频，按链接跳过已入库项目，只处理这批视频中的新项目；不会根据 `crawl_progress` 恢复到历史位置，也不会向更早的视频补足数量。该模式不推进或重置抓取进度。Startup Worker 的 Dankoe 任务使用 `--limit 10 --latest-only`，所以入库数可能少于 10 条。

每次断点续抓前，monitor.js 会先从视频列表顶部读取发布时间，并查询 `status=2` 数据中最晚的 `created_at`。当视频的 `published_time` 晚于该时间时，先按页面顺序补抓，最多占用本轮 `--limit` 数量；遇到第一条发布时间不晚于边界的数据时停止补抓，再用本轮剩余数量执行历史进度续抓。若没有 status=2 记录，则跳过最新补抓。若保存进度已标记 `is_finished`，本轮历史扫描从列表开头重新检查；已入库链接不占用 `--limit`，继续向后加载未入库视频。确认真正到达列表末尾且待处理条目成功后，才再次将进度标记为完成。

按视频标题在目录下 Markdown 文件名中查找，忽略大小写、标点和空格；允许文件名含下载网站/语言前后缀。匹配多个文件时优先唯一的同名文件，否则报错。空文件报错，不视为已下载。只匹配完整标题，不用截断标题猜测。

先查本地文件，再按视频 link 查数据库；已入库的视频跳过。数据库没有该视频时，复用匹配文件或下载新字幕，然后通过现有 insertDankoe 服务写入 webdata.dankoe，并重新查询确认记录及路径。数据库凭据使用原 server/src/config.js 配置。不修改已有数据库记录。

默认使用 DownSub 下载，--provider gitmind 可改为 GitMind。命令输出 JSON 中包含 processed 和每条 results，记录字幕路径、复用/下载状态、插入状态和数据库 id。失败退出码为 1；执行完释放数据库连接池。
## status 与 published_time

webdata.dankoe.status 为 TINYINT UNSIGNED NOT NULL DEFAULT 0，并用 CHECK 限定在 0–10：0 未爬取字幕，1 字幕已爬取未翻译，2 字幕已制作笔记，3 字幕已翻译，4–10 预留。monitor.js 在成功下载/复用字幕后以 status=1 插入；已存在记录不会覆盖其状态。服务 findDankoe 可按 status 查询，insertDankoe 可显式指定 status 并校验范围。

published_time 为 BIGINT UNSIGNED，保存秒级 Unix 时间戳。monitor.js 用抓取时间为参考，解析来源的相对时间；天、周、月、年按 Asia/Shanghai 的日期零点估算，小时、分钟、秒按抓取时刻回推。无法解析时报错，不把字符串或错误的 0 写入数据库。缺失发布时间保存 NULL。月份回推保留日号，超出目标月份的日号取该月末。

2026-10-01 迁移：原记录 3d ago 换算为 2026-09-28 00:00:00+08:00，即 1790524800；字幕文件已存在，status=1。相对时间不是精确发布时刻。
## crawl_progress 断点续跑

monitor.js 以列表 URL 为唯一键，运行前读取/创建 crawl_progress。

- page：当前分页页码；没有分页为 NULL。不能保存视频 URL。
- item_index：当前页/无分页列表内下一条待处理的位置，零起始。分页页码变化时重置为 0。
- loaded_count：该 URL 累计成功下载的字幕数量，不是页面加载数量；复用本地字幕、跳过已入库记录及下载失败均不增加。
- scroll_y：页面滚动位置。
- is_finished：已确认抓到底且所有待处理数据成功处理后才设为 1。

YouTube 使用滚动列表，因此 page=NULL，item_index 为列表内的续抓位置。下一次恢复滚动位置并加载到 item_index 对应位置。索引不能跨分页沿用。saveCrawlProgress 服务支持分页进度，保存新页码时自动把 item_index 重置为 0；YouTube 脚本不执行分页。

每条确认已入库或字幕保存及入库成功后保存进度。失败不推进，并停止本次循环；达到 --limit 不标记抓到底。进度写入失败时下次按旧位置重试，数据库唯一链接及本地文件匹配避免重复下载/入库。相同 URL 通过 MySQL GET_LOCK 互斥。

默认 --limit 1，每轮按保存位置处理下一批新记录；若进度已完成，则从列表开头重新扫描，并跳过已入库链接。若列表新增/删除导致顺序变化，数据库链接唯一键仍防止重复入库。

已修正 2026-10-01 的历史错误记录：page=NULL，item_index=1，loaded_count=1（之前实际下载成功的第一条）；并未继续抓取后续视频。
