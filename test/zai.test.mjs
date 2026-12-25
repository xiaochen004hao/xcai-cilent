// 测试绝不允许写入生产的 .state/state.json（与其它测试一致，状态全部落到 test/.state）
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { OpenAICompatClient } from '../src/openai-compat.js';
import { ZaiBackend, Hy4Backend, OpenAICompatBackend, createBackend, normalizeMainProvider } from '../src/ai.js';
import { XCAIBot } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.messages = [];
    this.members = [];
    this.handler = null;
  }
  onEvent(fn) { this.handler = fn; }
  async sendMessage(cid, content) { this.sent.push({ cid, content }); return { id: this.sent.length }; }
  async getMessages() { return this.messages; }
  async getMembers() { return this.members; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3 }; }
  async getOnlineUsers() { return '[]'; }
}

test('OpenAICompatClient：glm-4.7-flash 默认自动关闭思考，注入 thinking.type=disabled', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return json({ choices: [{ message: { role: 'assistant', content: '正文' } }] });
  };
  const c = new OpenAICompatClient({
    apiKey: 'ZK', base: 'https://api.z.ai/api/paas/v4', models: ['glm-4.7-flash'], fetchImpl,
  });
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '正文');
  assert.equal(calls[0].url, 'https://api.z.ai/api/paas/v4/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer ZK');
  assert.equal(calls[0].body.model, 'glm-4.7-flash');
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.equal(c.lastModelUsed, 'glm-4.7-flash');
});

test('OpenAICompatClient：显式传 thinking 时覆盖默认（enabled）', async () => {
  const bodies = [];
  const c = new OpenAICompatClient({
    apiKey: 'ZK', base: 'https://api.z.ai/api/paas/v4', models: ['glm-4.7-flash'],
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return json({ choices: [{ message: { content: 'ok' } }] }); },
  });
  await c.chat([{ role: 'user', content: 'hi' }], { thinking: { type: 'enabled' } });
  assert.deepEqual(bodies[0].thinking, { type: 'enabled' });
});

test('normalizeMainProvider：zai 及其别名归一，createBackend 返回 ZaiBackend', () => {
  for (const x of ['zai', 'z.ai', 'Z-AI', 'zai-api', 'zai_web']) assert.equal(normalizeMainProvider(x), 'zai');
  assert.equal(normalizeMainProvider('chatglm'), 'chatglm');
  const b = createBackend({ mainProvider: 'zai', zaiApiKey: 'K', zaiModel: 'glm-4.7-flash', thinking: 'fast' }, () => {});
  assert.ok(b instanceof ZaiBackend);
  assert.equal(b.provider, 'zai');
  assert.equal(b.model, 'glm-4.7-flash');
});

test('ZaiBackend：首轮带 system 设定与历史，第二轮请求带上第一轮对话（多轮上下文），fast 关闭思考', async () => {
  const bodies = [];
  const fetchImpl = async (url, init = {}) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    const n = bodies.length;
    return json({ choices: [{ message: { role: 'assistant', content: `回复${n}` } }] });
  };
  const backend = createBackend({
    mainProvider: 'zai', zaiApiKey: 'K', zaiBase: 'https://api.z.ai/api/paas/v4', zaiModel: 'glm-4.7-flash',
    thinking: 'fast', fetchImpl,
  }, () => {});
  await backend.initialize('你是 XCAI 的完整设定');
  backend.setHistoryFromMessages([
    { sender_display_name: '小明', content: '早上好' },
    { sender_display_name: '小红', content: '吃了吗' },
  ]);
  const r1 = await backend.ask('#1 小明：在吗');
  assert.equal(r1, '回复1');
  assert.equal(bodies[0].url, 'https://api.z.ai/api/paas/v4/chat/completions');
  const b1 = bodies[0].body;
  assert.equal(b1.model, 'glm-4.7-flash');
  assert.equal(b1.stream, false);
  assert.deepEqual(b1.thinking, { type: 'disabled' });
  assert.equal(b1.messages[0].role, 'system');
  assert.match(b1.messages[0].content, /你是 XCAI 的完整设定/);
  const u1 = b1.messages[1].content;
  assert.match(u1, /<群聊记录>/);
  assert.match(u1, /小明：早上好/);
  assert.match(u1, /<规则提醒>/);
  assert.match(u1, /<当前消息>/);
  assert.match(u1, /在吗/);

  const r2 = await backend.ask('#2 小明：今天星期几');
  assert.equal(r2, '回复2');
  const msgs2 = bodies[1].body.messages;
  // system + (第一轮 user, assistant) + 第二轮 user
  assert.equal(msgs2.length, 4);
  assert.equal(msgs2[1].role, 'user');
  assert.equal(msgs2[2].role, 'assistant');
  assert.equal(msgs2[2].content, '回复1');
  assert.match(msgs2[3].content, /今天星期几/);
  assert.doesNotMatch(msgs2[3].content, /<群聊记录>/, '历史只在首轮注入一次');
});

