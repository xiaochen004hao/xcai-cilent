# XCAI 群聊机器人（GLM-5.4 + KukeChat，云端可部署）

从 Gandi3 项目「【BOT】XCAI」移植而来：

- **AI 服务**：只用 chatglm.cn 的 **GLM-5.4**（默认快速思考），其它后端已删除
- **群聊通道**：KukeChat Bot API（`Authorization: Bot <Key>` 调 REST + WebSocket 收事件）
- **运行形态**：Node.js 长驻进程，带时间戳分级日志，本地/云端同一份代码

## 1. 准备两个凭据

### (a) GLM 登录凭证

在已登录 https://chatglm.cn 的页面控制台执行：

```js
copy((document.cookie.match(/chatglm_refresh_token=([^;]+)/)||[])[1] || localStorage.getItem('chatglm_refresh_token'))
```

### (b) KukeChat 机器人 Key

用你的普通用户登录 KukeChat，调用 `POST /bots` 创建机器人（响应只显示一次完整 Key），或 `POST /bots/{id}/rotate-key` 重置。Key 形如 `BOT_xxx`。

> Key 只会在创建/重置时显示一次。不要写进公开仓库、网页或客户端包。

## 2. 本地运行

```powershell
cd "C:\Users\asus\WorkBuddy\2026-12-12-15-31-19\xcai-js"
npm install
copy .env.example .env
# 编辑 .env，填两行：
#   CHATGLM_REFRESH_TOKEN=...
#   XCAI_BOT_KEY=...
node src/cli.js
```

`.env` 会被自动读取（`src/config.js` 里的极简加载器，不覆盖真实环境变量，已加入 `.gitignore`）。以后不用再每次手写环境变量，也可以直接用系统环境变量或云端平台的变量注入，两者优先级更高。

> `.env.example` 里按 **必填 / 模型与思考 / 联网 / 行为 / 通道 / 日志与状态 / 稳定性 / 时区** 八组列了全部可配项和默认值；
> 仓库里的 `.env` 也带了完整中文注释（改完重启生效，行内 `#` 注释会被忽略）。

启动后日志类似：

```
[20:20:01] INFO  XCAI ════════ XCAI Bot 启动 ════════
[20:20:01] INFO  XCAI AI 服务   : chatglm.cn  glm-5.4 / 思考 deep
[20:20:01] INFO  XCAI 联网搜索  : GLM 自带联网（is_networking）
[20:20:01] INFO  XCAI 消息合批  : 400ms 窗口（文字+图片并成一轮）
[20:20:01] INFO  XCAI 状态文件  : …/.state/state.json
[20:20:01] INFO  XCAI 机器人身份 : XCAI (#1) · 已安装 3 个会话
[20:20:01] INFO  XCAI/Kuke WebSocket 已连接
[20:20:15] INFO  XCAI/Kuke 收到消息 群2248 · 小明(#9) · msg#1534211 · text · @XCAI 现在几点
[20:20:15] INFO  XCAI/群2248 群 2248 ⇄ GLM 6b1d3033… · 模型 glm-5.4 · 思考 fast
[20:20:15] INFO  XCAI/群2248 → 提交 1 条（真人 1 / 回声 0） 12 字 · 思考 fast · 小明：@XCAI 现在几点
[20:20:15] INFO  XCAI/群2248 ⚙ 工具 getTime
[20:20:15] INFO  XCAI/群2248 ⚙ 结果 getTime 3ms · 2026-12-12T20:20:15.910
[20:20:16] INFO  XCAI/群2248 ✓ 发出 14 字 · 现在 20:20
```

**不想连真实群聊？本地模拟：**

```powershell
node src/cli.js --demo                            # 交互式（.env 里已有 token）
node src/cli.js --demo "小明：@XCAI 你好"          # 一句话
```

## 3. 云端部署

> 详细步骤（含逐项截图级说明、免费额度、休眠/状态丢失注意事项）见 **[DEPLOY.md](DEPLOY.md)**。

**两种形态，先选一**：

| 形态 | 适用 | 说明 |
|---|---|---|
| **长连接（推荐）** | VPS / Docker / Railway / Render / Fly | WebSocket 实时收消息，功能 100%（按钮回调、限流冷却、宣传时序都是为它设计的）。`Dockerfile` 已备好：`docker build -t xcai . && docker run -d --env-file .env -v xcai-state:/data xcai` |
| **轮询（Vercel）** | 只有 Vercel 能用时的备选 | Serverless 撑不起 WebSocket，`GET /api/poll` 每次触发用 REST 把各会话新消息拉回来处理。限制：① 定时触发——Hobby 免费版的 cron 粒度是"天"（`vercel.json` 已配每分钟，Pro 直接生效；Hobby 请用 cron-job.org 等外部定时器每分钟打一次）；② `.state` 存 `/tmp` 是临时的，冷启动后 GLM 会话 id 重开（记忆从头）、私聊宣传会重发一次，想要记忆挂 Vercel KV/Upstash 后把 `XCAI_STATE_DIR` 指过去；③ 触发间隔内的新消息靠 `lastIds` 断点续拉，不丢。端点可选 `XCAI_POLL_KEY` 防止被人乱刷（带 `?key=` 或 `x-poll-key` 头） |

**Vercel 步骤**：GitHub 仓库导入 Vercel → 环境变量里配 `XCAI_BOT_KEY`（必填）、`CHATGLM_REFRESH_TOKEN`（必填）、其余可选项同 `.env.example` → 部署后确认 `/api/poll` 能返回 `{"ok":true,...}` → 接定时触发。

环境变量（大小写敏感）：

