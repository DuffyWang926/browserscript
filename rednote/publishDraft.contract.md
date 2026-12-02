# 发布笔记步骤：输入/输出契约

适用范围：小红书图文笔记，创作中心 creator.xiaohongshu.com。
现有实现：program/browser/rednote/publishDraft.js（Node + opencli 低层 browser 命令）。
opencli 版本：1.8.8。已有高层命令：opencli xiaohongshu publish。

## 0. 先分清两层

1. 项目解析层（无浏览器）：type → 文案、标题、图片、封面、话题
2. 浏览器执行层（opencli）：上述素材 → 草稿/已发布笔记

现有 publishDraft.js 把两层写在一起；用 opencli 实现时建议拆开。

## 1. 输入

### 1.1 项目解析层输入

| 字段 | 必填 | 说明 |
|---|---|---|
| type | 是 | mapping.md 里的类型名，如 dankoe |
| mode | 否 | draft（默认）或 publish |
| projectRoot | 否 | 覆盖 mapping.md 解析出的项目目录 |
| copyPath | 否 | 覆盖默认的 copy/new/ 最新文案 |
| title | 否 | 覆盖自动推导的标题 |
| images | 否 | 覆盖自动发现的图片列表，顺序即上传顺序 |
| topics | 否 | 覆盖 hashtag.md 解析出的话题 |

### 1.2 默认解析规则