test('ZaiBackend：deep/max 档位开启思考（thinking.type=enabled），请求失败回滚首轮状态', async () => {
  let fail = true;
  const bodies = [];
  const fetchImpl = async (_url, init = {}) => {
    bodies.push(JSON.parse(init.body));
    if (fail) return json({ error: { message: 'overloaded' } }, 429);
    return json({ choices: [{ message: { content: '恢复了' } }] });
  };
  const backend = createBackend({
    mainProvider: 'zai', zaiApiKey: 'K', zaiModel: 'glm-4.7-flash', thinking: 'deep', fetchImpl,
  }, () => {});
  await backend.initialize('设定');
  await assert.rejects(() => backend.ask('#1 小明：在吗'), /HTTP 429/);
  assert.equal(backend.firstTurn, true, '失败后首轮状态要回滚，下轮仍注入完整设定');
  fail = false;
  const out = await backend.ask('#1 小明：在吗');
  assert.equal(out, '恢复了');
  assert.deepEqual(bodies[0].thinking, { type: 'enabled' });
  assert.deepEqual(bodies[1].thinking, { type: 'enabled' });
  assert.match(bodies[1].messages[1].content, /<规则提醒>/);
  assert.equal(backend.dialog.length, 2);
});

test('OpenAICompatClient：Hy4-flash 默认关闭思考；思考开启时空正文+思考占满自动关闭思考重试一次', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (body.thinking?.type === 'enabled') {
      return json({ choices: [{ message: { role: 'assistant', content: '', reasoning: '想了很多但预算用完了' }, finish_reason: 'length' }] });
    }
    return json({ choices: [{ message: { role: 'assistant', content: '正文' } }] });
  };
  const c = new OpenAICompatClient({ apiKey: 'HK', base: 'https://developer.amd.com.cn/radeon/api/v1', models: ['Hy4-flash'], fetchImpl });
  // 默认：自动关闭思考，直接拿正文
  const out0 = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out0, '正文');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  // 显式开思考：首次正文为空且只有 reasoning → 自动关思考重试一次，成功拿到正文
  const out1 = await c.chat([{ role: 'user', content: 'hi' }], { thinking: { type: 'enabled' } });
  assert.equal(out1, '正文');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, 'https://developer.amd.com.cn/radeon/api/v1/chat/completions');
  assert.equal(calls[1].body.model, 'Hy4-flash');
  assert.deepEqual(calls[1].body.thinking, { type: 'enabled' });
  assert.deepEqual(calls[2].body.thinking, { type: 'disabled' });
  assert.equal(c.lastModelUsed, 'Hy4-flash');
});

test('normalizeMainProvider / createBackend：Hy4-flash 新提供方 hy4', () => {
  for (const x of ['hy4', 'Hy4-flash', 'amd', 'radeon', 'amd-cloud']) assert.equal(normalizeMainProvider(x), 'hy4');
  const b = createBackend({ mainProvider: 'hy4', hy4ApiKey: 'K', hy4Model: 'Hy4-flash', thinking: 'fast' }, () => {});
  assert.ok(b instanceof Hy4Backend);
  assert.ok(b instanceof OpenAICompatBackend);
  assert.equal(b.provider, 'hy4');
  assert.equal(b.model, 'Hy4-flash');
  assert.equal(b.vision, true);
});

