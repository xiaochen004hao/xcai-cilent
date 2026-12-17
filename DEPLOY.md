# 免费部署教程（2026-12 更新）

本机器人是 **Node.js + WebSocket 长连接**架构：进程要 7×24 常驻，主动连 `wss://chat-api.kuke.ink` 收消息。
所以选平台的唯一标准是「能不能一直跑着一个进程」，能跑就功能 100%，不能跑就只能退化成轮询。

| 方案 | 形态 | 实时性 | 成本 | 状态持久 |
|---|---|---|---|---|
| **A. Render 免费实例 + UptimeRobot 保活**（当前推荐，已实测） | 长连接 | 毫秒级 | 免费 | ❌ 重启丢 |
| **B. Oracle Cloud Always Free**（最稳） | 长连接 | 毫秒级 | 免费（需绑卡验证） | ✅ 可持久 |
| C. Vercel 轮询 + 外部定时器 | 轮询 | 最多 1 分钟延迟 | 免费 | ❌ 冷启动丢 |

> 2026 年已经失效的路子见文末「不可用方案」，别再照旧教程折腾。

---

## 方案 A：Render 免费 Web Service + UptimeRobot 保活（推荐）

**原理**：仓库自带 `Dockerfile`，Render 免费实例直接跑容器，WebSocket 正常开。
唯一问题是免费实例 **15 分钟没有入站请求就休眠**——休眠会断开 WebSocket，机器人失联。
用一个每 5 分钟的 HTTP 监控持续请求健康端点即可续命，实例就一直活着。

**步骤**：

1. 把整个项目推到 GitHub（`.env` 不要传，`.gitignore` 已排除；`.state`、`node_modules` 同样被排除）
2. Render 控制台 → `+ New` → **Web Service** → 连接 GitHub 仓库
3. 表单填写：
   - **Language**：自动识别为 `Docker`（根目录有 `Dockerfile`）
   - **Branch**：`main`
   - **Region**：`Singapore（Southeast Asia）`，国内访问延迟最低
   - **Instance Type**：`Free`（0.1 CPU / 512 MB）
   - **Health Check Path**：`/healthz`（固定回健康 JSON；开了控制台时 `/` 是控制台页面）
   - **Auto-Deploy**：`On Commit`
4. **Environment Variables** 只填必填项：
   - `XCAI_BOT_KEY` = 机器人 Key（`kcb_li…`）
   - `CHATGLM_REFRESH_TOKEN` = chatglm 的 refresh token（`.env` 里的值）
   - 可选 `XCAI_LOG_LEVEL=info`（不设默认会刷 debug 日志）
   - **不要设 `PORT`**：Render 自动注入，`src/cli.js` 会读它并起健康检查端口
