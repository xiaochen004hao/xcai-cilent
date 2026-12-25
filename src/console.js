/**
 * 本地运行期控制台（零外部依赖：node:http + 原生 HTML/JS）。
 *
 * 功能：
 *  - 密码登录（XCAI_CONSOLE_PASSWORD，未配置则启动时随机生成并打印在日志）
 *  - 会话列表/消息记录查看、暂停自动回复（人工接管）、手动以机器人身份发消息、
 *    模拟群友消息（注入事件测试）、解除限流、清空群会话记忆、切换本群思考档位
 *  - 配置热修改（白名单字段，落盘 .state/runtime.json）
 *  - 实时日志（SSE）
 *  - state 导出/导入 + 与云端（Render）同步端点：POST /api/state/sync
 *
 * 默认只监听 127.0.0.1。要让 Render 连进来需设 XCAI_CONSOLE_HOST=0.0.0.0 并用隧道/反代暴露，
 * 同时配置 XCAI_STATE_SYNC_TOKEN（同步端点只认这个 token 或控制台登录态）。
 */
import { qianwenModelLabel } from './qianwen-web.js';
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recentLogs, subscribeLogs, preview } from './logger.js';
import { mergeStates } from './statesync.js';
import { humanizeMessageContent } from './format.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_FILE = path.join(__dirname, 'console-ui.html');
const COOKIE = 'xcai_console';
const BODY_LIMIT = 6 * 1024 * 1024; // 6MB：够导入整个 state

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