test('Hy4Backend：首轮 system + 视觉图片走 OpenAI image_url 数组；纯文本历史落盘 dialog', async () => {
  const bodies = [];
  const fetchImpl = async (url, init = {}) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return json({ choices: [{ message: { role: 'assistant', content: '红色' } }] });
  };
  const backend = createBackend({
    mainProvider: 'hy4', hy4ApiKey: 'HK', hy4Base: 'https://developer.amd.com.cn/radeon/api/v1', hy4Model: 'Hy4-flash',
    thinking: 'deep', fetchImpl,
  }, () => {});
  await backend.initialize('设定文本');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const out = await backend.ask('#1 小明：[图片: https://x/a.png] 这图什么颜色', { images: [{ buffer: png, mime: 'image/png', name: 'a.png' }] });
  assert.equal(out, '红色');
  const b = bodies[0].body;
  assert.equal(b.model, 'Hy4-flash');
  assert.deepEqual(b.thinking, { type: 'enabled' });
  const last = b.messages[b.messages.length - 1];
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content[0].type, 'image_url');
  assert.match(last.content[0].image_url.url, /^data:image\/png;base64,/);
  assert.equal(last.content[1].type, 'text');
  // 落盘历史是纯文本（不含 base64）
  const dialog = backend.exportDialog();
  assert.equal(dialog.length, 2);
  assert.equal(typeof dialog[0].content, 'string');
  assert.ok(!dialog[0].content.includes('base64'));
});

test('配置：HY4_API_KEY / XCAI_HY4_* 进入 config，默认值正确', async () => {
  const { loadConfig } = await import('../src/config.js');
  process.env.HY4_API_KEY = 'TEST-HY4-KEY';
  const c = loadConfig();
  delete process.env.HY4_API_KEY;
  assert.equal(c.hy4ApiKey, 'TEST-HY4-KEY');
  assert.equal(c.hy4Model, 'Hy4-flash');
  assert.equal(c.hy4Base, 'https://developer.amd.com.cn/radeon/api/v1');
});