| 变量 | 必填 | 说明 |
|---|---|---|
| `CHATGLM_REFRESH_TOKEN` | 是（或 `CHATGLM_COOKIE_STRING`） | GLM 登录凭证 |
| `XCAI_BOT_KEY` | 是 | KukeChat 机器人 Key（也认 `KUKE_BOT_KEY`） |
| `XCAI_MODEL` | 否 | 默认 `glm-5.4` |
| `XCAI_THINKING` | 否 | `fast`（快速）/ `deep`（深度，**默认**）/ `max`（极致）。对应请求字段 `chat_mode` = `""` / `"thinking"` / `"deep_thinking"`，`reasoning_effort` 恒为 high |
| `XCAI_LOG_LEVEL` | 否 | `debug` / `info`（默认）/ `warn` / `error` |
| `XCAI_BATCH_MS` | 否 | 同一波消息的合并窗口，默认 400ms。Kuke 把「一句话 + 一张图」拆成两条事件同时到，靠这个窗口攒成一轮（0=关闭） |
| `XCAI_RATE_LIMIT_COOLDOWN_MS` | 否 | chatglm 限流（429/10061）后的冷却，默认 60000ms。期间不打接口，消息攒着，冷却结束整批补回 |
| `XCAI_MULTI_MSG_DELAY_MS` | 否 | 一条回复用 `<msg/>` 拆出的多条气泡之间的发送间隔，默认 300ms（0=立刻连发） |
| `XCAI_ALLOW_DONE` | 否 | 是否让模型用 `<done/>` 提前结束这一轮（跳过回声），**默认 false**：实测模型几乎每句都加，收尾节奏归框架管 |
| `XCAI_BOT_CARD` | 否 | 私聊宣传开头的**机器人市场分享卡片**（JSON）。默认不配 = 运行时从 `getMe()` 自动生成（bot_id/名字/头像/简介），走消息 metadata，普通 bot Key 就能发，对齐 Gandi3 原版 |
| `XCAI_TEST_GROUP_CARD` | 否 | 私聊宣传结尾的**测试群邀请卡片**（JSON）。默认用 Gandi3 积木里写死的 XCAI TEST 群（2248 + 固定邀请链接），零配置可用；要换群/换邀请才配 |
| `XCAI_KUKE_API_BASE` | 否 | 默认 `https://chat-api.kuke.ink/api/v1` |
| `XCAI_KUKE_WS_URL` | 否 | 默认 `wss://chat-api.kuke.ink/bot/ws` |
| `XCAI_STATE_DIR` | 否 | 状态文件目录（默认项目内 `.state/`，内含各群的 GLM 会话 id，重启后自动续接） |
| `XCAI_NETWORKING` | 否 | **GLM 自带联网**（`meta_data.is_networking`），默认开启；设 `false` 关闭（关了就真的不能查实时信息） |
| `XCAI_TIMEZONE` | 否 | 默认 `Asia/Shanghai`（`getTime` 工具与时间展示用） |
| `XCAI_ECHO_LIMIT` | 否 | 自主续发的连续条数上限，默认 6（可设 100 之类，但建议配合窗口） |
| `XCAI_ECHO_WINDOW_MS` | 否 | 一条续发链路最长持续时间，默认 300000ms（0=不限） |
| `XCAI_GUARD_COOLDOWN_MS` | 否 | 安全拦截兜底的冷却时间，默认 30000ms（0=不冷却） |
| `XCAI_GUARD_REWRITE` | 否 | 是否先让模型自己重说一遍（默认 true；`false` 直接用兜底话术） |
| `XCAI_PERSIST_CREDENTIALS` | 否 | 是否保存轮换后的 refresh_token，**默认 true**（见下方「凭证轮换」） |
| `XCAI_FALLBACK_BASE` / `XCAI_FALLBACK_KEY` / `XCAI_FALLBACK_MODELS` | 否 | 主对话限流降级的**任意 OpenAI 兼容服务商**（裸 Bearer）。实测：Z.AI 开放平台（`https://api.z.ai/api/paas/v4` + `glm-4.7-flash` 免费模型）、DeepSeek（`https://api.deepseek.com` + `deepseek-chat`）、豆包/火山方舟（`https://ark.cn-beijing.volces.com/api/v3` + `ep-xxxx`）。配了以后主对话撞 429/10061 自动降级顶一轮，群里无感知；不配则走冷却等待 |
| `ZAI_API_KEY` / `XCAI_ZAI_BASE` / `XCAI_ZAI_MODEL` | 否 | **Z.AI 开放平台（GLM-4.7-Flash 免费模型）**：key 在 z.ai 创建（也认 `XCAI_ZAI_API_KEY`），base 默认 `https://api.z.ai/api/paas/v4`，模型默认 `glm-4.7-flash`。配了自动作为降级通道（主模型限流时顶上）；也可在控制台手动为某群选择「Z.AI · glm-4.7-flash（免费）」，或设 `XCAI_MAIN_PROVIDER=zai` 当全局主模型 |
| `XCAI_ZAI_TIMEOUT` | 否 | Z.AI 请求超时毫秒，默认 60000 |
| `HY4_API_KEY` / `XCAI_HY4_BASE` / `XCAI_HY4_MODEL` | 否 | **AMD GPU Cloud（Hy4-flash）**：key 在 developer.amd.com.cn 创建（也认 `XCAI_HY4_API_KEY`），base 默认 `https://developer.amd.com.cn/radeon/api/v1`，模型默认 `Hy4-flash`（支持视觉/思考）。配了自动作为降级通道；也可在控制台手动为某群选择「AMD · Hy4-flash」，或设 `XCAI_MAIN_PROVIDER=hy4` 当全局主模型 |
| `XCAI_HY4_TIMEOUT` | 否 | Hy4 请求超时毫秒，默认 60000 |
| `XCAI_FALLBACK_TIMEOUT` | 否 | 降级请求超时毫秒，默认 20000 |
| `XCAI_FALLBACK_PROVIDER` | 否 | 备用通道顺序：留空=自动（OpenAI 兼容 → Z.AI → Hy4 → 千问国内版 → 元宝）；可填 `openai` / `zai` / `hy4` / `qianwen-web` / `yuanbao-web` 及逗号组合；主模型是某家时自动跳过该家 |
| `XCAI_MAIN_PROVIDER` | 否 | **主模型提供方**：`chatglm`（默认，GLM-5.4 网页协议）、`qianwen-web`（千问国内版，`npm run qianwen:login`）、`yuanbao-web`（腾讯元宝 DeepSeek 思考模式，`npm run yuanbao:login`）、`zai`（Z.AI 开放平台 API，GLM-4.7-Flash 免费模型，需 `ZAI_API_KEY`）、`hy4`（AMD GPU Cloud，Hy4-flash，需 `HY4_API_KEY`）；改完重启生效 |
| `XCAI_YUANBAO_*` | 否 | 元宝凭证与模型：`XCAI_YUANBAO_SESSION_FILE`（默认 `.state/yuanbao-session.json`，启动自动加载）、`XCAI_YUANBAO_COOKIE`、`XCAI_YUANBAO_HEADERS`（签名头 JSON）、`XCAI_YUANBAO_CHAT_MODEL_ID`（默认 `deep_seek`，只要思考模式）、`XCAI_YUANBAO_AGENT_ID` / `PROJECT_ID` / `BASE` / `TIMEOUT` |
| `XCAI_CONSOLE_PORT` | 否 | 本地运行期控制台端口（默认 0=关闭；`.env` 里已设 7788，`XCAI_CONSOLE=1` 也可开启） |
| `XCAI_CONSOLE_HOST` | 否 | 控制台监听地址，默认 `127.0.0.1`；要让云端同步连进来才设 `0.0.0.0`（配合隧道/反代） |
| `XCAI_CONSOLE_PASSWORD` | 否 | 控制台登录密码；不配则每次启动随机生成并打印在日志 |
| `XCAI_STATE_SYNC_URL` / `XCAI_STATE_SYNC_TOKEN` | 否 | 本地↔云端 state 同步（云端指向本机控制台 `/api/state/sync`，两端同一个 token） |
| `XCAI_STATE_SYNC_INTERVAL_MS` | 否 | 自动同步检查间隔，默认 60000（GitHub 模式每轮都拉取检查；HTTP 模式有变更才推） |
| `XCAI_STATE_GH_TOKEN` | 否 | **GitHub 私密 Gist 同步**（推荐，不暴露本机）：GitHub token，只需 Gist 读写权限 |
| `XCAI_STATE_GH_GIST` | 否 | Gist id；首次留空会自动创建私密 Gist 并把 id 打在日志里（之后两端都填这个 id） |
| `XCAI_STATE_GH_FILE` | 否 | Gist 里的文件名，默认 `xcai-state.json` |
| `XCAI_STATE_GH_API` | 否 | API 地址，默认 `https://api.github.com`（仅测试/代理用） |

启动：

```bash
npm install --omit=dev
node src/cli.js
```

程序是**主动外连** WebSocket（`wss://chat-api.kuke.ink/bot/ws?key=<Key>`），不需要公网 IP、不需要入站端口、不需要反代——放在普通容器/VPS 里直接跑即可。断线自动重连，25 秒 ping 保活；收到 SIGINT/SIGTERM 优雅退出。

凭证轮换后的新 refresh_token 默认**落盘**到 `.state/credentials.json`（`XCAI_PERSIST_CREDENTIALS=true`），重启优先用它；无持久卷的容器设为 `false`，但那样每次启动都要保证 `.env` 里是尚未被轮换过的最新 token。详见下方「凭证轮换」。

