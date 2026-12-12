# 免费部署教程

本机器人是 **Node.js + WebSocket 长连接**架构，部署形态分两类：

| 形态 | 平台 | 实时性 | 上手难度 |
|---|---|---|---|
| 长连接 | **Hugging Face Spaces**（推荐免费） / Oracle 免费 VPS / 自家电脑 | 实时 | 中 |
| 轮询 | **Vercel**（`api/poll.mjs` 已内置） | 取决于触发间隔（建议 1 分钟） | 低 |

> ❌ PythonAnywhere 跑不了：只支持 Python，没有 Node.js 运行时，免费版也无常驻进程。

---

## 方案 A：Vercel 轮询（最简单，5 分钟搞定）

**原理**：Vercel 是 Serverless，撑不起 WebSocket。`GET /api/poll` 每次被触发时用 REST 把各群新消息拉回来处理（`lastIds` 断点续拉不丢消息）。

**步骤**：

1. 把整个项目推到 GitHub 仓库（**`.env` 不要传**，`.gitignore` 已排除）
2. [vercel.com](https://vercel.com) → 用 GitHub 登录 → `Add New → Project` → 选中仓库 → `Deploy`
3. 部署页 `Environment Variables` 里添加（必填两个）：
   - `XCAI_BOT_KEY` = 你的机器人 Key（kcb_li… 那个）
   - `CHATGLM_REFRESH_TOKEN` = chatglm 的 refresh token（`.env` 里的值）
   - 可选：`XCAI_BGM_*`（降级）、`XCAI_POLL_KEY`（防别人乱刷 poll 端点）
4. 重新 Deploy 一次让环境变量生效，访问 `https://你的域名/api/poll`，看到 `{"ok":true,...}` 即成功
5. **接定时触发**（否则没人来触发它就永远不收消息）：
   - [cron-job.org](https://cron-job.org)（免费）→ 新建任务 → 每 1 分钟 → URL 填 `https://你的域名/api/poll` → 保存
   - （Vercel Pro 用户可直接用 `vercel.json` 里已配好的每分钟 cron，不用外部定时器）

**已知限制**：`.state` 存 Serverless 临时目录，冷启动后 GLM 会话 id 重开（记忆重头）、私聊宣传重发一次；GLM 凭证轮换的结果也会丢，**每隔几天要更新一次 Vercel 里的 `CHATGLM_REFRESH_TOKEN`**（从本地 `.state/state.json` 或日志里拿新值）。这是 Serverless 的固有代价，介意就用方案 B。

---

## 方案 B：Hugging Face Spaces（免费 + 实时长连接，推荐）

**原理**：HF Spaces 免费版能跑 Docker 容器（CPU 2 核 16G），WebSocket 随便开。机器人逻辑不受影响，功能 100%。

**步骤**：

1. [huggingface.co](https://huggingface.co) 注册（免费）→ 右上角头像 → `New Space`
2. Space SDK 选 **Docker**，可见性建议选 **Private**（免费额度一样用）
3. 把项目里这些文件传上去（网页端 `Files → Add file` 逐个传，或 `git clone` Space 仓库后 push）：
   `Dockerfile`、`package.json`、`package-lock.json`、`src/`、`assets/`、`tools/`、`vercel.json`（不传也行）、`README.md`
4. Space 的 `Settings → Variables and secrets` 添加 Secret：
   - `XCAI_BOT_KEY`
   - `CHATGLM_REFRESH_TOKEN`
   - `HEALTH_PORT=7860`（必须！Spaces 要求容器监听 7860 端口，否则判定容器挂了；`src/cli.js` 已支持这个变量开健康检查端口）
   - 其余可选同 `.env.example`
5. Space 自动构建 → 状态变 `Running` 后，点 `App` 页能看到健康检查返回的 JSON
6. 看 Logs 页确认：`机器人身份 : XCAI (#123)`、`WebSocket 已连接` 出现即成功

**注意事项**：
- **日志是公开的**（Private Space 只有你能看）——即便如此代码里所有 key/凭证都已脱敏（`kcb_li…Tg53` 这种形式），不会泄露
- 免费 Space **48 小时无 HTTP 访问会休眠**：机器人一直在收发 WS 消息算活跃，一般不会触发；保险起见用 cron-job.org 每 20 分钟 GET 一次 `https://你的space名.hf.space/`（健康端点返回 200 即续命）
- `.state` 同样存在容器临时层，Space 重启（重建/换硬件）会丢 GLM 会话记忆，日常重启不丢

---

## 方案 C：Oracle Cloud 永久免费 VPS（最稳，进阶）

Oracle Cloud 有"Always Free"档：1 台 AMD 微型机（1C1G）+ 4 核 ARM（24G 内存），**永久免费**，跑 Docker 绰绰有余。

1. [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) 注册（需要一张信用卡做验证，不扣款）
2. 开一台 Ubuntu 实例（记得开放出站全部、入站不用开——机器人是出站连接）
3. SSH 上去：`curl -fsSL https://get.docker.com | sh` 装 Docker
4. 传项目上去（git clone 你的 GitHub 私有仓库），`docker compose` 或 `docker run -d --env-file .env -v xcai-state:/data xcai`
5. 从此 7×24 常驻，状态持久化在卷里，什么都不丢

**这是三档里唯一"功能完整 + 状态持久 + 真免费 + 无休眠"的**，代价是注册要信用卡 + 搭建半小时。

---

## 选择建议

- **先玩起来** → 方案 A（Vercel + cron-job.org），5 分钟上线，接受记忆会重置
- **长期用、想要全部功能** → 方案 B（HF Spaces），免费拿 90% 体验
- **认真运营** → 方案 C（Oracle VPS），一劳永逸
