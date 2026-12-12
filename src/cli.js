#!/usr/bin/env node
/**
 * XCAI 群聊机器人入口
 *
 *   node src/cli.js                        # 云端：KukeChat WebSocket + GLM-5.4
 *   node src/cli.js --demo                 # 本地命令行模拟群聊
 *   node src/cli.js --demo "小明：@XCAI 你好"  # 本地一句话测试
 */
import readline from 'node:readline/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stdin as input, stdout as output } from 'node:process';
import { XCAIBot } from './bot.js';
import { DemoDriver } from './drivers.js';
import { KukeDriver } from './kuke.js';
import { loadConfig } from './config.js';
import { createLogger, maskSecret } from './logger.js';

async function main() {
  const args = process.argv.slice(2);
  const demo = args.includes('--demo');
  const config = loadConfig({ chatDriver: demo ? 'demo' : 'kuke' });
  const logger = createLogger({ level: config.logLevel, tag: 'XCAI' });

  if (!config.chatglmRefreshToken && !config.chatglmCookieString) {
    logger.error('缺少 GLM 登录凭证：请设置 CHATGLM_REFRESH_TOKEN（或 CHATGLM_COOKIE_STRING）');
    process.exit(1);
  }
  if (!demo && !config.botKey) {
    logger.error('缺少机器人 Key：请设置 XCAI_BOT_KEY（或 KUKE_BOT_KEY）。本地测试可用 --demo');
    process.exit(1);
  }

  // 启动横幅（敏感信息脱敏）
  console.log('');
  logger.info('════════ XCAI Bot 启动 ════════');
  logger.info(`AI 服务   : chatglm.cn  ${config.model} / 思考 ${config.thinking}`);
  logger.info(`GLM 凭证  : ${maskSecret(config.chatglmRefreshToken || config.chatglmCookieString)}`);
  logger.info(`运行模式  : ${demo ? '本地演示 (demo)' : `KukeChat (${config.kukeApiBase})`}`);
  logger.info(`联网搜索  : ${config.isNetworking ? 'GLM 自带联网（is_networking）' : '关闭'}`);
  logger.info(`自主续发  : 最多 ${config.echoLimit} 条 / ${Math.round((config.echoWindowMs || 90000) / 1000)}s 内`);
  logger.info(`消息合批  : ${config.batchMs ? `${config.batchMs}ms 窗口（文字+图片并成一轮）` : '关闭'}`);
  logger.info(`日志级别  : ${config.logLevel}（XCAI_LOG_LEVEL=debug 看原始事件）`);
  logger.info(`状态文件  : ${config.stateFile}`);
  logger.info(`限流降级  : ${config.fallbackKey ? `OpenAI 兼容备用通道 ${config.fallbackModels.join(' → ')}（主对话 429 时自动顶上）` : '未配置（XCAI_FALLBACK_BASE/KEY，限流时走冷却等待）'}`);
  if (!demo) logger.info(`机器人Key : ${maskSecret(config.botKey)}`);
  logger.info('════════════════════════════════');
  console.log('');

  const bot = new XCAIBot({ ...config, logLevel: config.logLevel });

  if (demo) {
    const driver = new DemoDriver();
    await bot.attachDriver(driver);
    const inline = args.find((a) => !a.startsWith('--'));
    if (inline) {
      const m = inline.match(/^(.+?)：(.*)$/);
      await driver.userSay(m ? m[2] : inline, m ? m[1] : '小明');
      return;
    }
    logger.info('交互式演示：输入「小明：@XCAI 你好」，Ctrl+C 退出');
    const rl = readline.createInterface({ input, output });
    rl.setPrompt('群友> ');
    rl.prompt();
    rl.on('line', async (line) => {
      if (!line.trim()) return rl.prompt();
      const m = line.match(/^(.+?)：(.*)$/);
      await driver.userSay(m ? m[2] : line, m ? m[1] : '小明');
      rl.prompt();
    });
    return;
  }

  // 云端：KukeChat WebSocket
  const driver = new KukeDriver({
    botKey: config.botKey,
    apiBase: config.kukeApiBase,
    wsUrl: config.kukeWsUrl,
      log: logger.child('Kuke'),
  });
  await bot.attachDriver(driver);   // 绑定事件回调（connect 前）

  // Key 自检：能省掉"WS 一直连不上但不知道是 key 错了"的排查时间
  try {
    const me = await driver.getMe();
    const botInfo = me?.bot || me || {};
    const convCount = Array.isArray(me?.conversations) ? me.conversations.length : 0;
    logger.info(`机器人身份 : ${botInfo.name || botInfo.nickname || '?'} (#${botInfo.id ?? '?'}) · 已安装 ${convCount} 个会话`);
  } catch (e) {
    logger.warn(`机器人 Key 自检失败：${e.message.slice(0, 160)}`);
    logger.warn('  → 去 KukeChat 后台确认 Key，或 POST /bots/{id}/rotate-key 重置后写回 .env');
  }

  driver.connect();                 // 建连 + 自动重连 + 心跳

  const shutdown = async (sig) => {
    logger.info(`收到 ${sig}，正在关闭…`);
    try { await bot.saveState(); } catch {}   // 最后一次落盘：确保 GLM 会话 id 不丢
    driver.close();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 平台健康检查端口（Hugging Face Spaces 等）：设了 PORT/HEALTH_PORT 就开一个
  // 只回 200 的小 HTTP 服务，让容器平台知道"活着"不被杀。机器人逻辑不受影响。
  const healthPort = Number(process.env.HEALTH_PORT || process.env.PORT || 0);
  if (healthPort > 0) {
    const { createServer } = await import('node:http');
    createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, uptime: Math.round(process.uptime()), sessions: bot.sessions.size }));
    }).listen(healthPort, () => logger.info(`健康检查端口 : ${healthPort}（平台保活用）`));
  }

  logger.info('已启动，等待群消息事件（Ctrl+C 退出）');
  await new Promise(() => {}); // 常驻
}

// 只有"直接运行这个文件"才启动。
// 光 import 一下就跑起来的话，做语法检查/写工具脚本时会悄悄多开一个实例，
// 两个实例同时收同一条消息 → 群里每条回复都发两遍（真实踩过）。
const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (entry === import.meta.url) {
  main().catch((e) => {
    console.error('[XCAI] 启动失败:', e.stack || e.message);
    process.exit(1);
  });
}

export { main };