test('群聊模型来回切换：千问 → Z.AI → Hy4 → Z.AI → 千问，各平台会话上下文都能正确续接，不新开会话', async () => {
  const dir = `test/.state/switch-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  // 记录每次请求体，验证据
  const zaiBodies = [];
  const hy4Bodies = [];
  const qianwenBodies = [];
  const qianwenFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    qianwenBodies.push({ url, body });
    const frames = [
      `data: ${JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/text', content: `千问答${qianwenBodies.length}` }] } })}`,
      'data: [DONE]',
    ].join('\n') + '\n';
    return new Response(frames, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const zaiFetch = async (_url, init = {}) => {
    const body = JSON.parse(init.body);
    zaiBodies.push(body);
    return json({ choices: [{ message: { role: 'assistant', content: `Z.AI答${zaiBodies.length}` } }] });
  };
  const hy4Fetch = async (_url, init = {}) => {
    const body = JSON.parse(init.body);
    hy4Bodies.push(body);
    return json({ choices: [{ message: { role: 'assistant', content: `Hy4答${hy4Bodies.length}` } }] });
  };
  // GLM 主网关（不会用到，用于构造）
  const glmFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) return json({ status: 0, message: 'success', result: { user_id: 'u1', access_token: 'A1', refresh_token: 'R2', is_guest: false } });
    return json({ status: 0 });
  };
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast', mainProvider: 'qianwen-web',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: glmFetch, logLevel: 'quiet', batchMs: 0,
    qianwenCookie: 'c=1', qianwenUserId: 'u1', qianwenDeviceId: 'd1',
    zaiApiKey: 'ZK', hy4ApiKey: 'HK',
  });
  bot.driver = new FakeDriver();
  await bot.attachDriver(bot.driver);
  // 注入可控 fetch
  bot.qianwenClient._fetch = qianwenFetch; bot.qianwenClient.fetchImpl = qianwenFetch;
  // 用 getSession 触发各后端创建，并把假 fetch 塞到后端 client 上
  const ask = async (cid, message) => {
    const s = bot.getSession(cid);
    if (s.backend.provider === 'zai') s.backend.client._fetch = zaiFetch;
    if (s.backend.provider === 'hy4') s.backend.client._fetch = hy4Fetch;
    if (!s.initialized) { await s._ensureInitialized(); }
    return s.backend.ask(message);
  };
  // 1) 千问（先切到千问）
  await bot.setGroupSettings('gSwitch', { provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model' });
  let r = await ask('gSwitch', '第一句');
  assert.equal(r, '千问答1');
  assert.equal(qianwenBodies[0].body.scene_param, 'first_turn');
  const qwenSession = qianwenBodies[0].body.session_id;
  await bot.saveState();
  // 2) 切 Z.AI
  await bot.setGroupSettings('gSwitch', { provider: 'zai', model: 'glm-4.7-flash' });
  assert.equal(bot.resolveGroupConfig('gSwitch').provider, 'zai');
  r = await ask('gSwitch', '第二句');
  assert.equal(r, 'Z.AI答1');
  await bot.saveState();
  // 3) 切 Hy4
  await bot.setGroupSettings('gSwitch', { provider: 'hy4', model: 'Hy4-flash' });
  r = await ask('gSwitch', '第三句');
  assert.equal(r, 'Hy4答1');
  await bot.saveState();
  // 4) 切回 Z.AI：应恢复 Z.AI 的 dialog（含第一轮问答），不发新对话
  await bot.setGroupSettings('gSwitch', { provider: 'zai', model: 'glm-4.7-flash' });
  const sZai = bot.getSession('gSwitch');
  assert.equal(sZai.backend.provider, 'zai');
  assert.equal(sZai.backend.dialog.length, 2, '切回 Z.AI 由 state.platformSessions 恢复 1 对问答');
  sZai.backend.client._fetch = zaiFetch;
  if (!sZai.initialized) await sZai._ensureInitialized();
  r = await sZai.backend.ask('第四句');
  assert.equal(r, 'Z.AI答2');
  assert.equal(zaiBodies[1].messages.length, 4, '第二轮请求应带上一轮 user+assistant');
  assert.match(zaiBodies[1].messages[1].content, /第二句/);
  assert.equal(zaiBodies[1].messages[2].content, 'Z.AI答1');
  await bot.saveState();
  // 5) 切回千问：应续接原 qianwen session_id，而不是新建
  await bot.setGroupSettings('gSwitch', { provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model' });
  const sQ = bot.getSession('gSwitch');
  assert.equal(sQ.backend.provider, 'qianwen-web');
  assert.equal(sQ.backend.qianwenSessionId, qwenSession, '切回千问应复用之前的 session_id');
  sQ.backend.qianwenClient.fetchImpl = qianwenFetch;
  if (!sQ.initialized) await sQ._ensureInitialized();
  r = await sQ.backend.ask('第五句');
  assert.equal(r, '千问答2');
  assert.equal(qianwenBodies[1].body.session_id, qwenSession, '千问续问沿用同一 session_id');
  assert.equal(qianwenBodies[1].body.scene_param, 'continue_chat');
  await rm(dir, { recursive: true, force: true });
});

test('配置热更新：ZAI_API_KEY 进入 config.zaiApiKey，默认值为 glm-4.7-flash', async () => {
  const { loadConfig } = await import('../src/config.js');
  process.env.ZAI_API_KEY = 'TEST-ZAI-KEY';
  const c = loadConfig();
  delete process.env.ZAI_API_KEY;
  assert.equal(c.zaiApiKey, 'TEST-ZAI-KEY');
  assert.equal(c.zaiModel, 'glm-4.7-flash');
  assert.equal(c.zaiBase, 'https://api.z.ai/api/paas/v4');
});

test('降级通道：未配 XCAI_FALLBACK_* 但配了 ZAI_API_KEY 时，主模型 429 自动用 GLM-4.7-Flash 顶一轮', async () => {
  const dir = `test/.state/zai-fb-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  // 主模型 GLM 网关限流
  const glmFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      return json({ status: 0, message: 'success', result: { user_id: 'u1', access_token: 'A1', refresh_token: 'R2', is_guest: false } });
    }
    if (u.pathname.includes('/assistant/stream')) return json({ code: '10061', message: '请求过于频繁' }, 429);
    return json({ status: 0, message: 'ok' });
  };
  const zaiCalls = [];
  const zaiFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    zaiCalls.push({ url, body });
    return json({ choices: [{ message: { role: 'assistant', content: '（免费模型顶班）在呢' } }] });
  };
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile,
    fetchImpl: glmFetch, logLevel: 'quiet', batchMs: 0,
    zaiApiKey: 'ZK', zaiBase: 'https://api.z.ai/api/paas/v4', zaiModel: 'glm-4.7-flash',
  });
  // 注入假 fetch 到 Z.AI 降级客户端
  bot.fallback._fetch = zaiFetch;

  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  assert.ok(bot.fallback, '配了 ZAI_API_KEY 应自动构建备用通道');
  assert.deepEqual(bot.fallback.models, ['glm-4.7-flash']);

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gz1', sender_display_name: '小明', content: '@XCAI 你在吗' });
  assert.ok(driver.sent.some((x) => x.content === '（免费模型顶班）在呢'), '主模型限流时 Z.AI 降级回复应发出');
  assert.equal(zaiCalls[0].url, 'https://api.z.ai/api/paas/v4/chat/completions');
  assert.equal(zaiCalls[0].body.model, 'glm-4.7-flash');
  assert.deepEqual(zaiCalls[0].body.thinking, { type: 'disabled' });
  await rm(dir, { recursive: true, force: true });
});

test('控制台：每群模型目录包含 Z.AI · glm-4.7-flash（免费）与 AMD · Hy4-flash，可手动切换并落盘', async () => {
  const dir = `test/.state/zai-console-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const glmFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      return json({ status: 0, message: 'success', result: { user_id: 'u1', access_token: 'A1', refresh_token: 'R2', is_guest: false } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const enc = new TextEncoder();
      const reply = '被叫到了';
      const convId = 'g-c1';
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const s = new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n')); c.close(); } });
      return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ status: 0 });
  };
  const driver = new FakeDriver();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: glmFetch,
    logLevel: 'quiet', batchMs: 0,
    zaiApiKey: 'ZK', zaiBase: 'https://api.z.ai/api/paas/v4', zaiModel: 'glm-4.7-flash',
    hy4ApiKey: 'HK', hy4Base: 'https://developer.amd.com.cn/radeon/api/v1', hy4Model: 'Hy4-flash',
  });
  await bot.attachDriver(driver);
  const config = { ...bot.config, consolePassword: 'pw', consoleHost: '127.0.0.1', consolePort: 0 };
  const rc = createConsoleServer({ bot, config, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const { host, port } = await rc.listen();
  const base = `http://${host}:${port}`;
  let cookie = '';
  const call = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
      method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  try {
    await call('/api/login', { method: 'POST', body: { password: 'pw' } });
    const st = await call('/api/status');
    assert.ok(st.data.modelCatalog.some((m) => m.provider === 'zai' && m.model === 'glm-4.7-flash'), '模型目录应含 Z.AI · glm-4.7-flash');
    assert.ok(st.data.modelCatalog.some((m) => m.provider === 'hy4' && m.model === 'Hy4-flash'), '模型目录应含 AMD · Hy4-flash');
    const patch = await call('/api/sessions/gZai/settings', { method: 'PATCH', body: { provider: 'zai', model: 'glm-4.7-flash', thinking: 'fast' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.data.effective.provider, 'zai');
    assert.equal(patch.data.effective.model, 'glm-4.7-flash');
    const saved = JSON.parse(await (await import('node:fs/promises')).readFile(stateFile, 'utf8'));
    assert.equal(saved.groupSettings.gZai.provider, 'zai');
    assert.equal(saved.groupSettings.gZai.model, 'glm-4.7-flash');
    const s = bot.getSession('gZai');
    assert.equal(s.backend.provider, 'zai');
    assert.equal(s.backend.model, 'glm-4.7-flash');
    // 切到 Hy4
    const patchHy4 = await call('/api/sessions/gZai/settings', { method: 'PATCH', body: { provider: 'hy4', model: 'Hy4-flash', thinking: 'fast' } });
    assert.equal(patchHy4.status, 200);
    assert.equal(patchHy4.data.effective.provider, 'hy4');
    assert.equal(patchHy4.data.effective.model, 'Hy4-flash');
    const sHy4 = bot.getSession('gZai');
    assert.equal(sHy4.backend.provider, 'hy4');
    assert.equal(sHy4.backend.model, 'Hy4-flash');
    // 群信息/成员接口
    const info = await call('/api/sessions/gZai/info');
    assert.equal(info.status, 200);
    assert.equal(info.data.title, '测试群');
    assert.ok(Array.isArray(info.data.members));
    // 模拟系统事件（戳一戳）
    const poke = await call('/api/sessions/gZai/inject', { method: 'POST', body: { kind: 'poke', name: '小明' } });
    assert.equal(poke.status, 200);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});
