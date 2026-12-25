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
import { normalizeMainProvider } from './ai.js';
import { DemoDriver } from './drivers.js';
import { KukeDriver } from './kuke.js';
import { loadConfig } from './config.js';
import { createLogger, maskSecret } from './logger.js';
import { createConsoleServer } from './console.js';
import { qianwenModelLabel } from './qianwen-web.js';

function qianwenGroupLabel(gid) {
  return gid ? `${String(gid).slice(0, 8)}…（XCAI 分组）` : '未指定';
}

async function main() {
  const args = process.argv.slice(2);
  const demo = args.includes('--demo');
  const config = loadConfig({ chatDriver: demo ? 'demo' : 'kuke' });
  const logger = createLogger({ level: config.logLevel, tag: 'XCAI' });

  const providerWanted = normalizeMainProvider(config.mainProvider);
  const qianwenReady = Boolean(config.qianwenCookie && config.qianwenUserId && config.qianwenDeviceId);
  const yuanbaoReady = Boolean(config.yuanbaoCookie && Object.keys(config.yuanbaoHeaders || {}).length);
  const zaiReady = Boolean(String(config.zaiApiKey || '').trim());
  const hy4Ready = Boolean(String(config.hy4ApiKey || '').trim());
  const mainIsQianwen = providerWanted === 'qianwen-web' && qianwenReady;
  const mainIsYuanbao = providerWanted === 'yuanbao-web' && yuanbaoReady;
  const mainIsZai = providerWanted === 'zai' && zaiReady;
  const mainIsHy4 = providerWanted === 'hy4' && hy4Ready;
  if (!mainIsQianwen && !mainIsYuanbao && !mainIsZai && !mainIsHy4 && !config.chatglmRefreshToken && !config.chatglmCookieString) {
    logger.error('缺少 GLM 登录凭证：请设置 CHATGLM_REFRESH_TOKEN（或 CHATGLM_COOKIE_STRING），或改用 XCAI_MAIN_PROVIDER=qianwen-web / yuanbao-web / zai / hy4（Z.AI 需 ZAI_API_KEY，Hy4 需 HY4_API_KEY）');
    process.exit(1);
  }
  if (providerWanted === 'qianwen-web' && !qianwenReady) {
    logger.warn('XCAI_MAIN_PROVIDER=qianwen-web 但未配置千问国内版凭证（运行 npm run qianwen:login 导出 .state/qianwen-session.json），本次回退为 chatglm 主模型');
  }
  if (providerWanted === 'yuanbao-web' && !yuanbaoReady) {
    logger.warn('XCAI_MAIN_PROVIDER=yuanbao-web 但未配置元宝凭证（运行 npm run yuanbao:login 导出 .state/yuanbao-session.json），本次回退为 chatglm 主模型');
  }
  if (providerWanted === 'zai' && !zaiReady) {
    logger.warn('XCAI_MAIN_PROVIDER=zai 但未配置 Z.AI API Key（ZAI_API_KEY），本次回退为 chatglm 主模型');
  }
  if (providerWanted === 'hy4' && !hy4Ready) {
    logger.warn('XCAI_MAIN_PROVIDER=hy4 但未配置 AMD Hy4 API Key（HY4_API_KEY），本次回退为 chatglm 主模型');
  }
  if (!demo && !config.botKey) {
    logger.error('缺少机器人 Key：请设置 XCAI_BOT_KEY（或 KUKE_BOT_KEY）。本地测试可用 --demo');
    process.exit(1);
  }

  // 启动横幅（敏感信息脱敏）
  console.log('');
  logger.info('════════ XCAI Bot 启动 ════════');
  if (mainIsQianwen) {
    logger.info(`AI 服务   : 千问国内版 (www.qianwen.com → chat2.qianwen.com) ${qianwenModelLabel(config.qianwenModel)} / 思考 ${config.thinking}`);
    logger.info(`千问凭证  : 用户 ${maskSecret(config.qianwenUserId)} · 设备 ${maskSecret(config.qianwenDeviceId)} · Cookie ${config.qianwenCookie.length} 字符 · 分组 ${qianwenGroupLabel(config.qianwenGroupId)}`);
  } else if (mainIsYuanbao) {
    logger.info(`AI 服务   : 腾讯元宝 (yuanbao.tencent.com) DeepSeek 思考模式 / 思考 ${config.thinking}`);
    logger.info(`元宝凭证  : Cookie ${config.yuanbaoCookie.length} 字符 · 签名头 ${Object.keys(config.yuanbaoHeaders || {}).length} 项 · 模型 ${config.yuanbaoChatModelId}`);
  } else if (mainIsZai) {
    logger.info(`AI 服务   : Z.AI 开放平台 (${config.zaiBase}) ${config.zaiModel || 'glm-4.7-flash'} / 思考 ${config.thinking}`);
    logger.info(`Z.AI 凭证 : ${maskSecret(config.zaiApiKey)}`);
  } else if (mainIsHy4) {
    logger.info(`AI 服务   : AMD GPU Cloud (${config.hy4Base}) ${config.hy4Model || 'Hy4-flash'} / 思考 ${config.thinking}`);
    logger.info(`Hy4 凭证  : ${maskSecret(config.hy4ApiKey)}`);
  } else {
    logger.info(`AI 服务   : chatglm.cn  ${config.model} / 思考 ${config.thinking}`);
    logger.info(`GLM 凭证  : ${maskSecret(config.chatglmRefreshToken || config.chatglmCookieString)}`);
  }
  logger.info(`运行模式  : ${demo ? '本地演示 (demo)' : `KukeChat (${config.kukeApiBase})`}`);
  logger.info(`联网搜索  : ${config.isNetworking ? 'GLM 自带联网（is_networking）' : '关闭'}`);
  logger.info(`自主续发  : 最多 ${config.echoLimit} 条 / ${Math.round((config.echoWindowMs || 90000) / 1000)}s 内`);
  logger.info(`消息合批  : ${config.batchMs ? `${config.batchMs}ms 窗口（文字+图片并成一轮）` : '关闭'}`);
  logger.info(`日志级别  : ${config.logLevel}（XCAI_LOG_LEVEL=debug 看原始事件）`);
  logger.info(`状态文件  : ${config.stateFile}`);
  const fbParts = [];
  const fbWanted = String(config.fallbackProvider || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const fbOrder = (fbWanted.length ? fbWanted : [
    config.fallbackKey && config.fallbackBase && 'openai',
    zaiReady && !mainIsZai && 'zai',
    hy4Ready && !mainIsHy4 && 'hy4',
    qianwenReady && !mainIsQianwen && 'qianwen-web',
    yuanbaoReady && !mainIsYuanbao && 'yuanbao-web',
  ].filter(Boolean))
    .filter((x) => !(mainIsQianwen && (x === 'qianwen-web' || x === 'qianwen')))
    .filter((x) => !(mainIsZai && (x === 'zai' || x === 'z.ai' || x === 'z-ai')))
    .filter((x) => !(mainIsHy4 && (x === 'hy4' || x === 'hy4-flash' || x === 'amd')))
    .filter((x) => !(mainIsYuanbao && (x === 'yuanbao-web' || x === 'yuanbao')));
  if (fbOrder.includes('openai') && config.fallbackKey && config.fallbackBase) fbParts.push(`OpenAI 兼容(${config.fallbackModels.join('→')})`);
  if (fbOrder.some((x) => x === 'zai' || x === 'z.ai' || x === 'z-ai') && zaiReady) fbParts.push(`Z.AI(${config.zaiModel || 'glm-4.7-flash'})`);
  if (fbOrder.some((x) => x === 'hy4' || x === 'hy4-flash' || x === 'amd') && hy4Ready) fbParts.push(`Hy4(${config.hy4Model || 'Hy4-flash'})`);
  if (fbOrder.some((x) => x === 'qianwen-web' || x === 'qianwen') && qianwenReady) fbParts.push(`千问国内版(${qianwenModelLabel(config.qianwenModel)})`);
  if (fbOrder.some((x) => x === 'yuanbao-web' || x === 'yuanbao') && yuanbaoReady) fbParts.push('元宝(DeepSeek思考)');
  logger.info(`限流降级  : ${fbParts.length ? `${fbParts.join(' → ')}（主模型 429/异常时自动顶上）` : '未配置（XCAI_FALLBACK_BASE/KEY 或千问国内版凭证，限流时走冷却等待）'}`);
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
    userToken: config.kukeUserToken,
    kukeUsername: config.kukeUsername,
    kukePassword: config.kukePassword,
    maxReconnectAttempts: config.kukeMaxReconnectAttempts,
    maxReconnectDelay: config.kukeReconnectMaxDelayMs,
    probeInterval: config.kukeProbeIntervalMs,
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

  // 平台健康检查端口（Render 等）：设了 PORT/HEALTH_PORT 就开一个 HTTP 服务。
  // 控制台开启时**挂在同一个端口上**（云端只暴露一个公网端口，另开 7788 根本连不进来）：
  //   /healthz 固定回健康 JSON（给平台/监控用），其余路径交给控制台（要密码）。
  // 本地没设 PORT 时，控制台仍按 XCAI_CONSOLE_PORT 单独监听。
  const healthPort = Number(process.env.HEALTH_PORT || process.env.PORT || 0);
  const consolePort = Number(config.consolePort || 0);
  let consoleRc = null;
  if (consolePort > 0) {
    try {
      consoleRc = createConsoleServer({ bot, config, logger: logger.child('Console') });
    } catch (e) {
      logger.error(`控制台启动失败（不影响机器人）: ${e.message}`);
    }
  }

  if (healthPort > 0) {
    const { createServer } = await import('node:http');
    createServer((req, res) => {
      const pathname = String(req.url || '/').split('?')[0];
      if (consoleRc && pathname !== '/healthz') { consoleRc.handle(req, res); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, uptime: Math.round(process.uptime()), sessions: bot.sessions.size }));
    }).listen(healthPort, () => {
      logger.info(`健康检查端口 : ${healthPort}（平台保活用，/healthz 回 JSON）`);
      if (consoleRc) {
        logger.info(`控制台    : http://0.0.0.0:${healthPort}/（同端口；${config.consolePassword ? '密码见 XCAI_CONSOLE_PASSWORD' : '未设密码，本次随机密码: ' + consoleRc.password}）`);
        logger.warn('控制台已暴露在平台公网端口：请确认 XCAI_CONSOLE_PASSWORD 足够强（未设则每次重启换随机密码）');
      }
    });
  } else if (consoleRc) {
    try {
      const { host, port } = await consoleRc.listen();
      const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      logger.info(`控制台    : http://${shown}:${port}（${config.consolePassword ? '密码见 XCAI_CONSOLE_PASSWORD' : '未设密码，本次随机密码: ' + consoleRc.password}）`);
      if (config.consoleHost === '0.0.0.0') {
        logger.warn('控制台监听 0.0.0.0（可被外网访问）：请确认 XCAI_CONSOLE_PASSWORD 足够强，或只通过隧道/反代暴露');
      }
    } catch (e) {
      logger.error(`控制台启动失败（不影响机器人）: ${e.message}`);
    }
  }
  if (!config.stateSyncToken && config.stateSyncUrl) {
    logger.warn('已配 XCAI_STATE_SYNC_URL 但缺少 XCAI_STATE_SYNC_TOKEN：同步端点会拒绝，请两端配同一个 token');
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
