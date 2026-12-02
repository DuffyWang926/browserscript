# 小红书搜索 + 搜索下拉词：输入/输出契约

适用范围：小红书站内实时搜索，依赖登录态，公开网页抓不到。
探测时间：2026-10-18。opencli 版本：1.8.8。

## 0. 这一步包含三个动作

1. 搜索下拉词（输入前缀，拿实时建议词）
2. 搜索笔记（输入关键词，拿结果列表和真实排序）
3. 相关搜索（结果页的「大家都在搜」，可选）

三者共用同一个浏览器 session 和登录态。

## 1. 搜索下拉词

### 1.1 输入

| 字段 | 必填 | 说明 |
|---|---|---|
| query | 是 | 输入前缀，如「知识库」 |
| limit | 否 | 默认 10，最多 10 |
| session | 否 | opencli session 名，默认 xhs-search |
| waitMs | 否 | 等待下拉出现的毫秒数，默认 1500 |

建议新增命令（当前 opencli 没有，需要写 adapter）：

    opencli xiaohongshu suggest "知识库" --limit 10 -f json

页面入口：

    https://www.xiaohongshu.com/search_result?keyword=<urlencoded-query>&source=web_search_result_notes

操作顺序：

1. 打开搜索页，确认已登录（不是登录墙）
2. 聚焦 input#search-input.search-input（placeholder「搜索小红书」）
3. 全选并清空，输入 query（必须触发 input 事件；仅预填不会出下拉）
4. 等待 .sug-box .sug-wrapper > .sug-item 出现
5. 按下拉 DOM 顺序读取 .sug-item
6. 关闭或复用 session

### 1.2 输出

    {
      "ok": true,
      "query": "知识库管理",
      "source": "search_box_dropdown",
      "captured_at": "2026-10-18T15:30:00+08:00",
      "suggestions": [
        { "rank": 1, "text": "知识库管理系统" },
        { "rank": 2, "text": "知识库管理软件" },
        { "rank": 3, "text": "知识库管理skill" },
        { "rank": 4, "text": "企业知识库管理" },
        { "rank": 5, "text": "知识库管理工具" },
        { "rank": 6, "text": "知识库管理后台" },
        { "rank": 7, "text": "知识库管理岗位" },
        { "rank": 8, "text": "管理知识库" },
        { "rank": 9, "text": "ima.copilot如何管理知识库" },
        { "rank": 10, "text": "商业管理知识库｜李航" }
      ],
      "count": 10,
      "url": "https://www.xiaohongshu.com/search_result?keyword=..."
    }

字段说明：

- rank：下拉里的真实顺序，1 开始；不要按字母或长度重排
- text：把 .sug-item 的 innerText 去掉所有空白后的结果；XHS 把每个字拆成 span，直接取 textContent 会带空格
- count：实际拿到的条数，可能小于 limit
- source：固定 search_box_dropdown

空结果也要成功返回：

    {
      "ok": true,
      "query": "asdfghjkl",
      "suggestions": [],
      "count": 0,
      "reason": "no_suggestions"
    }

失败：

    {
      "ok": false,
      "stage": "open | auth | focus | type | wait | extract",
      "error": { "code": "AUTH_REQUIRED | RATE_LIMITED | TIMEOUT | UI_CHANGED", "message": "可读错误" }
    }

### 1.3 DOM 证据

- 输入框：input#search-input.search-input
- 下拉容器：.sug-box .sug-wrapper
- 单条建议：.sug-wrapper > .sug-item
- 实测条数：10
- 每条建议内部是逐字 span，例如「知」「识」「库」；innerText 会带空格，需要 normalize

## 2. 搜索笔记

### 2.1 输入

| 字段 | 必填 | 说明 |
|---|---|---|
| query | 是 | 搜索关键词 |
| limit | 否 | 1–100，默认 20 |
| sort | 否 | comprehensive（综合）/ latest（最新）/ most-liked（最多点赞）/ most-commented（最多评论）/ most-collected（最多收藏） |
| note-type | 否 | all / video / image |
| publish-time | 否 | anytime / day / week / half-year |
| scope | 否 | all / seen / unseen / following |
| location | 否 | all / same-city / nearby |

等价命令：

    opencli xiaohongshu search "知识库" --limit 20 --sort comprehensive --note-type all --publish-time anytime --scope all --location all -f json

页面入口：

    https://www.xiaohongshu.com/search_result?keyword=<urlencoded-query>&source=web_search_result_notes

### 2.2 输出