| 输出 | 规则 |
|---|---|
| projectRoot | 读 redNote/mapping.md，按 type 精确匹配（忽略大小写） |
| copyPath | {projectRoot}/copy/new/*.md 中 mtime 最新的一条 |
| title | 文件名不是 YYMMDD 时直接用；是 YYMMDD 时读 {projectRoot}/topic/{YYMMDD}.md 的第一条非空行，去掉 Markdown 标题和「标题:」前缀 |
| body | copyPath 全文，trim |
| imageDir | dankoe：{projectRoot}/image/{最新 YYMMDD}/；其他类型：先 image/new/{最新 YYMMDD}/，再 image/{最新 YYMMDD}/ |
| images | 支持 .jpg/.jpeg/.png/.webp，按 birthtime 升序，再按文件名自然排序 |
| cover | {projectRoot}/cover/{YYMMDD}/ 第一张图；没有则用 images[0] |
| orderedImages | [cover, ...images 去掉 cover]，第一张就是封面 |
| topics | 解析 {projectRoot}/hashtag/hashtag.md 表格，按次数降序、排名升序；去掉正文已有的话题，追加到正文末尾 |

### 1.3 浏览器执行层输入

| 字段 | 必填 | 说明 |
|---|---|---|
| content | 是 | 笔记正文，opencli 的 positional 参数 |
| title | 是 | ≤20 字 |
| images | 是（或 card-text） | 逗号分隔，1–9 张；第一张为封面 |
| topics | 否 | 逗号分隔，不带 # |
| draft | 否 | true 存草稿；false 直接发布。默认必须 true |
| card-text | 否 | 文字配图模式，多张用 ||| 分隔 |
| card-style | 否 | 文字配图样式，默认「基础」 |
| window | 否 | background（默认）或 foreground |
| site-session | 否 | ephemeral（默认）或 persistent |
| keep-tab | 否 | 默认 false |

### 1.4 登录态前置条件

- opencli 使用的 Chrome profile 已登录 creator.xiaohongshu.com
- 可用 opencli xiaohongshu whoami -f json 先检查；返回 logged_in: true 才继续
- 命令里不传账号密码

## 2. 输出

### 2.1 项目解析层输出（manifest）

    {
      "ok": true,
      "type": "dankoe",
      "mode": "draft",
      "projectRoot": "E:\\myWorkplace\\workplace\\auto\\redNote\\danKoe",
      "copyPath": "E:\\...\\copy\\new\\261015.md",
      "title": "你以为的上进心，可能只是被驯化了",
      "body": "正文……",
      "topics": ["个人成长", "DanKoe", "认知升级"],
      "imageDir": "E:\\...\\image\\261017",
      "cover": "E:\\...\\image\\261017\\1.png",
      "images": ["E:\\...\\image\\261017\\1.png", "E:\\...\\image\\261017\\2.png"],
      "imageCount": 9
    }

### 2.2 浏览器执行层输出（opencli）

现有 opencli xiaohongshu publish 的输出列是 status、detail。使用 -f json 时至少应视为：

    {
      "status": "✅ 暂存成功",
      "detail": "「标题」 · 9张图片 · 话题: #个人成长 #DanKoe"
    }

如果要给上游流水线消费，建议包一层统一结果：

    {
      "ok": true,
      "mode": "draft",
      "status": "暂存成功",
      "detail": "「标题」 · 9张图片 · 话题: #个人成长 #DanKoe",
      "input": {
        "type": "dankoe",
        "title": "你以为的上进心，可能只是被驯化了",
        "imageCount": 9,
        "topics": ["个人成长", "DanKoe"]
      },
      "browser": {
        "domain": "creator.xiaohongshu.com",
        "finalUrl": "https://creator.xiaohongshu.com/..."
      },
      "artifacts": {
        "manifest": "E:\\...\\publish-manifest.json",
        "screenshot": "E:\\...\\publish-result.png"
      },
      "durationMs": 12345
    }

失败输出：

    {
      "ok": false,
      "stage": "auth | input | upload | editor | title | body | topics | submit | verify",
      "error": {
        "code": "AUTH_REQUIRED | ARGUMENT_ERROR | EXECUTION_ERROR | VERIFY_FAILED",
        "message": "可读错误"
      },
      "browser": { "finalUrl": "..." },
      "artifacts": { "screenshot": "..." }
    }

### 2.3 成功判定

- 草稿模式：出现「草稿已保存 / 暂存成功 / 保存成功 / 保存于 / 图文笔记(」，或离开 /publish/publish
- 发布模式：出现「发布成功 / 上传成功」，或离开 /publish/publish
- 仅「点击了按钮」不算成功

### 2.4 建议退出码

| 码 | 含义 |
|---:|---|
| 0 | 成功 |
| 2 | 输入/文件校验失败 |
| 3 | 未登录或会话过期 |
| 4 | 图片上传失败 |
| 5 | 编辑表单未出现 |
| 6 | 标题/正文/话题填写失败 |
| 7 | 提交动作失败 |
| 8 | 提交后无法验证成功 |

opencli 自身只保证非 0；上面是包装层建议。

## 3. opencli 调用方式

### 3.1 直接用现有高层命令

    opencli xiaohongshu publish "<正文>" ^
      --title "<标题>" ^
      --images "E:\...\1.png,E:\...\2.png" ^
      --topics "个人成长,DanKoe" ^
      --draft ^
      -f json --window background

注意：

- --draft 不传就是直接发布，默认必须显式传
- --images 逗号分隔，最多 9 张
- --topics 逗号分隔，不带 #
- 正文是 positional 参数，PowerShell 下长文本/引号容易坏；建议用 Node spawnSync 的 argv 数组，或写项目级 adapter
- 图片路径包含逗号时无法用 --images 表达

### 3.2 项目级命令（推荐封装）

    opencli xiaohongshu publish-project dankoe --mode draft -f json

内部顺序：

1. 解析 mapping/copy/title/images/topics（无浏览器）
2. whoami 或页面 URL 检查登录态
3. 调用 xiaohongshu publish 的同一套页面操作
4. 校验成功标记
5. 返回统一 JSON

## 4. 与现有 publishDraft.js 的差异

| 项 | publishDraft.js | opencli 高层 publish |
|---|---|---|
| 输入 | 只传 type | 显式 title/content/images/topics |
| 标题 | 自动从文件名/topic 推导 | 必须显式传 |
| 图片上限 | 17 张 | 9 张 |
| 封面顺序 | 自动把 cover 放第一 | 依赖 --images 顺序 |
| 话题 | 从 hashtag.md 读取并拼到正文 | 通过 --topics 走原生话题选择 |
| 输出 | 控制台文本 | status/detail，可 -f json |
| 模式 | 只存草稿 | --draft 或直接发布 |
| 正文传参 | Node 内部调用，无 shell 引号问题 | positional，长文本需注意转义 |

## 5. 需要先定下来的 6 件事

1. 图片上限：平台 18，现有脚本 17，opencli 9。要保留 17 就必须改 adapter 的 MAX_IMAGES，否则这步只能发 9 张。
2. 默认模式：流水线默认必须是 draft；publish 需要单独开关。
3. 话题策略：正文末尾已有 #话题 时，是保留文本，还是删掉后用 --topics 走原生话题？建议后者。
4. 标题来源：继续用 copy/new + topic/{YYMMDD}.md 的约定，还是让上游直接传 title？
5. 正文传参：用项目级 adapter 读文件，还是 Node wrapper 用 argv 调 opencli？不要用 PowerShell 拼长正文。
6. 幂等：重复执行会生成重复草稿。建议加 --dry-run 和 manifestHash（title+body+images mtime），同 hash 在 10 分钟内直接返回上次结果。