5. 点 **Deploy Web Service**，等状态变 `Live`
6. 浏览器访问 `https://你的服务名.onrender.com/healthz`，返回 `{"ok":true,"uptime":…,"sessions":…}` 即成功
7. **接保活监控（必做）**：[UptimeRobot](https://uptimerobot.com) 免费版 → 新建 HTTP(s) 监控：
   - URL：`https://你的服务名.onrender.com/healthz`（注意别把中文标点复制进去）
   - 间隔：**5 分钟**（免费版最快值，必须小于 15 分钟休眠阈值）
   - 保存后状态为 **Up** 即完成
8. 看 Render 的 **Logs** 确认：`机器人身份 : XCAI (#…)`、`健康检查端口 : …`、`已启动，等待群消息事件`

**已知限制**：
- **750 实例小时/月**：单实例跑满一个月约 730 小时，刚好够；别在同一 workspace 再开第二个免费服务
- **休眠**：监控停掉 15 分钟后实例就睡，机器人失联；监控是必需品不是可选项
- **重启丢状态**：免费实例的文件系统在重启/重部署/休眠后清空，`.state` 丢失 → GLM 会话记忆从头开始、私聊宣传重发一次；功能不坏，只是“失忆”。
  **想不丢**：优先用 **GitHub 私密 Gist 同步**（见 README「本地 ↔ 云端 state 同步」）：本机和 Render 都配 `XCAI_STATE_GH_TOKEN` + 同一个 `XCAI_STATE_GH_GIST`（首次本机启动自动创建 Gist，日志里有 id），启动先拉取合并再连 WS、每 60s 同步。也可以改用本机控制台 HTTP 端点（隧道暴露 7788 + `XCAI_STATE_SYNC_URL/TOKEN`）。注意同一时间只能有一个实例在收消息（本机和 Render 二选一在线，否则双回复）
- 免费实例可能被平台随时重启（`KukeDriver` 自带重连，不用管）

**常见问题**：
- **Build 卡在 `npm install`**：`package-lock.json` 里依赖地址锁到了 `registry.npmmirror.com`，海外节点可能超时。改用官方源重新生成锁文件再推：
  `npm config set registry https://registry.npmjs.org` → 删掉 `package-lock.json` → `npm install --package-lock-only`
- **Live 但机器人不回话**：看 Logs 是否 `机器人 Key 自检失败`，多半是 Key 复制带了空格或已被重置
- **进程反复重启（OOM）**：512 MB 偏紧，可在 Render 提升实例规格（付费档）

### 千问 / 元宝凭证（云端没有持久盘）

本地是运行 `npm run qianwen:login` 导出 `.state/qianwen-session.json` 后自动加载；
**Render 上的文件系统是临时的，放进镜像或挂目录都会在重启后消失**，所以凭证必须走环境变量。

千问（只需两条，`XSRF-TOKEN` 与 `b-user-id` 会从 Cookie 里自动解析）：

```
XCAI_MAIN_PROVIDER=qianwen-web
XCAI_QIANWEN_COOKIE=本地 .state/qianwen-session.json 里的 cookie 整串
XCAI_QIANWEN_USER_ID=本地 .state/qianwen-session.json 里的 userId
```

本地取值的命令：

```powershell
$s = Get-Content .state\qianwen-session.json -Raw | ConvertFrom-Json
$s.cookie      # 填 XCAI_QIANWEN_COOKIE
$s.userId      # 填 XCAI_QIANWEN_USER_ID
```

元宝同理：`XCAI_YUANBAO_COOKIE` + `XCAI_YUANBAO_HEADERS`（后者是 JSON 字符串）+ `XCAI_MAIN_PROVIDER=yuanbao-web`。
凭据缺失时 `src/cli.js` 只告警并自动回退到 chatglm，机器人不会挂，但主模型不是你要的那个。

### 运行期控制台（Render 上打不开的原因）

控制台默认监听 `127.0.0.1:7788`，那是**容器内部**地址；Render 只把 `$PORT` 暴露到公网，所以 `127.0.0.1:7788` 永远连不上。
现在的实现是：只要同时存在 `PORT` 和控制台开关，控制台就**挂到平台同一个公网端口**上：

```
XCAI_CONSOLE=1
XCAI_CONSOLE_PASSWORD=换一个足够强的口令
```

保存后访问 `https://你的服务名.onrender.com/` 就是控制台登录页，`/healthz` 仍回健康 JSON（监控继续用这个）。
控制台暴露在公网，**必须设强密码**；不设的话每次重启会换一个随机密码（只能从 Logs 里抄，很麻烦）。
本地开发不设 `PORT` 时，控制台照旧单独监听 `7788`。

---

## 方案 B：Oracle Cloud Always Free（最稳，需绑卡验证）

Oracle 有 "Always Free" 档：AMD 微型机（1C1G）+ ARM（最高 4C24G），**永久免费**，不扣款，只需绑卡验证。
这是三档里唯一「功能完整 + 状态持久 + 真免费 + 无休眠」的，代价是注册和开机要花点时间。

1. [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) 注册（需要一张信用卡做验证）
2. 开一台 Ubuntu 实例（机器人只发出站连接，入站安全组不用开）
3. SSH 上去装 Docker：`curl -fsSL https://get.docker.com | sh`
4. 传项目上去（`git clone` 你的仓库），然后：

```bash
docker build -t xcai .
docker run -d --restart=always --env-file .env -v xcai-state:/data xcai
```

`Dockerfile` 里已设 `XCAI_STATE_DIR=/data`，挂上卷后 GLM 会话 id、轮换后的 token 都不会丢。
看日志：`docker logs -f <容器id>`，出现 `已启动，等待群消息事件` 即成功。

---

## 方案 C：Vercel 轮询（免费，但有 1 分钟延迟）

**原理**：Vercel 是 Serverless，撑不起常驻 WebSocket。`GET /api/poll` 每次被触发时用 REST 把各会话新消息拉回来处理。

**⚠️ 先改配置**：Vercel **Hobby 计划的 cron 最小间隔是「每天一次」**，仓库里 `vercel.json` 的 `* * * * *` 会让**部署直接失败**。
用免费版必须先删掉 `vercel.json` 里的整个 `crons` 字段（Pro 用户可保留）。

**步骤**：

1. 删掉 `vercel.json` 的 `crons` 后推 GitHub
2. Vercel → `Add New → Project` → 选中仓库 → `Deploy`
3. 环境变量：
   - `XCAI_BOT_KEY`
   - `CHATGLM_REFRESH_TOKEN`
   - `XCAI_POLL_KEY`（强烈建议，否则任何人都能刷你的端点）
4. 重新 Deploy 让变量生效，访问 `https://你的域名/api/poll?key=你的POLL_KEY`，看到 `{"ok":true,...}` 即成功
5. 接外部定时器（每 1 分钟 GET 上面这个地址）：
   - [cron-job.org](https://cron-job.org) 免费
   - 或 Cloudflare Workers Cron Trigger（免费账户 5 个，最小间隔 1 分钟，更稳）

**体验代价**：
- 消息最多等近 60 秒才被处理；模型多轮续发时，**每续一句都要再等一分钟**
- 多个群、多人同时说话会被合批处理，回复顺序可能乱
- `.state` 在临时目录，冷启动后 GLM 会话记忆重置；**GLM 凭证轮换结果会丢，每隔几天要把本地 `.state/state.json` 里的新 token 更新到 Vercel 环境变量**
- Hobby 计划条款仅限个人非商业用途

---

## 不可用方案（2026-12 核实）

| 平台 | 结论 |
|---|---|
| **Hugging Face Docker Spaces** | 2026 年起 Gradio/Docker Space 需要 **PRO 付费**，免费账号只能开 static 和 2 个 ZeroGPU Gradio |
| **goormIDE / goorm.io** | 2025-10-30 已整体关停；接替产品 Arkain 免费仅 50 credits/月（micro 规格约 25 小时），不够常驻 |
| **PythonAnywhere** | 只有 Python 运行时，无 Node，免费版也无常驻进程 |
| **Fly.io** | 新账号已无免费额度，仅 $1 试用信用 |
| **Railway Free** | 每月 $1 额度，约等于 6 天 0.5GB 内存 |
| **Google Cloud Run** | 免费额度按请求计费，常驻约 200 小时就耗尽，且需账单账户 |
| **Koyeb Free** | 0.1 vCPU / 512 MB，1 小时无流量缩容到 0，无持久卷，跑本机器人很吃力 |
| **ClawCloud Run** | 免费额度（$5/月）本身可用，但国内网络经常打不开控制台，能否注册看线路 |

---

## 选择建议

- **现在想免费跑起来** → 方案 A（Render + UptimeRobot），已实测跑通，5 分钟上线，接受重启失忆
- **要长期稳定、不想管监控** → 方案 B（Oracle VPS），一劳永逸
- **只要偶尔能用、能接受 1 分钟延迟** → 方案 C（Vercel 轮询）