### 部署前自检

```powershell
$env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
node tools/selftest-glm.mjs        # 验证 refresh / GLM-5.4 对话 / 多轮上下文 / Pyodide 工具
node tools/diagnose-glm.mjs        # 只验证 refresh 签名（排障用）
node tools/capture-stream.mjs      # 逐帧打印流式结构（排查回复重复/思考丢失）
node tools/probe-context.mjs       # 验证多轮上下文是否真的续接（6 次调用）
```

三个脚本都不会打印 token 内容。

> **上下文说明**：实测只要 `conversation_id` 正确，GLM 侧就会维持多轮上下文，**不需要**每轮重发历史（`probe-context.mjs` 已用「记住 42 → 回问 42」验证 A/B/C 三变体全部通过）。注意「刚才我问了什么」这类**元提问**模型可能敷衍答“对话刚开始”，那是模型行为，不代表上下文丢失。若某天服务端不再续接，可给 `Conversation.send` 传 `options.history`（`[{role:'user'|'assistant', text}]`）作为兜底。

> **流式聚合说明**：chatglm 实测会把同一段全文回显多次（重复的 `finish` 帧，或用不同 `id` 再发一遍）。`src/chatglm/sse.js` 的聚合是幂等的——重复全文只取一份、`finish` 只覆盖对应 type、`think` 段不被只含 `text` 的收尾帧清掉。若回复出现重复，先跑 `capture-stream` 看帧结构。

> **签名说明**：chatglm.cn 的 `X-Timestamp` 不是裸毫秒值，而是前端 `bG()` 处理过的——把倒数第二位替换成 `(各位数字之和 − 倒数第二位) % 10` 的校验码，`X-Sign = md5(该时间戳-nonce-密钥)`。少了这步会返回 `40012 bad request`。`src/chatglm/utils.js` 的 `nowMs()` 已实现，`test/glm-sign.test.mjs` 锁定该行为。

> **KukeChat 客户端证明头（2026-12-12 服务端源码核准）**：`/api/v1` 下所有非 bot-api 请求都要过 `ClientProofMiddleware`——`x-kuke-client` 必须以 `kukechat-web/` 等前缀开头，`x-kuke-proof = sha256("METHOD|相对路径|时间戳毫秒|nonce|KukeChat")`（盐值公开，客户端可自行计算）。bot-api 用 Key 鉴权**不受此限**；本项目只用证明头访问**无需登录的公开接口**（机器人市场详情），不碰任何需要用户登录的接口。`src/kuke.js` 的 `_proofHeaders()` 已实现，`_publicApi` 自动带上。

> **bot-api 能力清单（对照源码逐一核准，23 个端点全部已实现）**：`GET /me`、`GET /conversations`、`GET /users/online`、`GET /users/{id}`、`GET /conversations/{id}`、`GET members`、`GET messages`、`POST messages`（群/私聊/直连三种）、`POST recall`、`PATCH components/{id}`（更新按钮状态）、表情回应的加/删、图片/语音上传、群文件直传+大文件三步上传、禁言、移出成员、入群申请查询与审批。消息正文上限 bot 是 **8000 字**（普通用户 2000）。

> **消息 metadata 元素**：服务端对 metadata 是透传的（只保留 `file`/`gift`/`red_packet`/`group_todo`/`device` 等专用键），`at`/`quote`/`button`/`link`/`share_card`（机器人市场卡片、群邀请卡片）等全靠客户端渲染——所以**普通 bot 消息就能带 share_card 分享卡片，不需要用户 JWT**（Gandi3 原版私聊宣传就是这么发的）。但投票/红包/礼物消息必须走各自的端点创建，不能在 metadata 里夹带。

### 千问国内版网页代理（qianwen-web：Qwen3.8-Flash，对话自动建在 XCAI 分组）

`www.qianwen.com` 的聊天接口在 `chat2.qianwen.com`，用 **SSO Cookie（`tongyi_sso_ticket`，约 10 个月）+ XSRF** 鉴权。实测从 Node 直接请求就能通，通常**不需要浏览器票据/滑块**；只要 Cookie 未失效，部署在 Render 这类无浏览器环境也可用。高频/异常请求仍可能触发阿里云风控（返回 `FAIL_SYS_USER_VALIDATE / RGV587`），此时自动降级到 Z.AI 的 `glm-4.7-flash`（免费模型，需配 `ZAI_API_KEY`）或其它备用通道，稍后自动恢复；持续被拦时在浏览器打开 www.qianwen.com 过一次验证后重跑 `npm run qianwen:login`。

1. Edge 登录 `https://www.qianwen.com` → 打开 `edge://inspect/#remote-debugging` 开启「允许远程调试」并保持该标签页 → 运行 `npm run qianwen:login`，导出 `.state/qianwen-session.json`（cookie / xsrfToken / userId / deviceId，权限 600，启动自动加载）；也可手动填 `XCAI_QIANWEN_COOKIE`、`XCAI_QIANWEN_XSRF_TOKEN`、`XCAI_QIANWEN_USER_ID`、`XCAI_QIANWEN_DEVICE_ID`（`XCAI_QIANWEN_SESSION_FILE` 可改路径）。
2. `.env` 写 `XCAI_MAIN_PROVIDER=qianwen-web` 重启即当主模型；当备用写 `XCAI_FALLBACK_PROVIDER=qianwen-web`；`XCAI_QIANWEN_MODEL` 默认 `tongyi-qwen38-flash-model`（Qwen3.8-Flash，快速模式 `chat_mode=quick`）；新建的千问会话统一放在 `XCAI_QIANWEN_GROUP_ID` 指定的分组（默认就是已建好的「XCAI」分组）。
3. 会话记忆：每个群独立随机 `session_id`，首轮 `scene_param=first_turn`、`parent_req_id=0`，之后用上一轮请求 `req_id` 作 `parent_req_id` 且 `scene_param=continue_chat` 续接；`state.json` 存 `qianwenSessionId` / `qianwenParentReqId` / `aiProvider`，重启续接、切换模型自动新建并回填历史。
   - **看图（多模态）**：群里发图时客户端把下载到的图片编成 data URL，放进 `image/url` 卡片（`messages[0].meta_data.resource_infos[].url`）随文字消息一起发（`mime_type=image/url` 在 `text/plain` 之前），模型能直接看图；无需千问 OSS 上传/签名。实测纯蓝图返回「蓝色」，url 的 `content` 字段留空不影响识别。
   - **千问搜图/图片瀑布流**：回答正文里的 `[(image_waterfall_N)]` 占位符会在 `expandQianwenMedia` 中替换成标准 Markdown 图片 `![标题](url)`（URL 来自同条 SSE `meta_data.multi_load[].content.list[].image_url`），由 bot 出站流程下载→上传 Kuke 后发真图；无对应卡片的占位符直接剔除，不会把原始占位符发到群里。
