# XCAI 群聊机器人（xcai-js）

把 KukeChat 群聊里的机器人接上大模型的纯 JS 实现：**AMD GPU Cloud（GLM-5.3-Flash 默认主模型 + DeepSeek-V4.1-Flash → Hy4.1-flash 自动降级）**、本地运行期控制台（概览 / 群聊 / 配置 / 日志）、多群上下文管理、工具调用、视觉识图、自主续发与安全兜底。

> 架构概述
> - **默认主通道**：AMD GPU Cloud（OpenAI 兼容 API，Key 走 `XCAI_AMD_API_KEY`），主模型 `GLM-5.3-Flash`，思考档位默认最低档 `fast`。
> - **自动降级**：主模型 429/模型满载/鉴权/超时/5xx/网络异常时，用**同一个 AMD Key** 按 `DeepSeek-V4.1-Flash → Hy4.1-flash` 顺序顶一轮；主模型与降级模型共享同一个串行限流队列（`src/api-limiter.js`），429 时整条通道一起暂停。**只有 AMD API 模型参与自动降级**。
> - **网页通道**：GLM 网页版（chatglm）/ 千问国内版（qianwen-web）/ 腾讯元宝（yuanbao-web）只能在控制台**按群手动选择**，也可用 `XCAI_MAIN_PROVIDER` 指定为全局主通道，但绝不进入自动降级。
> - **状态 schema v2**：`state.json` 带 `schemaVersion: 2`；启动/同步/导入旧 state 时自动迁移（详见「状态迁移」）。
> - **控制台**：`src/console.js`（HTTP API + SSE）+ `src/console-ui/index.html`（单文件前端，支持深浅色与手机；源码在 `console-web/`）。

---

## 快速开始

```bash
npm install
cp .env.example .env      # 填入 XCAI_AMD_API_KEY 与 XCAI_BOT_KEY
npm start                 # 云端：KukeChat WebSocket + AMD GPU Cloud
npm run demo -- "小明：@XCAI 你好"   # 本地一句话测试
npm test                  # 全部单测（301 用例，不写生产 .state）
```

要求 Node.js ≥ 18。

启动横幅会打印实际生效的主通道、模型、思考档位、自动降级链与限流参数（密钥脱敏）；控制台默认监听 `http://127.0.0.1:7788`（`XCAI_CONSOLE_PORT`，未设密码时随机密码打印在启动日志）。

---

## 模型通道

| 通道 | 规范 id | 类型 | 自动降级 | 视觉 | 内置联网 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| AMD GPU Cloud | `amd` | API | ✅ 唯一 | ✅ | ❌ | 默认主通道；`GLM-5.3-Flash`（默认主模型）+ `DeepSeek-V4.1-Flash → Hy4.1-flash`（默认自动降级链） |
| GLM 网页版 | `chatglm` | Web | ❌ 仅手动 | ✅ | ✅（可关） | chatglm.cn 网页协议；`XCAI_CHATGLM_MODEL` 默认 `glm-5.4` |
| 千问国内版 | `qianwen-web` | Web | ❌ 仅手动 | ✅ | ❌ | qianwen.com；`npm run qianwen:login` 导出 Cookie |
| 腾讯元宝 | `yuanbao-web` | Web | ❌ 仅手动 | ✅ | ❌ | DeepSeek 思考模式；`npm run yuanbao:login` 导出签名头快照 |

提供方元数据唯一事实来源：`src/providers.js`（`PROVIDERS`、`AMD_CATALOG`、`normalizeProviderId`、`reasoningParamsForModel` 等）。控制台模型目录、配置 schema、提示词能力画像都从这里派生。

### AMD GPU Cloud（默认主通道）