opencli 当前列：rank、title、author、likes、published_at、url。
建议包装成：

    {
      "ok": true,
      "query": "知识库",
      "filters": {
        "sort": "comprehensive",
        "note_type": "all",
        "publish_time": "anytime",
        "scope": "all",
        "location": "all"
      },
      "captured_at": "2026-10-18T15:30:00+08:00",
      "count": 20,
      "results": [
        {
          "rank": 1,
          "note_id": "6a523217000000002100b841",
          "title": "🔥【知识库】如何在1小时内完全吃透一个行业",
          "author": "郑茜茜(xi)",
          "author_url": "https://www.xiaohongshu.com/user/profile/...",
          "likes": "2.9万",
          "likes_num": 29000,
          "published_at": "2026-07-11",
          "url": "https://www.xiaohongshu.com/search_result/6a523217000000002100b841?xsec_token=..."
        }
      ],
      "url": "https://www.xiaohongshu.com/search_result?keyword=..."
    }

字段说明：

- rank：当前筛选条件下的真实展示顺序，1 开始
- note_id：从 URL 提取的 24 位十六进制
- url：优先保留带 xsec_token 的 search_result 链接；没有才回退 explore
- author_url：作者主页链接，可能带 xsec_token
- likes：页面原始文本，可能是「2.9万」「866」
- likes_num：可选，把「万」换算成数字；不要把估算值当精确值
- published_at：由 note_id 前 8 位时间戳推算，精确到日，属于近似值
- filters：必须回显，否则下游不知道排序依据

空结果：

    {
      "ok": true,
      "query": "...",
      "results": [],
      "count": 0,
      "reason": "no_results"
    }

注意：opencli 当前对空结果会抛 EmptyResultError 并以非 0 退出；包装层可以把它映射成上面的成功空结果。

### 2.3 结果卡片 DOM 证据

- 卡片：section.note-item
- 标题：.title / .note-title / a.title
- 作者：.author .name / .author-name / .nick-name
- 点赞：.count / .like-count
- 详情链接：a.cover.mask（优先，带 xsec_token），其次 a[href*="/search_result/"]，再回退 a[href*="/explore/"]
- 作者链接：a.author / a[href*="/user/profile/"]
- 卡片可能同时有 explore 和 search_result 两个链接；必须优先 search_result，否则丢 xsec_token

## 3. 相关搜索（可选）

搜索结果页会有「大家都在搜」。它适合做选题扩展，不是搜索下拉词。

### 3.1 输入

同一次搜索的 query；不需要额外参数。

### 3.2 输出

    {
      "ok": true,
      "query": "知识库",
      "source": "search_results_related",
      "related_terms": [
        { "rank": 1, "text": "豆包个人知识库" },
        { "rank": 2, "text": "rag知识库构建" },
        { "rank": 3, "text": "健身知识库" },
        { "rank": 4, "text": "知识库变现" }
      ],
      "count": 4
    }

DOM：

- 容器：.query-note-wrapper
- 单条：.query-note-item
- 文本：.item-text
- 页面可能有两处「大家都在搜」，按 DOM 顺序去重

## 4. 会话与登录态

- 三个动作共用一个 opencli session，避免重复登录和重复打开 tab
- 默认 --window background
- 默认 --site-session ephemeral；调试时用 persistent
- 连续采集多个 query 时用 --keep-tab true；结束后 close
- 登录检查：页面出现「登录后查看搜索结果」或 #login-btn 就是未登录
- 风控检查：页面出现「请求太频繁 / 访问频次异常 / 安全限制」就停止，不要连续重试

## 5. 失败模式

| 现象 | 判定 | 处理 |
|---|---|---|
| 登录墙 | AUTH_REQUIRED | 停止，提示先登录 |
| 请求太频繁/访问频次异常 | RATE_LIMITED | 停止，间隔后重试 |
| 筛选面板选项不唯一 | FILTER_UI_CHANGED | 跳过筛选或修 selector；不要盲点 |
| 下拉不出现 | TIMEOUT/UI_CHANGED | 重新聚焦并输入一次；仍失败则返回空 |
| 瀑布流折叠 | RENDER_COLLAPSED | 换新 tab 重试一次 |
| 没有任何卡片 | NO_RESULTS | 返回空结果，不当作异常 |

## 6. 当前环境实测

- 搜索下拉词：可用。按上述 DOM 能稳定拿到 10 条，顺序就是页面顺序。
- 搜索笔记：opencli xiaohongshu search 当前失败，报错：

    Xiaohongshu search filter layout did not match the expected visible panel (ambiguous_option)

  连续两次（知识库、Dan Koe）都一样。说明筛选面板解析和当前页面布局不匹配，不是关键词问题。
  如果这步要用，建议做 search-lite：不点筛选，直接读默认结果；或者修 filter 选项的唯一定位。

## 7. 与选题流程的衔接

- 下拉词 → 需求侧信号：读者正在搜什么、平台把哪些词排前面
- 搜索结果 → 平台侧信号：高互动标题、封面、结构、评论区入口
- 相关搜索 → 选题扩展：同主题的长尾词
- 三者输出都带 captured_at 和 rank，方便后面复盘「当时的真实排序」