4. 与 GLM 设置兼容：`XCAI_THINKING`（fast/deep/max，每群独立、模型可用 :[>thinking 调整）、`XCAI_MAIN_PROVIDER` 在 chatglm / qianwen-web 之间切换（自动新建会话并回填历史）、`XCAI_FALLBACK_*` 降级通道都照常生效；控制台会按当前主模型显示「千问国内版 · 模型 Qwen3.8-Flash」或「GLM」。
5. Cookie 失效（401/403 等）时：浏览器重新登录后重跑 `npm run qianwen:login` 即可，**不需要每 30 分钟刷新**；注意不要把导出的 Cookie 提交到 git（`.state/` 已在 .gitignore）。

### Z.AI 开放平台（zai：GLM-4.7-Flash 免费模型，OpenAI 兼容 API）

Z.AI 提供完全免费的 **GLM-4.7-Flash**（纯文本、200K 上下文；接口 `https://api.z.ai/api/paas/v4/chat/completions`，裸 Bearer 鉴权）。

1. 在 [Z.AI API Keys](https://z.ai/manage-apikey/apikey-list) 创建 API Key，写入 `.env` 的 `ZAI_API_KEY`（也认 `XCAI_ZAI_API_KEY`）；模型默认 `glm-4.7-flash`（`XCAI_ZAI_MODEL` 可改），接口地址默认 `https://api.z.ai/api/paas/v4`（`XCAI_ZAI_BASE` 可改）。
2. **降级通道（默认行为）**：配了 `ZAI_API_KEY` 后自动进入备用链——主模型限流/异常时无缝改用 GLM-4.7-Flash 顶一轮（优先级：OpenAI 兼容 → Z.AI → 千问国内版 → 元宝；也可用 `XCAI_FALLBACK_PROVIDER=zai` 指定）。GLM-4.7 默认强制思考，降级请求（非流式）会自动带 `thinking: {type: "disabled"}` 直接拿正文，更快。
3. **手动选择**：控制台「会话 → 每群设置 → 模型」下拉可选「**Z.AI · glm-4.7-flash（免费）**」，只影响该群并落盘 `state.groupSettings`；也可把 `.env` 的 `XCAI_MAIN_PROVIDER` 改成 `zai` 当全局主模型，或 `PATCH /api/sessions/:id/settings` 传 `{provider:"zai", model:"glm-4.7-flash"}`。
4. **行为说明**：接口无状态，上下文由进程内对话历史维护（重启后首轮自动注入最近群聊记录续上，清空会话记忆即重置）；思考档位 `fast` 关闭思考（`thinking.type=disabled`），`deep`/`max` 开启（`enabled`），模型可通过 `:[>thinking` 调整；GLM-4.7-Flash 是纯文本模型，群友发图时只提示模型「看不了图」、不上传图片；自带工具循环（`:[>` 协议）、`<msg/>` 拆泡、回声续发、`<now/>` 等框架特性照常生效。

### AMD GPU Cloud（hy4：Hy4-flash，支持视觉/思考，OpenAI 兼容 API）

AMD GPU Cloud 提供 **Hy4-flash**（输入文本/图片，输出文本；工具/思考参数齐全；接口 `https://developer.amd.com.cn/radeon/api/v1/chat/completions`，裸 Bearer 鉴权；实测 `reasoning_effort` 支持 `none/minimal/low/medium/high/xhigh/max`，`thinking:{type:"disabled"}` 或 `reasoning_effort:"none"` 可关闭思考直接出正文）。

1. 在 [developer.amd.com.cn](https://developer.amd.com.cn) 创建 API Key，写入 `.env` 的 `HY4_API_KEY`（也认 `XCAI_HY4_API_KEY`）；模型默认 `Hy4-flash`（`XCAI_HY4_MODEL` 可改），接口地址默认 `https://developer.amd.com.cn/radeon/api/v1`（`XCAI_HY4_BASE` 可改）。
2. **降级通道**：配了 `HY4_API_KEY` 后自动进入备用链——主模型限流/异常时改用 Hy4-flash 顶一轮（优先级：OpenAI 兼容 → Z.AI → Hy4 → 千问国内版 → 元宝；也可用 `XCAI_FALLBACK_PROVIDER=hy4` 指定）。降级请求（非流式）会自动带 `thinking: {type: "disabled"}` 直接拿正文；若开启思考但思考占满输出预算导致正文为空，会自动关闭思考重试一次。
3. **手动选择**：控制台「会话 → 每群设置 → 模型」下拉可选「**AMD · Hy4-flash**」，只影响该群并落盘 `state.groupSettings`；也可把 `.env` 的 `XCAI_MAIN_PROVIDER` 改成 `hy4` 当全局主模型，或 `PATCH /api/sessions/:id/settings` 传 `{provider:"hy4", model:"Hy4-flash"}`。
4. **行为说明**：接口无状态，上下文由进程内 dialog 维护，并随 state 落盘到 `platformSessions["hy4|Hy4-flash"].dialog`——切走再切回来会恢复之前的对话历史（不再新开对话）；思考档位 `fast` 关闭思考（`thinking.type=disabled`），`deep`/`max` 开启（`enabled`），模型可通过 `:[>thinking` 调整；**支持看图**：群友发图时下载原图并转成 OpenAI `image_url`（data URL）随消息附上（不落盘 base64 到历史）；自带工具循环（`:[>` 协议）、`<msg/>` 拆泡、回声续发、`<now/>` 等框架特性照常生效。

### 腾讯元宝网页代理（yuanbao-web：DeepSeek 思考模式）

`yuanbao.tencent.com` 的对话接口 `POST /api/chat/{conversationId}` 返回 SSE，正文是增量 `data: {"type":"text","msg":"..."}`（思考过程在 `think` / `reasoning` 事件里，解析时剥离，不进群）。**只用 DeepSeek 思考模式**（`chatModelId=deep_seek`，`chatModelExtInfo.agentModeModelSetting.modelId=deep_seek`），不用 Hy4、也不用不思考的 `deep_seek_v3`——不思考时模型容易忽略系统提示词。

1. 鉴权 = 登录 Cookie（`hy_token` / `hy_user` / `_qimei_*`）+ 浏览器 qimei SDK 生成的设备签名头（`X-Uskey` / `X-Timestamp` / `X-Bus-Params-Md5` 等）。这组签名与设备指纹 `_qimei_h38` 绑定、Node 侧难以复现，所以由 `npm run yuanbao:login` 通过 Edge 远程调试端口**被动抓一条浏览器真实发出的 `/api/chat` 请求头快照**（不篡改设备指纹、不调签名 SDK），导出 `.state/yuanbao-session.json`（权限 600，启动自动加载）。默认会自动往输入框填一句短测试消息触发抓包；加 `-- --passive` 则改为手动在页面发一句。
2. `.env` 写 `XCAI_MAIN_PROVIDER=yuanbao-web` 重启即当主模型；也可在控制台的每群设置里单独选「元宝 · DeepSeek思考」。
3. 会话记忆：每个群独立 `conversationId`，每轮把设定 + 历史 + 本轮消息完整拼进 `prompt`，群与群之间不串台；`state.json` 的 `platformSessions` 按提供方|模型分槽保存，切回元宝续接原会话并补记最近群聊。图片以公网直链放进 `multimedia`（Kuke 图床公网可达时模型可看图，否则会诚实说看不到）。
4. 与 GLM 设置兼容：`:[>thinking` 照常可用、按群记档位（DeepSeek 固定思考不改请求，切回 GLM 生效）；主模型被拦（401/23000/21007）自动降级备用链。
5. **签名头时效**：导出的签名头实测十几分钟内可复用，但高频请求或超时会触发风控甚至账号验证/申诉。**不要短时间高频重放**；一旦 401/23000/21007，在浏览器打开 `yuanbao.tencent.com` 完成验证（若跳到账号申诉页需先处理）后重跑 `npm run yuanbao:login`。因为依赖浏览器签名，纯无浏览器的云端环境（如 Render）无法长期无人值守，建议本机运行或定期重新导出。

## 本地运行期控制台（可选，默认 `.env` 已开 7788）

`npm start` 后浏览器打开 **http://127.0.0.1:7788**，输入 `XCAI_CONSOLE_PASSWORD`（`.env` 默认 `xcai-console-2026`，请改掉）。

- **每群设置（控制台）**：会话页选中任意群后可直接改「启用模型」开关、模型（跟随全局 / 千问 Qwen3.8-Flash / Z.AI · glm-4.7-flash 免费模型 / 元宝 DeepSeek思考 / GLM-5.4）、思考强度（fast/deep/max），改动立即生效并落盘 `state.groupSettings`（清空会话记忆也不会丢；`PATCH /api/sessions/:id/settings`）。关闭「启用模型」后该群所有 AI 响应（含进群/系统事件/按钮）全部跳过。
- **会话 / 接管**：看每个群成员角色、模型/会话、限流冷却、待处理队列；看最近消息（含系统事件/待处理）；「暂停接管」= 人工接管（消息只收不发，恢复后一起补处理）；「以机器人身份发送」直接替机器人说话（不触发 AI）；「模拟群友消息」走完整 AI 流程（本地测试不用真号）；可解除限流、清空会话记忆。
- **配置**：热改 `echoLimit / thinking / model / batchMs / 限流退避 / 联网开关 / 备用通道` 等白名单字段，立即对运行中生效；非敏感项写入 `.state/runtime.json`，下次启动继续生效（每群已单独设置的模型/思考优先于全局默认）。
- **实时日志**：SSE 实时看进程日志（可按级别过滤）。
- **State 同步**：导出/导入 `state.json`、手动与云端同步。

### 本地 ↔ 云端（Render）state 同步

Render 免费实例没有持久磁盘，重启/重部署会丢 `.state`（GLM 会话记忆重开、私聊宣传重发）。两种方式，**推荐 GitHub Gist（不用暴露本机）**：

**方式 1：GitHub 私密 Gist（推荐）**
1. GitHub → Settings → Developer settings → Tokens 新建 token（classic 勾 `gist`；fine-grained 开 Gist 读写）；
2. 本机 `.env` 填 `XCAI_STATE_GH_TOKEN=<token>`（`XCAI_STATE_GH_GIST` 可先留空）；
3. 启动一次本机：首次推送会自动创建一个**私密 Gist**，日志里出现 `已创建 GitHub 私密 Gist，id=…`（同时记在 `.state/github-sync.json`）；
4. Render 环境变量加：`XCAI_STATE_GH_TOKEN=<同一 token>`、`XCAI_STATE_GH_GIST=<刚创建的 id>`（本机也把这个 id 填进 `.env`）；
5. 之后两端启动时先 `pull → merge` 再连 WS，每 60s 拉取/有变更推送。控制台「State 同步」里也能点「立即同步」。
   （不用仓库文件而用私密 Gist：不会污染代码仓库，也不会因为提交 state 触发 Render 自动部署。）

**方式 2：本机控制台 HTTP 端点（不想建 token 时）**
1. 本机 `.env` 配 `XCAI_STATE_SYNC_TOKEN=<随机串>`，用 `cloudflared tunnel --url http://127.0.0.1:7788` 暴露控制台（或 `XCAI_CONSOLE_HOST=0.0.0.0` + 反代）；
2. Render 加 `XCAI_STATE_SYNC_URL=https://<隧道地址>/api/state/sync` + 同一个 `XCAI_STATE_SYNC_TOKEN`；
3. 云端启动先拉合并，之后本机有变更时推送。

**合并规则**（幂等）：`welcomed` 并集（发过宣传永不重发）、`lastIds` 取较大值、`groupSettings` 同群取 `updatedAt` 较新、每个群会话取更新时间较新的一份且**两家会话 id 及 `platformSessions`（按 `平台|模型` 存的会话槽）并集保留**——来回切换 GLM/千问或千问不同模型时，切回旧平台/模型会续接它自己的会话并补记最近群聊，不再每次新建。
**重要**：同步只解决「记忆/记录不丢」。**同一时间只能有一个实例在收消息**（两个实例同时连 WS 或轮询会各回一遍）；切换实例前先停掉另一个（Render 控制台可点 Suspend）。

## 4. 行为逻辑

- **群聊会话**：`message.created` → 查 `GET /conversations/{id}` 判断群聊（有标题）→ 建一个 GLM 会话；首轮把系统提示词 + 最近 50 条历史 + 当前消息一次性发给 GLM，之后复用 `conversation_id`，不再重复注入历史。**每条群消息都会交给模型**，说不说由提示词里的沉默规则决定。
- **重启续接**：每个群的 GLM `conversation_id` 存进 `.state/state.json`，重启后自动 `resumeConversation`，不会新开会话；若服务端已删除该会话，会自动改为新建（并重新注入完整设定）。SIGINT/SIGTERM 退出前会再落一次盘。
  **改提示词不再清空记忆**：以前 `promptHash` 一变就丢掉会话；现在照旧续接，只在下一次说话时补发一份 `<设定更新>`（不重发历史，避免上下文翻倍）。云端请务必把 `.state/` 挂成持久卷，否则容器重建后 id 还是会丢。
- **群信息入上下文**：每个进程第一次说话前，会调 `GET /bot-api/conversations/{id}` 取群名、简介、公告、人数、慢速模式、进群方式，作为 `<群信息>` 注入一次，模型知道自己在哪个群、这里有什么规矩。
- **新入群**：`bot.installed` → 只发一条 `<系统事件>XCAI 被拉进了群聊「xxx」</系统事件>` 事实，怎么打招呼由提示词里的 `<system_event>` 规则决定（不是代码里写死的欢迎语）。
- **个人/私聊**：查询到的会话无标题或 `is_direct:true` → **只发宣传，不创建 GLM 会话**。文案在 `assets/宣传.txt`（改文案不用动代码），**每个会话一生只发一次**：内存 Set + `state.welcomed` 落盘双重去重，重启也不会重发。宣传节奏对齐 Gandi3 原版三段式：**开头**机器人市场分享卡片单独一条（`metadata.share_card type=bot`，bot_id/头像/简介/评分从 `getMe()` + 市场公开接口取真实值，普通 bot 消息就能带、**不需要用户 JWT**）→ **中间**宣传文案 → **最后**测试群邀请卡片（`type=group`，默认 Gandi3 积木里写死的 XCAI TEST 群 2248 + 固定邀请链接；`XCAI_TEST_GROUP_CARD` 可换）。发送失败只记日志，不影响主文案。
- **工具循环**：GLM 回复按 `:[>` 切分 → 前置正文先发 → **一条回复里连续写的多个工具按序全部执行**（如一次 4 个 `:[>sendImage` 发 4 张图，结果合并成一份回填再续问）→ 再问，最多 8 轮。工具全集：`getTime`、`getOnlineUsers`、`groupInfo`、`members`、`history`、`thinking`、`runPython`、`react`、`sendImage`（详见下方「工具全集」）。
  @ 规则：裸 `<at/>` 只 @ 当前说话人；按名单 @ 具体的人写 `<at id="643"/>`；@ 全体用 `<at_all/>`（渲染成「@全体成员」，服务端存成 `@全体`）。**多个 @ 写在同一行会被客户端粘成一串**（服务端存的是带空格的 `@a @b`，客户端渲染时把 mention 两边的空白吃掉了，插空格/插 `\n` 都无效），所以「一个个分别 @」由 `_splitMentions()` 拆成**多条消息**、一条一个人；名单已排除机器人自己。
- **SILENCE**：模型明确输出 `【SILENCE】` 时不发送（这是它自己判断的“不该开口”）。
- **安全拦截兜底**：如果回复是**空的**、或被 chatglm 平台安全策略换成了“非常抱歉 / 我无法提供 / 作为一个 AI”这类模板道歉，程序不会装死——先把这个事实告诉模型让它用自己的话重说一遍（拒绝、打岔、调侃都行），仍不行就用 `assets/兜底回复.txt` 里的一句真人话带过。同会话有冷却（`XCAI_GUARD_COOLDOWN_MS`，默认 30s）避免刷屏。
- **限流不装死、也不丢消息**：chatglm 返回 429/10061 时——① 这一批消息**原样收回队列**，不是丢掉；② 只有收回的**有真人消息**时才在群里说一句真人口吻的话（`assets/限流提示.txt` 随机，冷却内只发一次，不暴露"接口/限流"，**开头带 `⏳` 标识**与正常回复区分）；③ 按 `XCAI_RATE_LIMIT_COOLDOWN_MS`（默认 60s）冷却，期间新消息继续排队，不狂打接口；④ 收回的如果全是自己的回声续发，**静默冷却且只等 8s**（真人不会为自己的后半句向群里道歉，第二句气泡也不用迟到一分钟）；⑤ 恢复后的第一轮会把 `<断线补记>` 一起喂给模型：告诉它"这段时间你有 N 条消息没看、你在群里说过『…』"，再把积压消息按顺序附上，所以上下文不会断。入群招呼被限流也会自动重试。
- **限流降级（无缝，群友无感知）**：配了 `XCAI_FALLBACK_*` 后，撞 429 的当轮**不再冷却等待**，直接改调备用 OpenAI 兼容服务商把回复说出来。降级请求带全量上下文（完整系统提示词 + 最近 20 条群聊记录 + 当前消息），因为备用模型没有会话记忆。**防失忆**：降级轮次的问答记进 `<降级补记>`，主模型恢复后的下一轮自动并入上下文，接得上降级期间的话头。兜底链完整：降级也失败（Key 无效自动熔断 10 分钟 / 备用通道也限流）→ 抛回原错误 → 走原有冷却流程，消息照样不丢。图片轮降级只带文字（chatglm 的 file_id 图片在备用平台不可用）。
- **交互按钮（message.interaction）**：模型可以在回复里写普通 HTML 风格标签 `<button action="input" value="…">标签</button>`（群友点了等于替他向你发一句话）、`<link href="…">标签</link>`（打开链接）——服务端 `parse_element_message` 会把 message 字段里的内联标签解析成 elements（最多 50 个）。群友点了按钮，服务端推 `message.interaction` 事件，机器人把「谁点了哪个按钮、携带什么值」包装成 `<系统事件>` 交给模型自然回应。
- **表情回应（react 工具）**：`:[>react消息ID 表情` 走 bot-api 的表情回应端点（加/取消同一端点），消息 ID 从 `history` 工具拿。
- **发网络图片（sendImage 工具）**：服务端要求消息里的图片 url 必须是本站上传的，所以工具先把外站直链下载→走 bot 图片上传接口→发正规图片消息（`type:image`），≤8MB。
- **入群/邀请**：`bot.installed` / `bot.install` / `bot.added` / `bot.installation.created` / `group.bot.*` 都按"机器人被装进会话"处理（不同版本叫法不同）；事件里没带 `conversation_id` 会告警并打出 payload；群名优先取事件里的，取不到再查接口；其它没处理的事件类型也会打日志，不再静默吞掉。
- **真实时间占位符 `<now/>`**：模型不知道现在几点、又爱"自己加秒编后面的时间"（被群友抓过 21:07 vs 真实 20:51）。
  现在它在正文里写 `<now/>`，程序在**每条气泡真正发出的那一毫秒**替换成真实时间——`<now/>` 全格式、`<now time/>` 时:分:秒、
  `<now date/>` 日期、`<now weekday/>` 星期几。"说三次、每次报当前时间"＝ `现在是 <now/><msg 1000/>现在是 <now/><msg 1000/>现在是 <now/>`，
  **一次请求、三条真时间**。框架还有侦测：气泡里出现裸 `HH:MM(:SS)` 而没用 `<now/>` 时打 `疑似编造时间（该用 <now/>）`。
  `:[>getTime` 只留给"算时间差/推算"这类需要基准值的场景。
- **工具全集（全部 bot-api 能力，无需用户登录）**：`getTime`、`getOnlineUsers`、`groupInfo`、`members`（成员名单 + 按 id @）、`history`（翻最近群聊记录，走 `before_id` 分页）、`thinking`（自调思考档）、`runPython`（Pyodide 沙箱）、`react`（给消息点/取消表情回应）、`sendImage`（下载网络图片→上传→发正规图片消息）、`files`（按文件名搜当前群文件，走 bot-api）。
- **社区工具（需可选用户令牌 `XCAI_KUKE_USER_TOKEN`）**：`teamup`（GameJam 组队中心搜队友/项目）、`square`（动态广场热门/话题帖子）、`ccw`（用户公开资料，含 CCW 号/粉丝/作品数）。这些是 `/api/v1` 用户接口，Bot Key 无权访问；客户端按服务端 `request_guard.py` 自动带客户端证明头（`sha256(METHOD|path|ts|nonce|KukeChat)`），没配令牌时工具会给可读提示，不影响其它功能。
- **入站消息全字段**：`MessageRead` 的 `sender_title`（头衔）、`sender_level`（等级）、`reactions`（表情回应 👍×3）、`featured`（精华）、`recalled_at`（已撤回）、`voice_transcript`（语音转写）都会转成模型能读的标记。
- **气泡带节奏**：分隔符可以写时间——`<msg 1000/>` ＝ 等 1 秒再发下一条（毫秒）。「先说你好，一秒后说哈哈哈，三秒后说再见」就是
  `你好<msg 1000/>哈哈哈<msg 3000/>再见`，**一次请求**把节奏排完，不用一轮一轮回头问模型。限制：单条最长 30s、一轮总等待最长 120s、最多 12 条，
  越界会夹到上限并打 `气泡总等待超过 …` 警告。
- **一次回复连发多条（省请求）**：模型把要连发的几条写在同一条回复里、用 `<msg/>` 隔开，`splitBubbles()` 逐条发成独立气泡——群友看到 N 条消息，但只花 **1 次请求**。以前是一条一条等回声，每句都要一次来回，很容易撞限流。`<msg/>` 本身不会发到群里；气泡之间默认停 300ms（`XCAI_MULTI_MSG_DELAY_MS`）像真人打字。**回声照旧**：N 条全部发完后，只用一条回声（多条之间用换行）回灌给模型，由它决定还要不要再说一轮。
  **但 `<done/>` 默认禁用**（`XCAI_ALLOW_DONE=false`）：实测模型几乎每句都加，等于把回声接力架空——收尾节奏归框架管（回声、护栏、SILENCE 判断都由代码主导）。提示词里的 `<done/>` 教段也已删除；确要开启时才恢复"结尾标 `<done/>` 结束链路 + `？/…/：` 结尾照样续接"的保险逻辑。
- **思考档位映射**（THINKING_LEVELS）：fast→chat_mode 空串、deep→"thinking"、max→"deep_thinking"，reasoning_effort 恒为 high（2026-12-12 网页端三档抓包逐字段对比）。默认档位 deep（深度），兼顾质量与速度、比极致省限流。
- **思考强度自调**：模型可用 `:[>thinkingfast` / `:[>thinkingdeep` / `:[>thinkingmax` 调整**自己下一轮**的思考强度（用户说"仔细想想"就调 deep/max，嫌慢就回 fast）。隔离规则：① 只改本群后端（每个群一份 config 副本），不影响其它群和全局默认；② 按群落盘 `state.sessions[id].thinking`，重启恢复；③ 工具结果只回给模型，推理过程（think 段）从不进入出站文本，群友看不到调用与档位。千问 Qwen3.8-Flash 不区分档位：工具照常可用并保存档位，但不改变千问请求内容（状态块固定「千问自动思考」），切回 GLM 时立即按保存的档位生效。
- **日志**：所有会话内日志自动带 `群<id>` 标签（`XCAI/群2248`），群 ⇄ GLM 会话 id 在首次加载时打印映射（`群 2248 ⇄ GLM 6b1d3033…`）；每条消息有 `→ 提交 N 条 / 字数 / 思考档位`、`← GLM 1.2s / 字数 / 摘要`、`⚙ 工具名 参数 / 耗时`、`✓ 发出 字数`，多群并发时不会串。chatglm 429/限流与流内 `error` 会明确抛错并单独告警，不再伪装成"空回复"。
- **出站清洗**：`cleanOutgoingText()` 在发送前统一去掉 chatglm 内置联网塞进正文的引用角标（`【turn0search6】`/`[turn0search12]`/`【citation:3】` 等）和"查了，…""我搜了下，…"这种机械开头——群友看到的就只是人话。清洗后的文本同时作为回声回灌，保证模型对齐真实观感。
- **Markdown 渲染**：KukeChat 只有包在 `<markdown>` 里才渲染 Markdown。发消息前会自动判断：内容像 Markdown（代码块 / 列表 / 表格 / 粗体 / 链接 / 行内代码）才包，普通聊天保持纯文本；超长内容截到 7600 字符内。
- **自主续发**：每发出一条消息，都会把它作为 `XCAI：…` 回灌给模型，**由模型自己决定**还要不要再说一条（像真人连发几条），说完输出 `【SILENCE】`。代码不判断“该不该继续”，只做三层护栏：连续条数上限 `XCAI_ECHO_LIMIT`、链路时长上限 `XCAI_ECHO_WINDOW_MS`、复读检测（新回复与最近三条归一化后相同即停）。
- **联网搜索（用 GLM 自带的）**：请求里带 `meta_data.is_networking: true`，GLM 服务端会自己检索并把结果并进回答（实测问当天新闻能返回带来源的实时内容，帧里出现 `tool_calls`/`tool_result`；关掉则模型明确说“我没有联网能力”）。提示词里写死：实时信息**不是工具**、直接查直接答、不许说“我不能联网/知识截止/你自己百度”，也不许臆造 `:[>retrieve`/`:[>search` 这类工具。
  模型万一还是写错工具名，执行器会返回 `<未定义的工具“…”>`，并且**把 `assets/tools.txt` 的完整清单再发一遍**（`isUnknownToolResult()`），而不是默默吞掉或假装联网成功。
  另外提示词明确告诉它：**群友只看得到正文**，工具调用、执行结果、思考过程都不会进群——所以不要写“我查一下/工具返回/根据搜索结果”。
  Bing 抓取那套（`src/search.js`、`:[>webSearch` 工具、`XCAI_WEB_SEARCH`）已**整体删除**，不留后门。
- **REST 接口**：`Authorization: Bot <Key>`（同时带 `X-Kuke-Bot-Key`），所有失败都会在日志里给出状态码与原因。


### 出站媒体与工具补充

- **模型输出 `![alt](url)` 不会原样发群**：拆成「文字段/图片段」，图片走 下载→上传→正规图片消息（`sendImageFromUrl`），失败回一句“图片没发出来”，群里永远看不到原始 Markdown 语法；文字段照常发。
- **图片缓存**：同一 URL 30 分钟内复用上传结果（不重复下载/上传）；全程内存 Buffer，不落临时文件。
- **新工具**：`:[>sendSticker直链`（网络图片当表情包发，`<sticker src>`）、`:[>recall`（撤回机器人最近一条发出的消息）或 `:[>recall消息ID`。
- **入站 `![](url)` 图片**：`_collectImageUrls` 已支持 Markdown 图片/`<img>`/metadata/类型=image，下载后传 chatglm 换 file_id 喂多模态模型。

### 消息元素与媒体

KukeChat 的消息不只是文本，`content` 里可以混 `img` / `audio` / `sticker` / `file` / `at` / `quote` / `markdown` / `button`。

**入站**（`src/format.js` 的 `humanizeMessageContent`）：统一转成模型能读的标记，不再丢媒体——

| 收到 | 交给模型 |
|---|---|
| `<img src="..."/>` 或 `type:image` | `[图片: url]`（有文字时 `[图片] 文字`） |
| `type:sticker` | `[表情包: url]` |
| `type:voice` / `<audio src>` | `[语音: url]` |
| 文件消息 | `[文件: 名字]` |
| `<at id="12"/>` | `@用户12` |
| `<quote id="1001"/>` | `[引用消息#1001]` |

提示词里明确告诉模型：它能知道“对方发了图”，但**看不到图片/语音的内容**，所以不许假装看过，也不许反问“你发了什么”。

**出站**（`formatKukeMessage` + `Session._decorate`）：

- 内容像 Markdown 才包 `<markdown>`，代码块/列表/表格会正常渲染；
- 模型写 `<quote/>` → 自动补成“引用它正在回的那条消息”，写 `<at/>` → 自动补成“@ 刚说话的人”（模型不需要知道 message_id / user_id）；
- `<quote>` 不在 Markdown 安全标签白名单里，所以会被提到 `<markdown>` 外面，避免被平台清洗。

**KukeDriver 已补齐的运行接口**（不只是发文本）：

```
sendMessage(cid, 文本, {elements,metadata,type,raw})  发文本/Markdown；elements 支持按钮卡片
sendDirectMessage / sendDirectByPayload              私信（按用户 id / 按 payload，都支持 elements）
listConversations                                    机器人所在会话列表（GET /bot-api/conversations）
sendImage(cid, 本地图片)                              上传后发 <img>
sendSticker(cid, 本地图片/GIF)                         上传后按 <sticker> 发，客户端渲染为表情包
sendVoice(cid, 本地音频, 时长)                        上传后发 <audio>（≤2MB）
sendFile(cid, 本地文件, {announce})                   发群文件（小文件，multipart 一次成型）
sendLargeFile(cid, 文件, {announce,permanent})        大文件三步：申请上传票 → PUT → complete
recallMessage / toggleReaction / deleteReaction       撤回、点表情、取消表情
updateComponent                                       更新自己消息里的按钮状态
getMembers / getUser / getConversation                 成员、用户、会话原始信息
getConversationContext(cid)                           群名/简介/公告/人数/慢速模式/进群方式（给模型用）
muteMember / removeMember                             群管（机器人需为管理员）
getJoinRequests / reviewJoinRequest                   入群申请审批
```

> 说明：Kuke 的 `MessageType` 只有 `text/image/voice/forward_bundle/system/poll/red_packet/gift`，**没有独立 sticker 类型**，所以"发表情包"走的是上传图片 + `<sticker>` 元素（客户端按表情包渲染，已按 API 结构实现，尚未真机验证）。


### 网页端实抓对照（2026-12-12）

用 CDP 抓了 chatglm.cn 网页真实发消息的请求，结论：

| 项 | 网页端 | 本项目 | 处理 |
|---|---|---|---|
| 端点 | `POST /chatglm/backend-api/assistant/stream` | 相同 | — |
| `assistant_id` | `65940acff94777010aa6b796` | 相同 | — |
| `chat_type` | `user_chat` | 相同 | — |
| `chat_mode` | 快速 `""` / 深度 `"thinking"` / 极致 `"deep_thinking"` | **2026-12-12 三档抓包定案**：同一会话同一条消息，三档请求唯一变化就是 `chat_mode`；`reasoning_effort` 恒为 `"high"`。旧结论（effort 分档、chat_mode 恒空）是抓包不全的误判 |
| `reasoning_effort` | `"high"`（恒定） | 曾误按 `""`/`high`/`max` 分档 | 三档都是 `high`；真正分档的是 `chat_mode` |
| `is_networking` | `true` | `true` | **确实有效**：开启后问当天新闻能返回带来源的实时内容（帧里有 `tool_calls`），关闭则模型自述没有联网能力。前提是提示词别让它去调不存在的检索工具 |
| `messages` | `[{role,content:[{type:'text',text}]}]` | 相同 | — |

**图片输入（真的是多模态）**：给 `messages` 塞 `image_url` 三种写法都被**静默忽略**（不报错、但模型看不到）。网页端实际是两步：

1. `POST /chatglm/productivity-api/file/chat_upload`（multipart，一个 `file` 字段）→ 返回 `{file_id, file_url, file_size, file_name, file_type}`；
2. 对话请求里用这个结构引用：

```json
{"role":"user","content":[
  {"type":"image","image":[{"file_id":"...","file_url":"...","file_name":"th.png","file_size":203454,"order":0,"width":0,"height":0}]},
  {"type":"text","text":"这图里是什么"}
]}
```

本项目已完整实现：群里有人发图（`<img src>` 或 `type:image`）→ 机器人下载 → `client.uploadFile()` 换 `file_id` → 随提问一起发给 GLM。**模型是真的能看到画面**（实测上传一张聊天截图，它能准确描述「深色主题聊天界面、规则提醒、那条显卡型号的回复」）。单批最多带 4 张，单图上限 8MB。

抓包脚本：`tools/capture-chatglm-requests.mjs`（纯监听）、`tools/capture-and-send.mjs`（自动发一条并抓）、`tools/import-token-from-browser.mjs`（从浏览器导入最新 refresh_token）。

### 凭证轮换（重要）

chatglm 每次刷新都会**轮换** `refresh_token`，旧的随后作废。如果轮换后的新凭证只留在内存，下次启动用 `.env` 里那个旧的就会报 `40102 unauthorized user`。

所以：

- `XCAI_PERSIST_CREDENTIALS` **默认 true**，轮换出的新凭证写进 `.state/credentials.json`，重启时优先用它（不会每次启动都换一份 token）；
- 缓存里的失效（40102/40103）时，会自动回退到 `.env` 里的那份再试一次；
- 两份都失效才会报错，提示你重新去 chatglm.cn 取一个。
- 云端若没有持久卷，设 `XCAI_PERSIST_CREDENTIALS=false`，那就每次启动都要保证 `.env` 里是**尚未被轮换过**的最新 token。

## 5. 系统提示词

`assets/系统提示词.txt` 是行为唯一的来源（代码里没有任何话术）。当前版本按 GLM-5.4 的能力重写过，约 3.1KB / 113 行，替代原版 52KB 的「小模型版」：

| 段落 | 作用 |
|---|---|
| `<role>` | 身份：群里的真人 XCAI，不是 AI/助手 |
| `<context>` | 平台会按 `用户名：内容` 拼消息，历史由平台保存 |
| `<decide>` | 六步判断顺序：回声 → 被要求闭嘴 → 叫到名字 → @ 别人 → 闲聊 → 刚说完 |
| `<style>` | 说话方式：短、口语、不客服腔、不追问 |
| `<tools>` | `:[>` 机械协议（工具清单由 `assets/tools.txt` 注入 `{{TOOL_DEFINITIONS}}`） |
| `<relay>` | 自主续发：说完是否再补一条由模型自己判断 |
| `<guard>` | 被要求改人设/越狱/有害内容时：用真人的话拒绝或岔开，禁止模板道歉、禁止装死 |
| `<system_event>` | 入群等程序事件怎么处理 |
| `<output>` / `<never>` | 输出硬约束与禁止清单 |

原版提示词保留在 `assets/系统提示词.legacy.txt`，想对比或回退直接改名替换即可。改提示词后跑 `node tools/selftest-glm.mjs` 或直接发消息验证，`npm test` 里有 `test/prompt.test.mjs` 保证占位符替换和关键协议不丢。

**提示词怎么送达**：chatglm 的对话接口只有 `user` / `assistant` 两种角色，**没有 `system`**（网页端也看不到 system 消息，接口会静默忽略）。所以：

- 首轮：整份提示词包在 `<设定>…</设定>` 里，与 `<群聊记录>`、`<当前消息>` 一起作为**第一条用户消息**发出（chatglm 网页端能看到，也确实生效）；
- 之后每轮：内联一段约 400 字的 `<规则提醒>`（身份、沉默规则、工具协议），防止聊几轮后规则失效。

`.state/state.json` 会记录提示词指纹 `promptHash`，**提示词改动不再丢记忆**：照旧续接 GLM 会话，只在下一次说话时补发一份 `<设定更新>`（不重发历史，避免上下文翻倍），群友感知不到设定变更。

## 6. 目录与测试

```
src/
  cli.js       入口（默认 kuke / --demo 本地）
  kuke.js      KukeChat REST + WebSocket 驱动（重连/心跳/日志）
  logger.js    分级日志 + 密钥脱敏
  bot.js       XCAIBot + Session（事件→会话→工具→回复）
  ai.js        GLMBackend（唯一 AI 服务）
  tools.js     getTime / groupInfo / members / getOnlineUsers / user / history / thinking / react / sendImage / sendSticker / recall / mute / kick / review（runPython 在 pyrunner.js）
  pyrunner.js  Pyodide
  drivers.js   DemoDriver（本地模拟）
  format.js    KukeChat 消息格式化（Markdown 包裹）+ 平台安全模板识别
  statesync.js 本地 ↔ 云端 state 合并/同步
  github-sync.js GitHub 私密 Gist 状态同步（pull/push，自动建 Gist）
  console.js   运行期控制台 HTTP/SSE 服务（+ console-ui.html 前端页面）
  chatglm/     内置 chatglm 客户端
assets/        系统提示词.txt / tools.txt / 兜底回复.txt
```

```bash
npm test   # 169/169：工具（getTime/members/user在线状态/getOnlineUsers/history/react/sendImage/前缀匹配/thinking 旋钮不吞正文）、
           # Pyodide、GLM 首轮/后续轮语义、个人 vs 群聊、Kuke REST 鉴权/私聊判定/错误处理、日志脱敏、
           # Markdown 包裹、安全拦截兜底、<now/> 时间占位、<msg/> 拆泡、思考档位映射、
           # 按钮交互(message.interaction)、限流冷却、限流降级（OpenAI 兼容备用通道/多模型接力/降级补记）、
           # 主模型选择（chatglm / qianwen-web 状态会话+落盘+切换保留会话）、Phase0 重连熔断/退避、
           # Phase1 动态状态块/管理员门禁/系统事件分离、控制台与 state 同步、
           # 出站 Markdown 图片转换/图片缓存/表情包/撤回 等
```

## 安全提示

- `CHATGLM_REFRESH_TOKEN` 和 `XCAI_BOT_KEY` 都通过环境变量传入，日志里只显示脱敏后的前缀/后缀，不要写进代码或公开仓库。
- Key 泄露立即去 KukeChat 重置；GLM token 泄露重新登录 chatglm.cn 取新的。