1. 在 [AMD GPU Cloud](https://developer.amd.com.cn) 创建 API Key，写入 `.env` 的 `XCAI_AMD_API_KEY`（旧变量 `HY4_API_KEY` / `XCAI_HY4_API_KEY` 仍只读兼容；`XCAI_AMD_BASE` 默认 `https://developer.amd.com.cn/radeon/api/v1`）。
2. **主模型**：`XCAI_MODEL=GLM-5.3-Flash`（默认）。`DeepSeek-V4.1-Flash` / `Hy4.1-flash` 也可用 `XCAI_MODEL` 或控制台按群手动设为主模型。
3. **自动降级**：`XCAI_AMD_FALLBACK_MODELS=DeepSeek-V4.1-Flash,Hy4.1-flash`（GLM-5.3-Flash 主模型繁忙时先 DS、再最后兜底 Hy4.1-flash）。主模型 429/模型满载/鉴权失败/超时/5xx/网络异常时自动用同一 Key 顶一轮，回复会在控制台聊天记录里标「降级回答 · 模型名」，并记为降级补记并入主模型下一轮上下文（只记真正的回答，工具调用/沉默不记）。若降级链与主模型同名则自动跳过。
   - **模型满载（at capacity）快速降级**：HTTP 429 里带 `Model 'xxx' is at capacity` / `overloaded` 时归为 `capacity`——不重试、不睡退避、不暂停共享限流器，立刻改走降级模型（多候选模型时直接换下一个候选）。
   - **降级粘性窗口**（`XCAI_AMD_FALLBACK_STICKY_MS`，默认 90s）：降级成功后该群在窗口内直接走降级模型，不再每轮先去撞繁忙的主模型（实测 DeepSeek 满载时每轮白等几十秒才报 429，连工具续问也要再等一遍）；主模型恢复、窗口到期后自动切回。日志按**实际回复的模型**记账（`← 降级 AMD GLM-5.3-Flash …`），不再把降级回复的耗时/字数记成主模型。
4. **限流器**（`src/api-limiter.js`）：同一 Key 的请求按 FIFO 排队，默认并发 1、最小间隔 800ms；收到 429 时解析 `Retry-After` / AMD 报错里的 `retry in N seconds`，暂停整条通道（主模型 + 降级共享同一个 `ApiLimiter` 实例），短等待（≤5s）带抖动重试，长等待抛给上层走自动降级或会话冷却。
### 工具/文字交错、引用、清群与覆盖面（2026-12-27）

- **工具调用与文字按序交错**：模型一次回复里可以写「文字 → 工具 → 文字 → 工具 → 文字」。程序把每段文字按出现位置立即发到群里、按顺序执行工具；全部工具结果连同已发文字一起喂回模型继续（群里看不到任何工具调用/结果，提示词也反复强调群友只看得到正文）。工具参数只吃该工具需要的词/一行，后面紧跟的话作为正文，不再吞进参数。
- **引用消息**：入站 `metadata.quote`（或 `<quote>` 元素）转成 `[引用 #id 发送者：原话]`，缺 preview 时从本群消息缓存/Bot API 补全；出站 `<quote/>`（引当前回复的那条）或 `<quote id="消息ID"/>` 自动补 `sender_name`/`preview`；工具 `:[>quote消息ID 内容` 直接发引用回复。
- **失效群彻底清理**：收到群删除 / 机器人被移出（`bot.removed`、`group.bot.removed`、`group.member.removed` 机器人自己等）→ 删除该群所有本地数据（state.sessions 各平台 dialog、groupSettings、messageCursors、lastIds、welcomed、内存 Session、groups.json 资料），并写 `state.deletedConversations` 墓碑（状态同步按墓碑剔除，防远端复活）。仅被停用（`bot.disabled`/`group.bot.disabled`）只标记不可用、保留数据。启动后 2.5s 会扫描本地存过但不在机器人会话清单里的群：用户只读接口确认「群已删除」或「群还在但机器人不在成员里」→ 清理；确认仅停用 → 保留。
- **账号等级 ≠ 群等级**：消息转写把群等级放在发送者后面 `#消息ID 昵称(#用户ID)[群等级:Lv.X]：内容`（没有就不带；不再贴在消息末尾，免得和正文/表情回应混在一起），消息末尾只留 `[头衔:… · 表情回应 … · 精华消息 · 已撤回]` 这类附加状态；成员/搜索输出 `群等级` 与 `账号等级` 两个字段；`:[>search账号等级` 查全站账号等级榜/某人/规则。
- **引用/红包/改消息工具**：`:[>message消息ID` 查单条；`:[>edit消息ID 按钮ID label=... disabled=true variant=...` 只改自己消息的按钮（Bot API 唯一内容修改入口，改文本只能 recall 重发）；`:[>unreact消息ID 表情`；红包消息显示 `[红包 拼手气 5个 红包ID:88]`，但 Bot API 没有领/发红包接口，机器人只能看到、不能领。
- **拟人化出站清洗**：每个段落（换行分隔）结尾的「。」自动去掉（段内句号保留、代码块/引用不动）；清掉「根据搜索结果/我调用了工具查到」这类机械开头；提示词明确禁止用 Markdown 列表/表格念资料、禁止提工具/系统。
- **节流默认活跃期** 改为 6 分 7 秒（367000ms）。

### 会话记忆、节流与消息可见性

- **每群「模型最近看到过的消息 id」游标**（`state.messageCursors[群号]`）：按数字大小比较（KukeChat 消息 id 全局单调递增），首轮/重建会话时只注入 id 大于游标的历史消息，正在 pending 里的消息不重复进历史；模型成功看到一批消息后才推进游标。**清空记忆**（控制台「清空记忆」/ `resetSessionMemory`）会先把游标推进到当前最新消息 id，再换新后端——之后发消息不会再把旧聊天记录补回来。每群独立、只增不减，状态同步/合并时按群取较大值。
- **低活跃群节流模式**（`throttleEnabled`，默认开启；每群独立状态机）：冷清群的消息先攒着不发请求；满足任一条件才响应——① 1 分钟（`throttleBurstWindowMs`）内累计 ≥2 条（`throttleBurstCount`）真人消息；② 消息里有 `XCAI`/`xcai`/机器人名字样（或 `<at id="机器人ID"/>`）；③ 直接交互（进群、戳一戳、按钮点击、控制台模拟发言）；④ 群里最近一条消息是 XCAI 自己发的，且不超过 **30 分钟**（`throttleFollowupWindowMs = 1800000`，像群友在接 XCAI 的话，与 6 分 7 秒的活跃期无关联）。响应后进入活跃期，连续 **6 分 7 秒**（`throttleIdleMs = 367000`）没有真人消息就自动回到节流模式。A 群的活跃期/累积不影响 B 群。
- **2 秒滑动防抖合批**（`batchMs` 默认 2000）：每收到一条新消息就把计时器重置为 2 秒，直到安静 2 秒才把这一串消息按原格式（每条 `#id 昵称(#用户ID)[群等级:Lv.X]：内容`，无群等级则不带方括号）一起交给模型；`batchMaxWaitMs`（默认 30s，0=不限）防止刷屏饿死。
- **回应/撤回/成员变动对模型可见**：`message.reaction.updated` 会算出谁给哪条消息新增/取消了什么表情（机器人自己的消息会附上原话摘要），连同 `message.recalled`、成员退群/被移出/禁言/角色变化一起，作为**静默 `<系统事件>` 背景提示**攒进本群 pending——不单独触发模型请求，等下一次真正的回复一起带过去（只有静默提示时不会烧请求）。快照与提示都按群隔离。

5. **思考档位映射**（2026-12 探测锁定，`providers.js:reasoningParamsForModel`）：

| 模型 | `fast`（默认） | `deep` | `max` |
| --- | --- | --- | --- |
| DeepSeek-V4.1-Flash | 不传 reasoning 参数 | `reasoning_effort: "high"` | `reasoning_effort: "max"` |
| GLM-5.3-Flash | `reasoning_effort: "low"` | `reasoning_effort: "high"` | `reasoning_effort: "max"` |
| Hy4.1-flash | 不传 reasoning 参数 | `reasoning_effort: "high"` | `reasoning_effort: "max"` |
| 其它自定义 AMD 模型 | 不传 | `"high"` | `"max"` |

6. **视觉**：群友发图时下载原图，以 `image_url` data URL 内联到本轮 user 消息（`src/openai-compat.js: buildImageContentParts / attachImagesToMessages`）；对话历史 `dialog` 只落盘纯文本，不存 base64。自动降级时图片也会随消息一起带给视觉降级模型。
7. **上下文**：API 无状态，每群按「`amd|<模型>`」槽位把最近 20 对问答（`dialog`）落盘到 `state.sessions[id].platformSessions['amd|<model>'].dialog`——切走再切回、重启后都能续接。
8. **错误与熔断**：AMD 429 响应形如 `{"detail":{"error":{message,type,code}}}`；401/403 熔断 10 分钟，避免每条消息都去撞墙。

### 网页通道（仅手动）

- **GLM 网页版（chatglm）**：`CHATGLM_REFRESH_TOKEN`（或 `CHATGLM_COOKIE_STRING`）。自带联网搜索（`XCAI_NETWORKING`，内部字段 `chatglmNetworking`，只对 GLM 网页版生效）；刷新 token 自动轮换并落盘 `.state/`。提示词里关于「联网」的口径由能力画像动态生成：只有 `chatglm` 会被告知"自带联网"，AMD/千问/元宝会被告知"没有联网能力，别编"。
- **千问国内版（qianwen-web）**：`npm run qianwen:login` 从已登录 Edge 导出 `.state/qianwen-session.json`（Cookie + XSRF + userId + deviceId；有效期以月计）。失效时控制台会提示重新登录。
- **腾讯元宝（yuanbao-web）**：`npm run yuanbao:login` 被动抓取一次 `/api/chat` 请求头快照（Cookie + 设备签名头）；签名与设备指纹绑定，失效时重跑登录。
- 网页通道限流/风控（429、`10061`、`4016/40102/40103`、千问风控、元宝 23000/21007 等）：消息收回队列，按 `XCAI_RATE_LIMIT_COOLDOWN_MS` 指数退避冷却（封顶 `XCAI_RATE_LIMIT_MAX_COOLDOWN_MS`），恢复后整批补喂。若配置了 AMD Key，冷却期间/异常时会自动降级到 AMD 模型顶一轮（此时降级提示词按 AMD 能力画像重写，不会声称自带联网）。

---

## 环境变量

完整示例见 `.env.example`。常用项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XCAI_AMD_API_KEY` | （空） | **AMD GPU Cloud API Key（默认主通道）**；别名 `HY4_API_KEY` / `XCAI_HY4_API_KEY` 只读兼容 |
| `XCAI_AMD_BASE` | `https://developer.amd.com.cn/radeon/api/v1` | AMD API Base；别名 `XCAI_HY4_BASE` 只读兼容 |
| `XCAI_MAIN_PROVIDER` | `amd` | 主模型提供方：`amd` / `chatglm` / `qianwen-web` / `yuanbao-web` |
| `XCAI_MODEL` | `GLM-5.3-Flash` | AMD 全局主模型（`GLM-5.3-Flash` / `DeepSeek-V4.1-Flash` / `Hy4.1-flash`） |
| `XCAI_AMD_FALLBACK_MODELS` | `DeepSeek-V4.1-Flash,Hy4.1-flash` | 自动降级模型链（仅 AMD API 模型，逗号分隔，按顺序尝试） |
| `XCAI_AMD_FALLBACK_STICKY_MS` | `90000` | 降级粘性窗口（ms）：降级成功后窗口内该群直接走降级模型，不再先撞繁忙主模型；`0` = 关闭 |
| `XCAI_THINKING` | `fast` | 默认思考档位：`fast`（最低，默认）/ `deep` / `max` |
| `XCAI_AMD_TIMEOUT` | `120000` | AMD 单次请求超时（ms） |
| `XCAI_AMD_CONCURRENCY` | `1` | AMD 同一 Key 最大并发（主模型 + 降级共享） |
| `XCAI_AMD_MIN_INTERVAL_MS` | `800` | AMD 相邻请求最小间隔（ms） |
| `XCAI_AMD_MAX_RETRIES` | `2` | AMD 429/5xx/网络超时重试次数（带退避抖动） |
| `XCAI_CHATGLM_MODEL` | `glm-5.4` | GLM 网页版模型（仅手动选择 chatglm 时使用） |
| `XCAI_NETWORKING` | `true` | GLM 网页版自带联网（只对 chatglm 生效；内部 `chatglmNetworking`） |
| `XCAI_BOT_KEY` | （必填） | KukeChat 机器人 Key（也认 `KUKE_BOT_KEY`） |
| `CHATGLM_REFRESH_TOKEN` / `CHATGLM_COOKIE_STRING` | （空） | GLM 网页版凭证（可选） |
| `XCAI_QIANWEN_*` | — | 千问国内版凭证（可选，`npm run qianwen:login`） |
| `XCAI_YUANBAO_*` | — | 腾讯元宝凭证（可选，`npm run yuanbao:login`） |
| `XCAI_ECHO_LIMIT` / `XCAI_ECHO_WINDOW_MS` | `6` / `300000` | 自主续发条数上限 / 时间窗 |
| `XCAI_BATCH_MS` / `XCAI_BATCH_MAX_WAIT_MS` / `XCAI_MULTI_MSG_DELAY_MS` | `2000` / `30000` / `300` | 防抖等待（每来一条新消息重新等 2s，直到安静才一起提交）/ 整批最长等待（防刷屏饿死）/ 多条气泡间隔 |
| `XCAI_THROTTLE` / `XCAI_THROTTLE_IDLE_MS` / `XCAI_THROTTLE_BURST_WINDOW_MS` / `XCAI_THROTTLE_BURST_COUNT` / `XCAI_THROTTLE_FOLLOWUP_WINDOW_MS` | `true` / `367000` / `60000` / `2` / `1800000` | 低活跃群节流：默认开启；1 分钟内 ≥2 条 / 含 XCAI 字样 / 直接交互 / 群友在接 XCAI 上一条消息（30 分钟内且群里最近一条是 XCAI 发的）才响应；活跃期 6 分 7 秒无消息回到节流（每群独立状态） |
| `XCAI_RATE_LIMIT_COOLDOWN_MS` / `XCAI_RATE_LIMIT_MAX_COOLDOWN_MS` | `60000` / `1800000` | 网页通道限流冷却基数与上限 |
| `XCAI_CONSOLE_PORT` / `XCAI_CONSOLE_HOST` / `XCAI_CONSOLE_PASSWORD` | `0`（关）/ `127.0.0.1` / 随机 | 本地运行期控制台 |
| `XCAI_STATE_DIR` | `./.state` | 状态目录（`state.json`、`runtime.json`、`groups.json`、凭证缓存等） |

> 旧版 `ZAI_*` / `XCAI_ZAI_*` / `XCAI_FALLBACK_*` / `XCAI_HY4_MODEL` / `XCAI_HY4_TIMEOUT` 已移除；旧的 `zai` / `hy4` 写法只作为迁移别名（等价于 `amd`）在 `providers.js` / `state-migrate.js` 里处理，运行期与前端代码不再出现旧提供方。

---

## 运行期控制台

- **安全**：`:[>runPython` 在独立子进程沙箱里执行（空环境变量、禁用 JS 桥接、超时强杀）；Node 20+ 额外启用权限模型限制读写磁盘（Node 18 无此层）。

- 入口：`src/console.js`（HTTP API + SSE，零外部依赖）+ `src/console-ui/index.html`（React + Tailwind 构建出的单文件，运行时无需构建；改界面请编辑 `console-web/src` 后执行 `cd console-web && npm install && npm run build`）。
- 默认只监听 `127.0.0.1`；云端可用 `XCAI_CONSOLE=1` 把它挂到平台公网端口（`/healthz` 仍回健康 JSON），**务必设强密码**。
- 登录：`XCAI_CONSOLE_PASSWORD`，未设则每次启动随机生成并打印在启动日志；Cookie 会话 7 天有效。

### 页面

| 页面 | 内容 |
| --- | --- |
| **概览** | KPI 卡（主模型、自动降级通道及触发次数、调用次数/成功率/均延迟/429、群会话数/活跃/Token）；**AMD 模型健康卡**（DeepSeek-V4.1-Flash 默认 / GLM-5.3-Flash 自动降级：平均与最近延迟、成功率、调用/限流次数、成功率条、通道冷却倒计时、「测试连通」按钮）；**共享限流器卡**（并发环形图、排队等待、累计请求/429、冷却倒计时）；**实时事件流**（SSE：model.ok / model.error / fallback / fallback.error） |
| **群聊** | 左侧真实群名/头像（`group-profiles.js` 缓存）：搜索 + 状态筛选（全部/活跃/暂停/有降级/已禁用）+ 状态徽章；中间聊天记录（真实发送者头像/名字、降级回答紫色气泡角标「降级回答 · 模型名」、待处理队列、消息搜索）+ 底部可切换「模拟群友发言 / 以机器人身份发送」；头部 ModelPicker（搜索 + 分组 + 标签：默认/自动降级/仅手动/需配置 Key/视觉/思考，禁用原因提示）+ 思考档位分段按钮（Fast/Deep/Max）+ 暂停/恢复（人工接管）+ 详情抽屉（群资料、生效模型、运行指标、会话槽位、降级记录、成员列表、清空记忆/解除限流） |
| **配置** | 由 `config-schema.js` 驱动渲染：分区标签（模型与接入 / 限流与重试 / 群聊行为）、字段说明与来源徽章（环境变量 / 运行期覆盖）、前端即时校验、保存条（放弃更改 / 保存并应用，落盘 `.state/runtime.json` 热生效）；提供方就绪卡片（4 个提供方 + 角色/视觉/联网标签）；**只读环境与凭证面板**（密钥只显示 `••••last4`，绝不下发明文）；状态导出/合并导入/立即同步/驱动重连 |
| **日志** | 实时 SSE 日志流（断线指数退避重连）、级别筛选与计数、关键字高亮、自动滚动、清屏（仅当前视图） |

### HTTP API

需要登录（Cookie `xcai_console`）的接口：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/status` | 完整状态快照：`schema: 2`、`overview`（主模型、AMD 配置、降级统计、会话计数、聚合调用统计、限流器快照、Token）、`sessions[]`（含 `title/avatarUrl/isGroup/state/runtime/effective/settings/fallbackReplies/platformSlots`）、`models[]`、`modelStats`、`events`、`state`、`config` |
| `GET /api/models` | 模型目录（`models[]`：AMD 双模型 + 网页通道仅手动 + 跟随全局；标签/禁用原因/角色）、提供方列表、降级状态、限流器快照 |
| `GET /api/events` | 最近运行事件（`limit` ≤ 200） |
| `GET /api/events/stream` | 运行事件 SSE 流（先回放最近 30 条，再实时推送，15s 心跳） |
| `GET /api/config` | 配置视图：`editable`（当前生效值）、`schema`（分区/字段/校验约束/只读字段定义）、`env[]`（脱敏只读）、`readonly`、`providers[]` |
| `PATCH /api/config` | 热改配置：先过 `validateEditablePatch`（未知字段/越界/非法选项直接 400 + `errors`），再 `bot.applyRuntimeConfig`；兼容旧字段 `isNetworking` → `chatglmNetworking`；保存后返回最新配置 + 状态 |
| `POST /api/providers/:id/test` | 连通性测试：`amd` 走 OpenAI 兼容接口发一条极短请求（走共享限流器，返回延迟/回复摘要/用量；可用 `{model}` 指定模型）；`chatglm` / `qianwen-web` / `yuanbao-web` 只做凭证就绪检查（不调用上游、不回传密钥） |
| `GET /api/sessions/:id/info` | 群资料（真实群名/头像/简介/是否群聊）+ 成员列表 + `session`/`runtime`/`platformSlots`/`fallbackReplies` |
| `GET /api/sessions/:id/messages?limit=40` | 消息记录（含 `fallback`/`fallbackModel` 降级标记、发送者头像、reactions、引用/精选/撤回）+ `session` + `pending` |
| `POST /api/sessions/:id/send` | 以机器人身份直接发消息（不走模型） |
| `POST /api/sessions/:id/inject` | 注入模拟事件：`kind=message`（模拟群友发言，走真实事件链路）/ `poke` / `joined` / `interaction` |
| `PATCH /api/sessions/:id/settings` | 每群设置：`enabled`、`provider`（`auto` / `amd` / `chatglm` / `qianwen-web` / `yuanbao-web`）、`model`、`thinking`（`''` 跟随全局 / `fast` / `deep` / `max`）；即时生效并落盘 |
| `POST /api/sessions/:id/pause` | 暂停/恢复自动回复（`{paused: true/false}`）；恢复后自动补处理待处理消息 |
| `POST /api/sessions/:id/reset` | 清空该群会话记忆（保留设置与待处理、暂停状态） |
| `POST /api/sessions/:id/unlimit` | 解除该群限流冷却并立即处理待处理消息 |
| `POST /api/sessions/:id/thinking` | 单独设置思考档位（等价于 settings 的 thinking） |
| `GET /api/logs` / `GET /api/logs/stream` | 最近日志 / 日志 SSE 流 |
| `GET /api/state/export` / `POST /api/state/import` | state 导出 / 合并或替换导入（导入自动按 schema v2 迁移） |
| `POST /api/state/sync-now` / `POST /api/state/sync` | 手动立即同步 / 给云端同步端点用（认 `x-sync-token` 或登录态） |
| `POST /api/driver/reconnect` | 触发 WS 驱动重连 |

不登录可用：`GET /`（控制台静态页）、`POST /api/login`、`POST /api/logout`、`POST /api/state/sync`（需 sync token）。

### 运行期观测数据

- `bot.modelStats['provider|model']`：`calls / ok / errors / rateLimits / fallbacks / totalLatencyMs / lastLatencyMs / avgLatencyMs / successRate / promptTokens / completionTokens / reasoningTokens / totalTokens / lastSuccessAt / lastError…`。
- `bot.getEvents(limit)`：200 条环形事件（`model.ok`、`model.error`、`fallback`、`fallback.error`）；`bot.onEvent(fn)` 订阅（SSE 用）。
- `bot.getSessionRuntime(session)`：`state`（`idle | thinking | queued | rate-limited | fallback | error | paused | offline`）、`pending`、`processingSince`、`rateLimitedUntil`、`rateLimitCount`、`lastLatencyMs`、`lastSuccessAt`、`lastError/At`、`lastProvider`、`lastModelUsed`、`lastFallback`、`fallbackCount`、`lastFallbackInfo`、`tokens`、`lastTokens`。
- `bot.amdLimiter.snapshot()`：`key / maxConcurrent / minIntervalMs / active / queued / pausedUntil / pauseRemainingMs / pauseReason / lastStartAt / totalRequests / totalRateLimited`。
- `bot.groups`（`src/group-profiles.js`）：群资料缓存（群名/头像/简介/人数/是否群聊），Session 初始化时顺手更新，落盘 `<stateDir>/groups.json`，TTL 30 分钟，控制台轮询时后台惰性刷新。

---

## 状态与迁移（schema v2）

- `state.json` 顶层带 `schemaVersion: 2`。
- 每群设置 `groupSettings[id] = {enabled, provider, model, thinking, updatedAt}`；`provider` 为 `auto | amd | chatglm | qianwen-web | yuanbao-web`。
- 每群会话 `sessions[id]`：`messageCount / createdAt / promptHash / aiProvider / aiModel / glmConversationId / qianwenSessionId / qianwenParentReqId / yuanbaoConversationId / platformSessions / thinking / updatedAt`。
  - AMD 槽位：`platformSessions['amd|<model>'] = {provider:'amd', model, dialog:[…最近40条], updatedAt}`。
- 旧状态迁移（`src/state-migrate.js`，纯函数、幂等；加载、合并（`statesync.mergeStates`）、控制台导入都会走）：
  - `platformSessions` 里的旧版 `zai|*` / `hy4|*`（以及其它指向 amd 的非规范别名）槽位**一律丢弃**；规范的 `amd|*` 槽位保留；
  - `sessions[*].aiProvider` 为旧别名 → `amd`，旧模型（`Hy4-flash`、`glm-4.7-flash` 等）→ 默认 `GLM-5.3-Flash`；`platformSessions` 里旧模型的 amd 槽位 `amd|Hy4-flash` 之类的 dialog 也一并清理；
  - `groupSettings[*].provider` 为旧别名 → `amd`，旧模型 → `GLM-5.3-Flash`（思考档位保留）；
  - 旧的 `qwenChatId` / `qwenParentId` 等遗留字段清理。
- 每群模型切换：槽位按「`平台|模型`」独立保存，切走再切回/重启后能续接各自平台的会话；AMD 两个模型之间也是独立槽位。

---

## 提示词与能力画像

- `assets/系统提示词.txt`：静态人设与机械协议，**不再硬编码「自带联网」**（实时信息口径以每轮 `<状态>` / `<规则提醒>` 为准；视觉标记也按能力动态提示）。
- `src/ai.js: buildRulesBrief(name, capabilities)`：按能力画像生成每轮内联规则——只有 `builtinNetworking=true`（仅 `chatglm`）才告知"你**自带联网**"；AMD/千问/元宝/降级通道告知"你**没有**联网搜索能力，别编"。
- `GLMBackend._stateBlock(capabilities)`：每轮状态块里的时间/实时信息口径同步按能力切换。
- 自动降级固定走 AMD：`Session._ask` 用 `providerDescriptor('amd')` 的能力重算 `composeFallbackMessages(..., { capabilities })`，即使主模型是 GLM 网页版，降级模型也不会被错误告知"自带联网"；主模型是 AMD 时降级提示词会带上主模型的 `dialog` 上下文。
- 视觉：AMD / 千问 / 元宝把图片以 `image_url` data URL 内联进本轮消息；GLM 网页走上传附件；模型不支持视觉时明确告知看不到图而不是假装看到。

---

## 工具清单（模型可用）

工具清单在 `assets/tools.txt`（静态提示词）与 `src/tools.js`（运行期说明）两处保持一致，按「选型指南」组织避免模型乱试：

| 工具 | 作用 |
| --- | --- |
| `avatar` | **把某人的头像直接发到群里**（按昵称/用户名/用户ID/CCW号自动找到并发送；也接受直接图片 URL）。一步到位，不用模型自己拼链接 |
| `user` | 查一个人的完整资料（昵称/用户名/ID 都行）：头像链接、在线、正在做、等级、简介/头衔/签名/位置/兴趣、CCW 号/主页/粉丝/作品/获赞/浏览、风纪委员、注册时间；本群成员附带群内角色/头衔/等级 |
| `ccw` | 查某人的 CCW 社区名片：正在玩/创作什么、好友关系、共同好友/群数、CCW 数据 |
| `search` | **统一搜索入口**：`:[>search类型:关键词`。类型：`用户` `成员` `群` `消息`（支持 `图片:` 等类别前缀与 `@用户ID/昵称` 发送者过滤）`动态`（热门+最新；`动态详情动态ID` 看全文+评论摘录）`话题` `机器人` `组队`（留空还带统计/当前活动/技能分布）`学生` `帖子` `表情` `作品`（标题搜；留空=热门；`作品作者:昵称` 看某作者作品；`作品精选`/`作品潜力` 看 CCW 榜单）`作品详情`（作品号看全资料+热门评论）`作品评论`（作品号看评论）`创作者`（别名 `大佬`）`推荐作者` `星球`（CCW 话题圈）`热词` `社区` `上下文消息ID`（前后各 6 条）`精华` `公告` `站公告` `排行榜`（群活跃/等级/发言/签到 + 今日/本周/本月）`账号等级`（全站账号等级榜/某人账号等级/规则；与群等级是两套）`任务` `收藏` `礼物` `商品` `签到` `文件` `群表情` `聊天记录`（全局跨群搜索）；省略类型=综合搜站内用户+动态+CCW 学生/帖子/作品。**参数清洗**：只取纯关键词（去括号备注/整句解释、引号保留空格、按上游上限截断——组队 80 / 用户·群·消息 100），`<em>` 高亮标签统一清除 |
| `getOnlineUsers` | 全平台在线用户：人数 + 名单（id、昵称、用户名、头衔、状态、等级、CCW 号、是否机器人） |
| `groupInfo` / `members` / `history` / `files` | 本群信息 / 成员名单（含用户名、等级、CCW 号、简介）/ 最近记录 / 群文件搜索 |
| `stickers` | 找表情包统一入口：本群自定义表情 + 收藏 + CCW 社区表情（返回图片直链，配 `sendSticker` 发群） |
| `sendImage` / `sendSticker` / `react` / `recall` | 发网络图片 / 发表情包 / 消息表情回应 / 撤回自己的消息 |
| `mute` / `kick` / `review` | 管理员工具（仅 <状态> 标明是本群管理员时可用）；`review` 列出待审批时会附申请人昵称/用户名/等级/CCW/简介 |
| `thinking` / `getTime` / `runPython` | 调整自身思考档位 / 获取基准时间 / 执行 Python |

**给模型的丰富上下文**
- 每条群消息以 `#消息ID 昵称(#用户ID)[群等级:Lv.X]：内容` 呈现（没有群等级就不带方括号；回显/自己是 `#id XCAI：内容`），模型可以直接拿用户 ID 调 `avatar`/`user`/`ccw`/`mute`，拿消息 ID 调 `react`/`recall`；翻聊天记录/上下文/历史注入同样把 `[群等级]` 放在发送者后面。
- `group.member.joined` 进群事件会先用 Bot API `GET /bot-api/users/{id}` 查出**昵称、用户名、账号等级、头衔、状态、简介、签名、位置、兴趣、CCW 号/昵称/粉丝/作品/获赞、是否机器人、生日**，再包装成 `<系统事件>`（`_systemEvent`，不会当真人消息）交给模型；按钮交互事件同样附带点击者的资料摘要。
- 没有 KukeChat 用户令牌（`XCAI_KUKE_USERNAME/PASSWORD` 或 `XCAI_KUKE_USER_TOKEN`）时：`user`/`avatar`/`ccw` 走 Bot API（本群成员可用），`search用户` 退化到本群成员，`search消息` 退化到最近 100 条本地筛选；其余社区搜索给出「需要用户令牌」的可读提示，不会崩也不会编造。

## 原生工具调用泄漏兜底（DSML / tool_call / JSON）

DeepSeek-V4.1-Flash 在长上下文/工具较多的对话里偶尔不按 `:[>` 协议输出，而是吐出它训练里的原生 function-call 文本（实测：`<｜DSML｜ calls><｜DSML｜ invoke name="search"><｜DSML｜ parameter name="message">头像 @643</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>`，或 `<tool_call>{"name":"avatar","arguments":{"name":"…"}}</tool_call>`、整条 JSON `{"name":…,"arguments":…}`）。处理链路：

1. **提示词强约束**：系统提示词明确「只能用 `:[>工具名参数`，不要输出 `<｜DSML｜invoke…>` / `<tool_call>` / JSON 原生调用」，并给出按场景选工具的速查表。
2. **回复接住**（`src/bot.js` → `format.js: convertNativeToolCalls`）：`_ask` 拿到回复后立即识别 DSML / `<tool_call>` / 整条 JSON 调用，转换为标准的 `:[>工具名参数`（工具名做常见别名归一，JSON 参数扁平化成协议格式），再进入正常工具循环；调用之外的正文保留。
3. **出站兜底**（`cleanOutgoingText`）：任何漏网的 DSML 包裹/片段都不会发到群里（宁可这条不发，也不发乱码）。
4. 测试：`test/tools-live.test.mjs` 覆盖 DSML 两种形态、`<tool_call>`、JSON、正常文本不受影响，以及端到端「模型吐 DSML → 接住 → 执行 avatar → 头像真的发出、群里无乱码」。

## 会话可用性：机器人被移出群 / 群删除 / 被禁用

Kuke Bot API 对「机器人不在的会话」返回 `404 Bot is not installed in this conversation`，群被删时返回 `404 Conversation not found`，机器人被禁用时 `GET /conversations/{id}` 返回 `bot_enabled: false`（或 403）。以前每次刷新/工具调用都会打一次并刷 WARN；现在统一治理（`KukeDriver` 内 `conversationHealth`）：

- **错误分类**：`api()` 把失败归类为 `bot_not_installed` / `conversation_not_found` / `bot_disabled` 等，带 `err.status / err.code / err.detail`。
- **连续失败计数**：同一会话失败（无论来自控制台轮询、工具调用还是事件）按会话累计 `failCount`；1 次失败只记一条 warn，**连续 2 次**（`missingThreshold=2`）后标记为 `missing` / `disabled`。
- **标记后冷却**：进入冷却（默认 10 分钟；到期后探测仍失败则退避翻倍，封顶 60 分钟）。冷却期内所有 `/bot-api/conversations/{id}...` 请求（`getConversationContext` / `getGroupTitle` / `getMembers` / `getMessages` / 发消息 / 工具调用）**在 `api()` 层直接短路**，不再请求上游、不再打告警；只留一条「会话 X 机器人不在该会话（连续 N 次…）：已停止主动查询 10 分钟」的说明。
- **列表接口是权威清单**：`/bot-api/conversations` 一次返回机器人在的全部会话（含群名/头像/人数/类型）；`GroupProfiles.refreshMany` 先用它更新资料，清单里没有的历史会话才逐个确认（并同样走计数/冷却）。`bot.groups` 在控制台状态轮询时惰性刷新，冷却中的会话不触发任何上游请求。
- **事件驱动更新**：`bot.removed` / `group.member.removed`（仅被移出者是机器人自己）/ `bot.disabled` / `group.deleted` 等事件 → 立即标记不可用（保留 state 历史）；收到该会话的其它 WS 事件或安装/重新启用事件（`bot.installed` / `bot.enabled` 等）→ 自动恢复。
- **自动恢复**：冷却到期后再查成功、`/bot-api/conversations` 列表重新包含它、`bot_enabled` 回到 true，或控制台「重新检测」成功 → 记一条 info 恢复日志并恢复正常；累计不可用次数 `totalFailures` 保留用于展示。
- **控制台展示**（`GET /api/status` 每个会话带 `link` + `conversationUnavailable`）：
  - 群聊列表：不可用会话置灰，状态徽章「不可用」，预览显示原因 + 累计次数；筛选条多出「不可用 `N`」。
  - 聊天区顶部：红色原因标签、冷却倒计时（每秒刷新，到期显示「即将自动重试」）、累计不可用次数、连续失败次数、历史消息条数、「重新检测」按钮；底部输入区被禁用并提示原因。
  - 群详情抽屉：「会话可用性」区展示当前状态、原因、连续/累计次数、最近检测（含 HTTP 状态码）、下次自动重试时间，以及「重新检测」按钮。
- **控制台 API**：`POST /api/sessions/:id/recheck` —— 清掉冷却后立刻重查一次；若仍失败直接确认不可用并重新进入冷却（不会因为只失败 1 次而卡在中间态）。`GET /api/sessions/:id/info` 对不可用会话不再请求上游，直接返回已有资料 + `link` / `linkReason` / `conversationUnavailable`。
- `GET /api/status` 与 `/api/models` 不变；会话对象新增 `link`（`{status, unavailable, failCount, totalFailures, lastError, lastStatus, lastCheckedAt, missingSince, nextCheckAt, cooldownMs}`）与 `conversationUnavailable`。

## 目录结构

```
src/
  cli.js            入口（--demo 本地演示 / KukeChat WS），启动横幅与就绪检查
  bot.js            XCAIBot + Session：事件处理、队列合批、工具循环、回声续发、自动降级、观测数据、每群设置、状态持久化
  ai.js             后端：GLMBackend（chatglm）/ AmdBackend（AMD API）/ QianwenBackend / YuanbaoBackend + 规则与能力画像
  providers.js      提供方/模型/思考档位注册表（单一事实来源）
  openai-compat.js  AMD OpenAI 兼容客户端（视觉 data URL、reasoning_effort、429 解析、退避重试、401 熔断、共享限流）
  api-limiter.js    共享限流器（FIFO 串行、最小间隔、429 暂停窗口）+ parseRetryAfterMs
  config.js         默认配置 / .env 加载 / 环境别名 / 数值与布尔归一
  config-schema.js  控制台配置 schema（字段 specs、校验、脱敏配置视图）
  group-profiles.js 群资料缓存（群名/头像/简介/人数）
  state-migrate.js  状态 schema v2 迁移（纯函数、幂等）
  statesync.js      state 合并与远端同步（合并前先迁移）
  console.js        控制台 HTTP API + SSE（静态 UI 从 console-ui/ 托管）
  console-ui/       前端构建产物：index.html（源码在 console-web/）
  kuke.js           KukeChat 驱动（Bot API + WebSocket + 重连 + 上下文/成员/群文件/社区接口）
  chatglm/          GLM 网页协议客户端（凭证池、会话、流式解析、图片上传）
  qianwen-web.js    千问国内版客户端（Cookie + XSRF，SSE）
  yuanbao-web.js    腾讯元宝客户端（签名头快照，SSE）
  tools.js          工具注册表与执行器（时间/在线/用户/群信息/成员/历史/表情/图片/撤回/思考/文件/CCW/组队/广场/Python）
  format.js         Kuke 消息格式化、Markdown 识别、安全拦截判定、humanizeMessageContent
  drivers.js        DemoDriver（本地演示）
  logger.js         分级日志 + 环形缓冲 + 订阅 + 脱敏
  github-sync.js    GitHub 私密 Gist state 同步
  pyrunner.js       Pyodide Python 执行器
  index.js          库导出
assets/
  系统提示词.txt / 系统提示词.legacy.txt / tools.txt / 兜底回复.txt / 限流提示.txt / 宣传.txt
test/               node --test 测试（amd / providers / config-schema / fallback / console / bot / prompt / context / thinking / qianwen / yuanbao / …）
tools/              登录与探测脚本（qianwen-login / yuanbao-login / import-token-from-browser / probe-* 等）
```

---

## 测试

```bash
npm test
```

- 用例全部使用 `test/.state` 临时目录与 `XCAI_IGNORE_RUNTIME=1`，`NODE_TEST_CONTEXT` 下 `.env` 里的真实 AI Key / 模型 / 主提供方配置不会注入测试进程，**绝不写生产 `.state/state.json`**。
- `test/amd.test.mjs`：思考映射、图片内联、429 退避/暂停/上限抛错、401 熔断、多模型接力、AmdBackend 多轮/视觉/回滚、主通道端到端与自动降级、capacity 429 快速降级与粘性降级窗口、默认模型/降级链（GLM → DS → Hy4.1-flash）、控制台模型目录与连通性测试。
- `test/session-features.test.mjs`：每群 lastSeenMessageId 游标与真正的清空记忆、低活跃群节流（触发条件/活跃期/6 分 7 秒回落/群隔离）、2 秒滑动防抖合批与最长等待、点赞/撤回/成员变动静默可见、降级链接力（GLM→DS→Hy4.1-flash）。
- `test/advanced-features.test.mjs`：工具/文字交错解析与按序发送、引用补全与 `<quote>`、失效群扫描与彻底清数据（墓碑防同步复活）、按会话剔除主模型的降级链、切模型补最近群聊、搜索新分页、群等级/账号等级区分（群等级放发送者后、不贴消息末尾）、红包可见但不可领、edit/unreact/message 工具、拟人化清洗。
- `test/providers.test.mjs`：注册表/别名、思考别名、`ApiLimiter`、`parseRetryAfterMs`、`migrateState`、配置 schema、`GroupProfiles`。
- `test/config-schema.test.mjs`：配置热更新与 `runtime.json`、schema 校验、旧 state 加载/导入迁移、AST 守卫（运行期/前端无旧提供方字样）、`.env` 测试隔离、`RUNTIME_CONFIG_KEYS`。
- `test/fallback.test.mjs`：网页主模型 429 → AMD 自动降级（能力画像正确、图片随行、降级补记、观测数据）、降级也失败走冷却。
- `test/tools-search.test.mjs` / `test/tools-live.test.mjs`：`avatar` / `user` / `ccw` / `search`（统一搜索、消息 @发送者、无令牌退化、关键词参数清洗、CCW 作品/作者作品/创作者/热词/社区总览）、消息带用户 ID、进群事件资料、会话可用性（连续 404 计数/冷却/恢复/列表清单/「重新检测」）。
- `test/console.test.mjs` / `test/bot.test.mjs` / `test/prompt.test.mjs` / `test/context.test.mjs` / `test/thinking.test.mjs` / `test/qianwen.test.mjs` / `test/yuanbao.test.mjs` 等原有覆盖同步更新。

---

## 部署提示（Render 等）

- 无持久盘时凭证与会话状态要通过环境变量注入；有持久卷时把 `XCAI_STATE_DIR` 指到卷目录。
- 平台只暴露一个端口时设 `PORT` / `HEALTH_PORT` 并设 `XCAI_CONSOLE=1`：`/healthz` 回健康 JSON，其余路径走控制台（**务必设 `XCAI_CONSOLE_PASSWORD`**）。
- 推荐用 GitHub 私密 Gist（`XCAI_STATE_GH_TOKEN` + `XCAI_STATE_GH_GIST`）在本地与云端之间同步 state，避免把控制台直接暴露公网。
- 启动时会自动校验 AMD Key / 网页凭证；主通道缺凭证会明确打印提示并按可用通道临时回退（配好 Key 重启即恢复）。
