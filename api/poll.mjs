/**
 * Vercel Serverless 轮询入口：GET /api/poll
 *
 * 为什么是这个形态：Vercel 是 Serverless，**撑不起 WebSocket 长连接**。
 * 所以 Vercel 部署走「轮询模式」——每次触发时用 REST 把各会话的新消息拉回来
 * 交给同一套机器人逻辑处理，处理完立即返回。
 *
 * 触发方式（二选一）：
 * 1. vercel.json 里的 cron（Hobby 免费版 cron 粒度是"天"，基本没用；
 *    Pro 支持每分钟 —— 见 vercel.json，已配置 * * * * *，Pro 直接生效）
 * 2. 免费外部定时器（cron-job.org 等）每分钟 GET 一次本端点 —— Hobby 也行
 *
 * 状态持久化：Serverless 文件系统是临时的，.state 存 /tmp 会在冷启动后丢——
 * 丢的后果只是 GLM 会话 id 重开（记忆从头开始）+ 私聊宣传重发一次，功能不坏。
 * 想保记忆请挂外部存储（如 Vercel KV / Upstash Redis），XCAI_STATE_DIR 指向可写目录即可。
 */
import { loadConfig } from '../src/config.js';
import { XCAIBot } from '../src/bot.js';
import { KukeDriver } from '../src/kuke.js';
import { createLogger } from '../src/logger.js';

// 同一容器实例热复用（Fluid compute 下进程可能保活），省掉重复加载状态
let cached = null;

async function pollOnce() {
  const config = loadConfig();
  if (!config.botKey) {
    return { ok: false, error: '未配置 XCAI_BOT_KEY' };
  }
  const logger = createLogger({ level: 'info', tag: 'Vercel' });

  if (!cached) {
    const bot = new XCAIBot({ ...config, logLevel: 'quiet' });
    const driver = new KukeDriver({
      botKey: config.botKey,
      apiBase: config.kukeApiBase,
      wsUrl: config.kukeWsUrl,
      log: (...a) => logger.info('[Kuke]', ...a),
    });    await bot.attachDriver(driver);
    cached = { bot, driver };
    logger.info('Vercel 轮询实例已初始化');
  }
  const { bot, driver } = cached;

  // 注意：这里不 connect() WebSocket —— 轮询模式纯 REST
  const conversations = await driver.listConversations();
  let processed = 0;
  for (const conv of conversations) {
    const cid = conv.id ?? conv.conversation_id;
    if (!cid) continue;
    const last = bot.state?.lastIds?.[String(cid)];
    let msgs = [];
    try {
      msgs = await driver.getMessages(cid, 20, last ? { after: last } : {});
    } catch (e) {
      logger.warn(`拉取会话 ${cid} 新消息失败: ${e.message}`);
      continue;
    }
    // 只处理自己没发过的、比 lastId 新的文本/媒体消息（事件处理里会过滤自己的回声）
    for (const m of msgs) {
      if (last != null && Number(m.id) <= Number(last)) continue;
      try {
        await bot.handleEvent('message.created', m);
        processed += 1;
      } catch (e) {
        logger.warn(`处理消息 ${m.id} 出错: ${e.message}`);
      }
    }
  }
  try { await bot.saveState(); } catch { /* /tmp 只读也能忍 */ }
  return { ok: true, conversations: conversations.length, processed, at: new Date().toISOString() };
}

export default async function handler(req, res) {
  // 简单防护：支持 cron-key（可选，配了 XCAI_POLL_KEY 就必须 ?key= 或 header 带上）
  const config = loadConfig();
  if (config.pollKey) {
    const url = new URL(req.url, 'http://x');
    const given = url.searchParams.get('key') || req.headers['x-poll-key'];
    if (given !== config.pollKey) {
      res.status(403).json({ ok: false, error: 'bad poll key' });
      return;
    }
  }
  try {
    res.status(200).json(await pollOnce());
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
}

// Vercel 函数执行上限（Hobby 10s / Pro 60s / Fluid 最高 800s）——轮询一轮别拉太久
export const maxDuration = 30;
