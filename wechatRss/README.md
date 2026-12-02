# WeWe RSS → 公众号全文 Markdown

本目录只消费 WeWe RSS，不直接调用微信读书接口，也不走搜狗搜索。

## 当前状态（2026-10-02）

- 已克隆官方源码到 `wewe-rss/`，提交为 `e751c64294080d83deb1610d2667bed3cfa4b393`。
- 官方仓库已于 2026-05-11 归档：https://github.com/cooderl/wewe-rss
- 实测默认中转 `/api/v2/login/platform` 返回 HTTP 502。
- 备用中转同一路径返回 HTTP 404 / DEPLOYMENT_NOT_FOUND。
- 已使用本机 MySQL 创建独立数据库 `wewe_rss`，安装依赖并完成官方数据库迁移与前后端构建。
- 本地服务已在 `http://127.0.0.1:4000/dash` 启动；后台、静态资源和 `/feeds` 均返回 HTTP 200。
- 本地扫码登录接口返回 HTTP 500，具体原因为上游中转 HTTP 502。
- 因此尚未完成扫码登录、公众号同步或真实文章抓取。仅部署原仓库不能修复外部中转失效。

## 文件

- `wewe-rss/`：官方源码副本，未修改。
- `docker-compose.yml`：可供 Docker 环境使用的 SQLite 部署配置；上游对 SQLite 的推荐程度低于 MySQL。
- `.env.example`：后台授权码及中转地址模板。
- `getArticles.js`：消费单个公众号的 JSON Feed、RSS 或 Atom，转为无图片 Markdown。

## 当前本地 MySQL 服务

配置：`wewe-rss/apps/server/.env`，数据库凭证沿用 `../config.js`。后台授权码为该文件的 `AUTH_CODE`，请在本机查看，不提交到仓库。

```powershell
cd E:\myWorkplace\workplace\program\browser\wechatRss
powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
```

日志：`work/server.log` 与 `work/server-error.log`。这次启动是后台进程，未设置开机自启。先解决可用中转地址才能扫码和同步文章。

## 可选 Docker 部署与登录

需要 Docker 环境及可用可信的 WeWe RSS 兼容中转；或者直接使用已有可用的 WeWe RSS 实例。

```powershell
cd E:\myWorkplace\workplace\program\browser\wechatRss
Copy-Item .env.example .env
# 修改 .env：设置 AUTH_CODE，填写可用的 PLATFORM_URL
docker compose up -d
```

后台地址：`http://127.0.0.1:4000/dash`。在账号管理添加账号并扫码登录，在公众号源添加“数字生命卡兹克”任意一篇原文链接，等文章同步完成后执行脚本。微信读书网页登录不能替代此后台登录。

## 抓取最新 3 篇

```powershell
cd E:\myWorkplace\workplace\program\browser\wechatRss
npm install --cache ./work/npm-cache
node getArticles.js --base-url http://127.0.0.1:4000 --account "数字生命卡兹克" --limit 3 --output "E:\myWorkplace\workplace\auto\officeAccount\ai\example\shuZiShengMing"
```

也可指定该账号的订阅地址：

```powershell
node getArticles.js --feed-url "http://127.0.0.1:4000/feeds/实际公众号ID.rss" --limit 3
```

脚本自动请求 `mode=fulltext`。它检查订阅名称，按发布时间排序，按 ID/链接去重，删除图片及媒体标签，保留标题、公众号、北京时间和原文链接；UTF-8 写入，以标题命名，已有同名文件保留。全文获取失败、返回验证页、账号不匹配或条数不足时退出失败，不会用摘要冒充全文。

“最新”指该实例已经同步的最新数据。先在后台完成更新，再运行导出；上游 `update=true` 异步触发同步，不能保证同次响应包含最新文章。图片内文字、图表及视频内容不提取。

## 验证

已执行语法、帮助入口和参数校验，并通过本地模拟 WeWe RSS HTTP 服务验证账号匹配、全文转换、图片删除、日期排序、重复运行保护和全文失败拦截。模拟结果仅用于验证，不是目标公众号的真实文章。