export function createConsoleServer({ bot, config = bot.config, logger = bot.log } = {}) {
  const generated = !config.consolePassword;
  const password = String(config.consolePassword || randomBytes(5).toString('hex'));
  const tokens = new Map(); // token -> expiresAt
  const attempts = new Map(); // ip -> { n, resetAt }
  let server = null;
  let port = 0;

  const log = (level, msg) => logger?.[level]?.(msg);

  function isAuthed(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token) return false;
    const exp = tokens.get(token) || 0;
    if (exp < Date.now()) { tokens.delete(token); return false; }
    return true;
  }

  function syncTokenOk(req) {
    const given = req.headers['x-sync-token']
      || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!given) return false;
    if (config.stateSyncToken) return safeEqual(given, config.stateSyncToken);
    // 没配 syncToken 时：只有已登录控制台的请求能同步
    return isAuthed(req);
  }

  function configView() {
    const c = bot.config;
    return {
      editable: {
        echoLimit: c.echoLimit,
        echoWindowMs: c.echoWindowMs,
        batchMs: c.batchMs,
        multiMsgDelayMs: c.multiMsgDelayMs,
        rateLimitCooldownMs: c.rateLimitCooldownMs,
        rateLimitMaxCooldownMs: c.rateLimitMaxCooldownMs,
        guardCooldownMs: c.guardCooldownMs,
        isNetworking: Boolean(c.isNetworking),
        thinking: c.thinking,
        model: c.model,
        fallbackBase: c.fallbackBase || '',
        fallbackModels: (c.fallbackModels || []).join(','),
        fallbackTimeout: c.fallbackTimeout,
        fallbackKeySet: Boolean(c.fallbackKey),
      },
      readonly: {
        name: c.name,
        stateFile: c.stateFile,
        kukeApiBase: c.kukeApiBase,
        logLevel: c.logLevel,
        consoleHost: c.consoleHost,
        consolePort: c.consolePort,
        consolePasswordSource: generated ? '随机生成（本次启动有效，日志里有）' : '.env / 环境变量',
        stateSyncUrl: c.stateSyncUrl || '',
        stateSyncTokenSet: Boolean(c.stateSyncToken),
        stateSyncIntervalMs: c.stateSyncIntervalMs,
        mainProvider: bot.mainProvider || 'chatglm',
        qianwenModel: qianwenModelLabel(c.qianwenModel),
        qianwenGroupId: c.qianwenGroupId || '',
        yuanbaoChatModelId: c.yuanbaoChatModelId || 'deep_seek',
        yuanbaoReady: Boolean(bot.yuanbaoReady),
        zaiModel: c.zaiModel || 'glm-4.7-flash',
        zaiBase: c.zaiBase || 'https://api.z.ai/api/paas/v4',
        zaiReady: Boolean(bot.zaiReady),
        hy4Model: c.hy4Model || 'Hy4-flash',
        hy4Base: c.hy4Base || 'https://developer.amd.com.cn/radeon/api/v1',
        hy4Ready: Boolean(bot.hy4Ready),
        runtimeConfigFile: path.join(path.dirname(c.stateFile || ''), 'runtime.json'),
      },
    };
  }

  function sessionIds() {
    const ids = new Set([
      ...bot.sessions.keys(),
      ...Object.keys(bot.state?.sessions || {}),
    ]);
    return [...ids].map(String).sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || a.localeCompare(b));
  }

  /** 「平台|模型」槽位列表（来自 state.platformSessions，给控制台展示每个模型各自的会话/对话历史） */
  function platformSlots(id) {
    const saved = bot.state?.sessions?.[id] || {};
    const ps = saved.platformSessions && typeof saved.platformSessions === 'object' ? saved.platformSessions : {};
    const out = {};
    for (const [key, slot] of Object.entries(ps)) {
      if (!slot || typeof slot !== 'object') continue;
      out[key] = {
        provider: slot.provider || key.split('|')[0] || '',
        model: slot.model || key.split('|')[1] || '',
        sessionId: slot.sessionId || '',
        parentReqId: slot.parentReqId || '',
        conversationId: slot.conversationId || '',
        dialogCount: Array.isArray(slot.dialog) ? slot.dialog.length : 0,
        updatedAt: slot.updatedAt || '',
      };
    }
    return out;
  }

  function sessionSummary(id) {
    const s = bot.sessions.get(id);
    const saved = bot.state?.sessions?.[id] || {};
    const gs = bot.getGroupSettings?.(id) || { enabled: true, provider: 'auto', model: '', thinking: '' };
    const eff = bot.resolveGroupConfig?.(id) || {};
    const activeProv = s?.backend?.provider || saved.aiProvider || eff.provider || bot.mainProvider || 'chatglm';
    const activeModel = (activeProv === 'qianwen-web' || activeProv === 'yuanbao-web' || activeProv === 'zai' || activeProv === 'hy4')
      ? (s?.backend?.model || eff.model || bot.config.model || '')
      : (s?.backend?.config?.model || eff.model || bot.config.model || '');
    const liveDialog = typeof s?.backend?.exportDialog === 'function' ? s.backend.exportDialog().length : 0;
    const slots = platformSlots(id);
    const activeKey = `${activeProv}|${activeModel}`;
    return {
      id,
      loaded: Boolean(s),
      enabled: gs.enabled,
      paused: Boolean(s?.paused),
      processing: Boolean(s?.processing),
      pending: s?.pending?.length || 0,
      pendingItems: (s?.pending || []).slice(-20).map((p) => ({
        sender: p.sender_display_name || p.sender?.nickname || '?',
        content: preview(humanizeMessageContent(p), 200),
        echo: Boolean(p._echo),
        system: Boolean(p._systemEvent),
      })),
      thinking: eff.thinking || s?.thinkingLevel?.() || gs.thinking || saved.thinking || bot.config.thinking || '',
      role: bot._roles?.get(id) || 'unknown',
      provider: activeProv,
      providerLabel: activeProv === 'qianwen-web' ? '千问' : activeProv === 'yuanbao-web' ? '元宝' : activeProv === 'zai' ? 'Z.AI' : activeProv === 'hy4' ? 'Hy4' : 'GLM',
      model: activeModel,
      conversationId: (activeProv === 'zai' || activeProv === 'hy4') ? ''
        : (s?.backend?.conversationId
          || (activeProv === 'qianwen-web' ? saved.qianwenSessionId
            : activeProv === 'yuanbao-web' ? saved.yuanbaoConversationId : saved.glmConversationId) || ''),
      glmId: s?.backend?.conversationId || saved.glmConversationId || saved.qianwenSessionId || saved.yuanbaoConversationId || '',
      dialogCount: liveDialog || (slots[activeKey]?.dialogCount ?? 0),
      platformSlots: slots,
      settings: { enabled: gs.enabled, provider: gs.provider, model: gs.model, thinking: gs.thinking },
      effective: { provider: eff.provider || activeProv, model: eff.model || activeModel, thinking: eff.thinking || '' },
      rateLimitedUntil: s?._rateLimitedUntil || 0,
      rlCount: s?._rlCount || 0,
      chainCount: s?.chain?.count || 0,
      messageCount: s?.messageCount ?? saved.messageCount ?? 0,
      welcomed: Boolean(bot._welcomed?.has(id) || bot.state?.welcomed?.[id]),
    };
  }

  function modelCatalog() {
    const c = bot.config;
    const cMain = bot.mainProvider === 'qianwen-web'
      ? `千问 ${qianwenModelLabel(c.qianwenModel)}`
      : bot.mainProvider === 'yuanbao-web'
        ? '元宝 DeepSeek思考'
        : bot.mainProvider === 'zai'
          ? `Z.AI ${c.zaiModel || 'glm-4.7-flash'}`
          : bot.mainProvider === 'hy4'
            ? `Hy4 ${c.hy4Model || 'Hy4-flash'}`
            : `GLM ${c.model}`;
    const list = [
      { key: 'auto|', provider: 'auto', model: '', label: `跟随全局（${cMain}）` },
      { key: 'qianwen-web|tongyi-qwen38-flash-model', provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model', label: '千问 · Qwen3.8-Flash' },
    ];
    if (bot.zaiReady) {
      const zm = c.zaiModel || 'glm-4.7-flash';
      list.push({ key: `zai|${zm}`, provider: 'zai', model: zm, label: `Z.AI · ${zm}（免费）` });
    }
    if (bot.hy4Ready) {
      const hm = c.hy4Model || 'Hy4-flash';
      list.push({ key: `hy4|${hm}`, provider: 'hy4', model: hm, label: `AMD · ${hm}` });
    }
    if (bot.yuanbaoReady) {
      list.push({ key: `yuanbao-web|${c.yuanbaoChatModelId || 'deep_seek'}`, provider: 'yuanbao-web', model: c.yuanbaoChatModelId || 'deep_seek', label: '元宝 · DeepSeek思考' });
    }
    list.push({ key: `chatglm|${c.model || 'glm-5.4'}`, provider: 'chatglm', model: c.model || 'glm-5.4', label: `GLM · ${c.model || 'glm-5.4'}` });
    return list;
  }

  function statusPayload() {
    const d = bot.driver;
    const stateSessions = bot.state?.sessions || {};
    return {
      ok: true,
      name: bot.config.name,
      uptime: Math.round(process.uptime()),
      now: Date.now(),
      driver: {
        type: d?.constructor?.name || 'none',
        botUserId: d?.botUserId ?? null,
        wsOpen: d?.ws ? d.ws.readyState === 1 : null,
        halted: Boolean(d?.halted),
        haltReason: d?.haltReason || '',
        reconnects: d?.reconnects ?? d?._reconnects ?? 0,
        authDead: Boolean(d?._authDead),
      },
      provider: bot.mainProvider || 'chatglm',
      providerLabel: bot.mainProvider === 'qianwen-web' ? '千问国内版' : bot.mainProvider === 'yuanbao-web' ? '腾讯元宝' : bot.mainProvider === 'zai' ? 'Z.AI 开放平台' : bot.mainProvider === 'hy4' ? 'AMD GPU Cloud' : 'GLM',
      model: bot.mainProvider === 'qianwen-web' ? qianwenModelLabel(bot.config.qianwenModel)
        : bot.mainProvider === 'yuanbao-web' ? 'DeepSeek 思考模式'
          : bot.mainProvider === 'zai' ? (bot.config.zaiModel || 'glm-4.7-flash')
            : bot.mainProvider === 'hy4' ? (bot.config.hy4Model || 'Hy4-flash') : bot.config.model,
      thinking: bot.config.thinking,
      fallback: bot.fallback
        ? {
          enabled: true, available: bot.fallback.available,
          provider: bot.fallback.providers ? 'chain' : (bot.fallback.provider || bot.fallback.constructor?.name || 'client'),
          base: bot.fallback.base || '', models: bot.fallback.models || [],
          lastModelUsed: bot.fallback.lastModelUsed || '',
        }
        : { enabled: false, available: false, models: [] },
      modelCatalog: modelCatalog(),
      sessions: sessionIds().map(sessionSummary),
      state: {
        file: bot.config.stateFile,
        savedSessions: Object.keys(stateSessions).length,
        welcomedCount: Object.keys(bot.state?.welcomed || {}).length,
        updatedAt: bot.state?.updatedAt || '',
        syncEnabled: Boolean(bot._syncConfigured?.()),
        syncMode: bot.syncMode?.() || 'none',
        syncUrl: bot.syncMode?.() === 'github'
          ? (`GitHub Gist ${bot.config.stateGhGist || '(首次推送自动创建)'}`)
          : (bot.config.stateSyncUrl || ''),
        syncIntervalMs: bot.config.stateSyncIntervalMs,
      },
      config: configView(),
      console: { passwordGenerated: generated },
    };
  }

  async function exportState() {
    try { await bot.saveState(); } catch { /* 写盘失败仍返回内存层 */ }
    try {
      const raw = JSON.parse(readFileSync(bot.config.stateFile, 'utf8'));
      return raw;
    } catch {
      return { ...(bot.state || {}) };
    }
  }

  function summaryOfState(st) {
    return {
      sessions: Object.keys(st?.sessions || {}).length,
      welcomed: Object.keys(st?.welcomed || {}).length,
      lastIds: Object.keys(st?.lastIds || {}).length,
      updatedAt: st?.updatedAt || '',
    };
  }

  async function handleLogin(req, res) {
    const ip = req.socket.remoteAddress || '?';
    const now = Date.now();
    const rec = attempts.get(ip);
    if (rec && rec.resetAt > now && rec.n >= 8) {
      return sendJson(res, 429, { ok: false, error: '密码错误次数过多，请 1 分钟后再试' });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
    if (!safeEqual(body.password, password)) {
      const next = rec && rec.resetAt > now ? { n: rec.n + 1, resetAt: rec.resetAt } : { n: 1, resetAt: now + 60000 };
      attempts.set(ip, next);
      log('warn', `控制台登录密码错误（${ip}）`);
      return sendJson(res, 401, { ok: false, error: '密码不对' });
    }
    attempts.delete(ip);
    const token = randomBytes(24).toString('hex');
    tokens.set(token, now + 7 * 24 * 3600 * 1000);
    // 只保留少量有效 token，避免无限增长
    if (tokens.size > 50) {
      for (const [t, exp] of tokens) if (exp < now || tokens.size > 50) tokens.delete(t);
    }
    log('info', `控制台登录成功（${ip}）`);
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`,
    });
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // ---- 无需登录的静态/登录端点 ----
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = readFileSync(UI_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (method === 'POST' && pathname === '/api/login') return handleLogin(req, res);
    if (method === 'POST' && pathname === '/api/logout') {
      const token = parseCookies(req)[COOKIE];
      if (token) tokens.delete(token);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
    }

    // ---- 状态同步端点：认 sync token 或控制台登录态 ----
    if (pathname === '/api/state/sync') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      if (!syncTokenOk(req)) return sendJson(res, 401, { ok: false, error: '同步 token 无效' });
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const incoming = body?.state;
      if (!incoming || typeof incoming !== 'object') return sendJson(res, 400, { ok: false, error: '缺少 state' });
      const merged = mergeStates(bot.state || {}, incoming);
      bot.applyMergedState(merged, { save: false });
      try { await bot.saveState(); } catch { /* 落盘失败不影响内存 */ }
      log('info', `状态同步：与远端合并（本地会话 ${Object.keys(merged.sessions || {}).length} 个）`);
      return sendJson(res, 200, { ok: true, state: merged });
    }

    // ---- 以下都需要控制台登录 ----
    if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });

    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, statusPayload());
    }

    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, { ok: true, ...configView() });
    }

    if (method === 'PATCH' && pathname === '/api/config') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      try {
        const applied = await bot.applyRuntimeConfig(body || {});
        log('info', `控制台修改配置：${Object.keys(applied).join(', ') || '（无变更）'}`);
        return sendJson(res, 200, { ok: true, applied, ...configView(), status: statusPayload() });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    }

    if (method === 'GET' && pathname === '/api/state/export') {
      const state = await exportState();
      return sendJson(res, 200, { ok: true, state, summary: summaryOfState(state) });
    }

    if (method === 'POST' && pathname === '/api/state/import') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
      const incoming = body?.state;
      if (!incoming || typeof incoming !== 'object') return sendJson(res, 400, { ok: false, error: '缺少 state 对象' });
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const next = mode === 'replace'
        ? { ...incoming, promptHash: bot.promptHash }
        : mergeStates(bot.state || {}, incoming);
      bot.applyMergedState(next, { save: false });
      await bot.saveState();
      log('info', `控制台导入 state（${mode}）：${JSON.stringify(summaryOfState(next))}`);
      return sendJson(res, 200, { ok: true, mode, summary: summaryOfState(next), state: next });
    }

    if (method === 'POST' && pathname === '/api/state/sync-now') {
      if (!bot._syncConfigured?.()) {
        return sendJson(res, 400, { ok: false, error: '未配置 state 同步（XCAI_STATE_SYNC_URL/TOKEN 或 XCAI_STATE_GH_TOKEN/GIST）' });
      }
      const merged = await bot.syncState('manual');
      if (!merged) return sendJson(res, 502, { ok: false, error: '同步失败（详见日志）' });
      return sendJson(res, 200, { ok: true, summary: summaryOfState(merged) });
    }

    if (method === 'POST' && pathname === '/api/driver/reconnect') {
      if (typeof bot.driver?.reconnect !== 'function') return sendJson(res, 400, { ok: false, error: '当前驱动不支持重连' });
      bot.driver.reconnect();
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const limit = Number(url.searchParams.get('limit') || 200);
      return sendJson(res, 200, { ok: true, logs: recentLogs(limit) });
    }

    if (method === 'GET' && pathname === '/api/logs/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      for (const e of recentLogs(120)) res.write(`data: ${JSON.stringify(e)}\n\n`);
      const unsub = subscribeLogs((e) => {
        try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch { /* 连接已断 */ }
      });
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
      hb.unref?.();
      req.on('close', () => { clearInterval(hb); unsub(); });
      return;
    }

    // ---- 会话操作 ----
    const m = pathname.match(/^\/api\/sessions\/([^/]+)\/(messages|info|send|inject|pause|reset|unlimit|thinking|settings)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const action = m[2];

      if (action === 'info' && method === 'GET') {
        // 群资料 + 成员列表：给控制台仿 KukeChat 的右侧「群公告 / 群成员」面板用
        let context = null;
        let members = [];
        let title = '';
        try { context = await bot.driver?.getConversationContext?.(cid) ?? null; } catch { /* 忽略 */ }
        try { title = context?.title || (await bot.driver?.getGroupTitle?.(cid)) || ''; } catch { /* 忽略 */ }
        try { members = (await bot.driver?.getMembers?.(cid)) || []; } catch { /* 忽略 */ }
        const meId = bot.driver?.botUserId;
        const norm = (Array.isArray(members) ? members : []).map((x) => {
          const u = x.user || x;
          const uid = u.id ?? u.user_id ?? x.user_id ?? x.id ?? null;
          return {
            id: uid,
            nickname: u.nickname || u.display_name || u.username || `用户${uid ?? '?'}`,
            username: u.username || '',
            role: String(x.role || x.role_code || '').toLowerCase(),
            title: x.title || x.sender_title || '',
            level: x.level ?? x.sender_level ?? null,
            isBot: Boolean(x.is_bot || u.is_bot || (meId != null && Number(uid) === Number(meId))),
            isMe: meId != null && Number(uid) === Number(meId),
            online: u.online ?? null,
            avatar: u.avatar_url || u.avatar || '',
          };
        });
        return sendJson(res, 200, {
          ok: true,
          id: cid,
          title: title || '',
          context: context || {},
          members: norm,
          memberCount: norm.length || context?.memberCount || 0,
        });
      }

      if (action === 'messages' && method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 40)));
        let msgs = [];
        try {
          if (typeof bot.driver?.getMessages === 'function') msgs = await bot.driver.getMessages(cid, limit);
        } catch (e) {
          return sendJson(res, 502, { ok: false, error: `拉消息失败: ${e.message}` });
        }
        const myId = bot.driver?.botUserId;
        const list = (Array.isArray(msgs) ? msgs : []).map((x) => ({
          id: x.id,
          sender: x.sender_display_name || x.sender?.nickname || `用户${x.sender_id ?? '?'}`,
          sender_id: x.sender_id ?? x.sender?.id ?? null,
          isMe: myId != null && Number(x.sender_id) === Number(myId),
          content: x._systemEvent ? String(x.content || '') : humanizeMessageContent(x),
          raw: x.type === 'image' ? String(x.content || '') : undefined,
          type: x.type || 'text',
          created_at: x.created_at || '',
          sender_title: x.sender_title || '',
          sender_level: x.sender_level ?? null,
          reactions: Array.isArray(x.reactions) ? x.reactions.map((r) => ({ emoji: r.emoji || r.reaction || r.name || '?', count: r.count ?? (Array.isArray(r.users) ? r.users.length : 1) })) : [],
          featured: Boolean(x.featured),
          recalled: Boolean(x.recalled_at),
        }));
        const s = bot.sessions.get(cid);
        return sendJson(res, 200, {
          ok: true,
          session: sessionSummary(cid),
          messages: list,
          pending: (s?.pending || []).map((p) => ({
            sender: p.sender_display_name || '?',
            content: preview(humanizeMessageContent(p), 300),
            echo: Boolean(p._echo),
            system: Boolean(p._systemEvent),
          })),
        });
      }

      if (method !== 'POST' && !(action === 'settings' && method === 'PATCH')) return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }

      if (action === 'settings') {
        try {
          const out = await bot.setGroupSettings(cid, body || {});
          const eff = out.effective || {};
          log('info', `控制台修改群 ${cid} 设置：启用=${out.settings.enabled} 模型=${eff.provider}|${eff.model} 思考=${eff.thinking}`);
          return sendJson(res, 200, {
            ok: true,
            settings: out.settings,
            effective: eff,
            session: sessionSummary(cid),
            status: statusPayload(),
          });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
      }

      if (action === 'send') {
        const content = String(body?.content ?? '');
        if (!content.trim()) return sendJson(res, 400, { ok: false, error: '内容为空' });
        if (content.length > 8000) return sendJson(res, 400, { ok: false, error: '内容过长（≤8000）' });
        try {
          await bot.driver.sendMessage(cid, content);
          log('info', `控制台以机器人身份向群 ${cid} 发送：${preview(content, 80)}`);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 502, { ok: false, error: e.message });
        }
      }

      if (action === 'inject') {
        const kind = String(body?.kind || 'message').toLowerCase();
        if (kind !== 'message') {
          // 模拟系统事件：戳一戳 / 群友进群 / 按钮交互（走真实事件链路，验证模型对系统事件的反应）
          const name = String(body?.name || '测试群友').slice(0, 30);
          let evType = 'message.created';
          let ev = null;
          if (kind === 'poke' || kind === 'nudge') {
            evType = 'message.poke';
            ev = {
              conversation_id: cid, sender_id: 999999, sender_display_name: name,
              content: `${name} 戳了戳 ${bot.config.name}`, type: 'poke', target_id: bot.driver?.botUserId ?? null,
              created_at: new Date().toISOString(), metadata: {},
            };
          } else if (kind === 'joined') {
            evType = 'group.member.joined';
            ev = { conversation_id: cid, user_id: 999999, nickname: name };
          } else if (kind === 'interaction') {
            evType = 'message.interaction';
            ev = {
              conversation_id: cid, user_id: 999999, user_name: name,
              label: String(body?.label || '按钮').slice(0, 40), value: String(body?.value || '').slice(0, 120),
              action: 'input', message_id: Date.now(),
            };
          } else {
            return sendJson(res, 400, { ok: false, error: 'kind 只能是 message / poke / joined / interaction' });
          }
          log('info', `控制台注入模拟事件 ${evType} · 群${cid} · ${name}`);
          Promise.resolve(bot.handleEvent(evType, ev)).catch((e) => log('warn', `注入事件处理失败: ${e.message}`));
          return sendJson(res, 200, { ok: true });
        }
        const content = String(body?.content ?? '').trim();
        if (!content) return sendJson(res, 400, { ok: false, error: '内容为空' });
        const name = String(body?.name || '测试群友').slice(0, 30);
        const now = new Date();
        const event = {
          id: body?.id ?? `sim-${now.getTime()}`,
          conversation_id: cid,
          sender_id: 999999,
          sender_display_name: name,
          sender: { nickname: name, is_bot: false },
          content,
          type: body?.type || 'text',
          created_at: now.toISOString(),
        };
        log('info', `控制台注入模拟消息 · 群${cid} · ${name}：${preview(content, 80)}`);
        // 异步触发，不等 AI 回复（避免 HTTP 长时间挂起）
        Promise.resolve(bot.handleEvent('message.created', event)).catch((e) => log('warn', `注入消息处理失败: ${e.message}`));
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'pause') {
        const s = bot.getSession(cid);
        const paused = body?.paused !== false;
        s.paused = paused;
        log('info', `控制台${paused ? '暂停' : '恢复'}群 ${cid} 的自动回复`);
        if (!paused) {
          Promise.resolve(s.processPending()).catch((e) => log('warn', `恢复处理失败: ${e.message}`));
        }
        return sendJson(res, 200, { ok: true, paused });
      }

      if (action === 'reset') {
        try {
          await bot.resetSessionMemory(cid);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e.message });
        }
      }

      if (action === 'unlimit') {
        const s = bot.getSession(cid);
        s._rateLimitedUntil = 0;
        s._rlCount = 0;
        s._outageNotified = false;
        clearTimeout(s._retryTimer);
        s._retryTimer = null;
        log('info', `控制台解除群 ${cid} 的限流冷却`);
        Promise.resolve(s.processPending()).catch((e) => log('warn', `解除限流后处理失败: ${e.message}`));
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'thinking') {
        const s = bot.getSession(cid);
        const r = await s.setThinking(body?.level);
        return sendJson(res, 200, { ok: true, result: r });
      }
    }

    if (method === 'GET' && pathname === '/api/ping') return sendJson(res, 200, { ok: true });
    return sendJson(res, 404, { ok: false, error: 'not found' });
  }

  /**
   * 把控制台挂到别的 HTTP 服务上（云端只有一个公网端口时用）：
   * cli.js 会把它接到健康检查端口上，路径照旧（/、/api/...）。
   */
  async function handle(req, res) {
    try {
      await handleRequest(req, res);
    } catch (e) {
      log('error', `控制台请求出错: ${e.stack || e.message}`);
      try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message }); else res.end(); } catch {}
    }
  }

  server = http.createServer((req, res) => { handle(req, res); });

  function listen() {
    return new Promise((resolve, reject) => {
      const host = config.consoleHost || '127.0.0.1';
      const desired = Number(config.consolePort) || 0;
      server.once('error', reject);
      server.listen(desired, host, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : desired;
        resolve({ host, port });
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!server) return resolve();
      try { server.close(() => resolve()); } catch { resolve(); }
      setTimeout(resolve, 500).unref?.();
    });
  }

  return { server, listen, close, handle, get port() { return port; }, password, generated };
}
