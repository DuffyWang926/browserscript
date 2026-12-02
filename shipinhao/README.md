# 视频号发布脚本

`publish.js` 可直接发布，也可把发布请求交给 manageTime Agent Worker。Worker 先打开登录页，再通过现有飞书任务问题卡等待人工确认；确认前不会上传视频。飞书连接和凭据仍由 manageTime Worker 管理，发布脚本不直接连接飞书。

## 素材命名

素材根目录：`E:/myWorkplace/workplace/auto/video/bookVideo/health`

- 视频：`video/YYMMDD.mp4`
- 文案：`copy/YYMMDD.md`
- 文案 Markdown 使用 `## 视频号文案` 标题；脚本只提取此标题到下一个 Markdown 标题之间的内容。标题和其他章节不会发布。

例如 2026 年 11 月 24 日发布时，脚本配对 `video/261123.mp4` 和 `copy/261123.md`。

## 首次登录或登录失效

在已安装 OpenCLI 的机器上执行：

```powershell
node "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js" login
```

脚本会在 Chrome 打开视频号助手登录页后返回。请在该页面扫码/登录。Worker 发布流程每次都会先打开此页面，并等待飞书确认后才发布；`publish-now` 是不经过飞书确认的直接发布入口。

## 发布

推荐通过 Worker 发布：

```powershell
node "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js" publish
```

此命令只向本机 manageTime API 提交任务，不直接发布。Worker 打开视频号助手登录页后，会向已绑定的飞书私聊发送“登录已完成，继续发布 / 取消此次发布”卡片。完成扫码后点击继续，Worker 才调用发布脚本；点击取消时不会上传。需要指定发布日期时同样可传 `--date YYYYMMDD`。

提交任务需要 manageTime API、Agent Worker 和飞书长连接已启动，且 `server/.env` 配置了 `AUTOMATION_LOCAL_TOKEN`；飞书私聊需已完成绑定。此流程由手动命令触发，不会自行定时发布。

`publish-now` 会跳过飞书确认并直接发布，仅用于明确选择绕过 Worker 的场景：

```powershell
node "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js" publish-now
```

默认按上海时区取脚本运行当天作为发布日期，排期在当天 19:00。补跑或指定日期时使用 `YYYYMMDD`：

```powershell
node "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js" publish --date 20261124
```

脚本先检查视频和文案文件，再打开视频号助手发布页，按页面流程上传视频、填写文案、确认发布按钮、设置时间、勾选原创并标注 AI 内容，最后提交发布。**执行 `publish-now` 会上传视频并创建定时发布；普通使用应运行 `publish`，由 Worker 等待飞书登录确认。**

## 常见错误

- `缺少待发布视频`：检查前一天视频是否存在，文件名需为 `YYMMDD.mp4`。
- `缺少视频号文案`：检查 `health/copy/YYMMDD.md` 是否存在，并确认包含非空的 `## 视频号文案` 部分。
- `当前视频号未登录` 或 `登录状态已失效`：重新运行 `login` 并完成扫码。
- OpenCLI 上传或排期失败：查看错误详情，确认视频格式与大小符合平台限制、登录账号可正常发布，再重试。

## 检查命令

```powershell
node "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js" --help
node --check "E:/myWorkplace/workplace/program/browser/shipinhao/publish.js"
```

不要用真实素材执行 `publish-now` 做验证；该命令会向视频号上传并创建定时发布。
