// 测试状态/控制台/Phase1 特性：绝不写入生产 .state
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { mergeStates, syncWithRemote } from '../src/statesync.js';
import { detectSystemEvent, XCAIBot } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';
import { GitHubGistStore } from '../src/github-sync.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假 GLM：按顺序返回 replies（其后一律 SILENCE），记录每次 stream 的请求体 */
function fakeGLM(replies = []) {
  let streamN = 0;
  let refreshN = 0;
  const streams = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      refreshN += 1;
      return json({ status: 0, message: 'success', result: {
        user_id: 'u1', access_token: `A${refreshN}`, refresh_token: `R${refreshN + 1}`, is_guest: false,
      } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const body = JSON.parse(init.body);
      streams.push(body);
      const reply = replies[streamN] ?? '【SILENCE】';
      streamN += 1;
      const convId = body.conversation_id || 'glm-c1';
      const enc = new TextEncoder();
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const s = new ReadableStream({ start(c) {
        for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n'));
        c.close();
      } });
      return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ status: 0, result: {} });
  };
  return { fetchImpl, streams };
}

/** 假驱动：无网络，带消息/成员/发送记录 */
class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.muteCalls = [];
    this.messages = [];
    this.members = [];
    this.seq = 100;
    this.handler = null;
    this.reconnected = false;
    this.halted = false;
    this.reconnects = 2;
    this.ws = { readyState: 1 };
  }
  onEvent(fn) { this.handler = fn; }
  async sendMessage(cid, content) { this.sent.push({ cid, content }); return { id: ++this.seq }; }
  async getMessages() { return this.messages; }
  async getMembers() { return this.members; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3 }; }
  async getOnlineUsers() { return JSON.stringify([{ id: 1, nickname: '小明' }]); }
  async getUser(id) { return { user: { id, nickname: '某人', online: true } }; }
  async muteMember(cid, uid, opts) { this.muteCalls.push({ cid, uid, opts }); return {}; }
  async removeMember() { return {}; }
  async getJoinRequests() { return []; }
  async reviewJoinRequest() { return {}; }
  reconnect() { this.reconnected = true; this.halted = false; }
}

function makeBot(driver, { fetchImpl, stateFile, extra = {} }) {
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile, fetchImpl, logLevel: 'quiet', batchMs: 0,
    rateLimitCooldownMs: 1000, rateLimitMaxCooldownMs: 5000,
    ...extra,
  });
  return bot;
}

// ------------------------------------------------------------------ 状态合并
test('mergeStates：welcomed 并集 / lastIds 取大 / 会话选有 GLM id 或更新的', () => {
  const a = {
    welcomed: { 1: '2026-01-01T00:00:00Z' },
    lastIds: { 1: 10, 3: '9' },
    sessions: {
      1: { glmConversationId: 'AAA', thinking: 'fast', updatedAt: '2026-01-02T00:00:00Z', messageCount: 3 },
      2: { glmConversationId: '', thinking: 'fast', updatedAt: '2027-01-01T00:00:00Z' },
    },
    promptHash: 'p1',
  };
  const b = {
    welcomed: { 2: '2026-01-03T00:00:00Z' },
    lastIds: { 1: 7, 2: 3 },
    sessions: {
      1: { glmConversationId: 'BBB', thinking: 'deep', updatedAt: '2026-01-01T00:00:00Z', messageCount: 9 },
      2: { glmConversationId: 'ID2', thinking: 'deep', updatedAt: '2020-01-01T00:00:00Z' },
    },
    promptHash: 'p2',
  };
  const m = mergeStates(a, b);
  assert.deepEqual(Object.keys(m.welcomed).sort(), ['1', '2']);
  assert.equal(m.lastIds[1], 10);
  assert.equal(m.lastIds[2], 3);
  assert.equal(m.lastIds[3], '9');
  assert.equal(m.sessions[1].glmConversationId, 'AAA', '两边都有 id 时选更新的');
  assert.equal(m.sessions[1].thinking, 'fast');
  assert.equal(m.sessions[1].messageCount, 9, 'messageCount 取大');
  assert.equal(m.sessions[2].glmConversationId, 'ID2', '有 GLM id 的优先于没有的（哪怕更旧）');

  // 反向：b 更新 → 选 b
  const newerB = { ...b, sessions: { ...b.sessions, 1: { ...b.sessions[1], glmConversationId: 'CCC', updatedAt: '2026-09-09T00:00:00Z' } } };
  const m2 = mergeStates(a, newerB);
  assert.equal(m2.sessions[1].glmConversationId, 'CCC');
  assert.equal(m2.sessions[1].thinking, 'deep');
});

test('syncWithRemote：POST 发送 state 并合并远端返回', async () => {
  let sent = null;
  const fetchImpl = async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-sync-token'], 'T');
    sent = JSON.parse(init.body).state;
    return json({ ok: true, state: mergeStates(sent, { welcomed: { 9: 'w' }, lastIds: { 1: 99 } }) });
  };
  const merged = await syncWithRemote({
    url: 'http://x/api/state/sync', token: 'T', fetchImpl,
    state: { welcomed: { 1: 'a' }, lastIds: { 1: 5 }, sessions: {} },
  });
  assert.ok(sent);
  assert.equal(merged.welcomed[1], 'a');
  assert.equal(merged.welcomed[9], 'w');
  assert.equal(merged.lastIds[1], 99);
});

// ------------------------------------------------------------------ Phase1：系统事件 & 角色门禁
test('detectSystemEvent：戳一戳识别为系统事件，普通消息不误判', () => {
  const ev = detectSystemEvent('message.created', {
    content: 'XiaoChen002Hao 戳了戳 XCAI',
    sender_display_name: 'XiaoChen002Hao',
  }, 'XCAI', 1253);
  assert.equal(ev.kind, 'poke');
  assert.match(ev.content, /^<系统事件>/);
  assert.match(ev.content, /XiaoChen002Hao 戳了戳你/);
  assert.equal(detectSystemEvent('message.created', { content: '@XCAI 你好' }, 'XCAI', 1253), null);
  const pokeType = detectSystemEvent('message.poke', { user_name: '小明', target_id: 1253 }, 'XCAI', 1253);
  assert.ok(pokeType, '事件类型为 poke 也能识别');
  assert.match(pokeType.content, /戳了戳你/);
});

test('戳一戳进模型时是 <系统事件>，不会被拼成"XiaoChen：XiaoChen 戳了戳 XCAI"', async () => {
  const { fetchImpl, streams } = fakeGLM(['干嘛戳我', '【SILENCE】']);
  const driver = new FakeDriver();
  const stateFile = 'test/.state/console-poke.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', {
    id: '901', conversation_id: 'gP', sender_id: 643, sender_display_name: 'XiaoChen002Hao',
    content: 'XiaoChen002Hao 戳了戳 XCAI', type: 'text',
  });
  const text = streams[0].messages[0].content[0].text;
  assert.match(text, /<系统事件>/);
  assert.match(text, /XiaoChen002Hao 戳了戳你/);
  assert.doesNotMatch(text, /XiaoChen002Hao：XiaoChen002Hao 戳了戳/);
  assert.ok(driver.sent.some((s) => s.content.includes('干嘛戳我')));
  await rm(stateFile, { force: true });
});

test('非管理员：管理工具被拦截（不打接口、不报错栈），管理员：正常执行', async () => {
  const stateFile = 'test/.state/console-role.json';
  await rm(stateFile, { force: true });
  // --- 非管理员 ---
  {
    const { fetchImpl, streams } = fakeGLM([':[>mute694 10', '我不是管理员，弄不了', '【SILENCE】']);
    const driver = new FakeDriver();
    driver.members = [
      { user_id: 1253, role: 'member', nickname: 'XCAI' },
      { user_id: 5, role: 'owner', nickname: '群主' },
    ];
    const bot = makeBot(driver, { fetchImpl, stateFile });
    await bot.attachDriver(driver);
    await bot.handleEvent('message.created', { id: '1', conversation_id: 'gM', sender_id: 5, sender_display_name: '群主', content: '@XCAI 禁言酷可mc' });
    assert.equal(bot._roles.get('gM'), 'member');
    assert.equal(driver.muteCalls.length, 0, '非管理员不得真的调用禁言');
    assert.match(streams[1].messages[0].content[0].text, /未执行/);
    assert.ok(driver.sent.some((s) => s.content.includes('弄不了')));
    // 每轮状态块里写明不是管理员
    assert.match(streams[0].messages[0].content[0].text, /你不是本群管理员/);
    assert.doesNotMatch(streams[0].messages[0].content[0].text, /管理工具可用：mute/);
  }
  // --- 管理员 ---
  {
    const { fetchImpl } = fakeGLM([':[>mute694 10', '已经禁言了', '【SILENCE】']);
    const driver = new FakeDriver();
    driver.members = [
      { user_id: 1253, role: 'admin', nickname: 'XCAI' },
      { user_id: 5, role: 'owner', nickname: '群主' },
    ];
    const bot = makeBot(driver, { fetchImpl, stateFile });
    await bot.attachDriver(driver);
    await bot.handleEvent('message.created', { id: '2', conversation_id: 'gA', sender_id: 5, sender_display_name: '群主', content: '@XCAI 禁言酷可mc' });
    assert.equal(bot._roles.get('gA'), 'admin');
    assert.equal(driver.muteCalls.length, 1);
    assert.deepEqual(driver.muteCalls[0], { cid: 'gA', uid: 694, opts: { muted: true, minutes: 10 } });
  }
  await rm(stateFile, { force: true });
});

test('动态状态块：每轮带工具速查与角色；后台 GLM 会话里也带', async () => {
  const { fetchImpl, streams } = fakeGLM(['好的', '【SILENCE】']);
  const driver = new FakeDriver();
  driver.members = [{ user_id: 1253, role: 'admin', nickname: 'XCAI' }];
  const stateFile = 'test/.state/console-stateblock.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '3', conversation_id: 'gS', sender_id: 5, sender_display_name: '小明', content: '@XCAI 现在群里谁在线' });
  const first = streams[0].messages[0].content[0].text;
  assert.match(first, /<状态>/);
  assert.match(first, /你是本群管理员/);
  assert.match(first, /工具速查/);
  assert.match(first, /getOnlineUsers/);
  // 后续轮（非首轮）也必须每轮都带状态块
  await bot.handleEvent('message.created', { id: '4', conversation_id: 'gS', sender_id: 5, sender_display_name: '小明', content: '@XCAI 再查一下' });
  const later = streams.at(-1).messages[0].content[0].text;
  assert.match(later, /<状态>/);
  assert.match(later, /工具速查/);
  await rm(stateFile, { force: true });
});

// ------------------------------------------------------------------ 控制台
test('控制台：密码登录 / 状态 / 配置热改 / 接管发消息 / 暂停恢复 / 重连 / state 导入导出与同步', async () => {
  const dir = `test/.state/console-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const { fetchImpl } = fakeGLM(['自动回复', '【SILENCE】', '【SILENCE】']);
  const driver = new FakeDriver();
  driver.messages = [
    { id: 101, sender_id: 5, sender_display_name: '小明', content: '大家好', created_at: '2026-12-17T10:00:00Z' },
    { id: 102, sender_id: 1253, sender_display_name: 'XCAI', content: '在呢', created_at: '2026-12-17T10:00:02Z' },
  ];
  const bot = makeBot(driver, { fetchImpl, stateFile, extra: { echoLimit: 100 } });
  await bot.attachDriver(driver);
  const config = {
    ...bot.config,
    consolePassword: 'pw-test',
    consoleHost: '127.0.0.1',
    consolePort: 0,
    stateSyncToken: 'ST-TEST',
  };
  const rc = createConsoleServer({ bot, config, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const { host, port } = await rc.listen();
  const base = `http://${host}:${port}`;
  let cookie = '';
  const call = async (pathname, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + pathname, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };
  try {
    // 未登录
    assert.equal((await call('/api/status')).status, 401);
    assert.equal((await call('/')).status, 200, '登录页可访问');

    // 登录
    assert.equal((await call('/api/login', { method: 'POST', body: { password: 'wrong' } })).status, 401);
    const login = await call('/api/login', { method: 'POST', body: { password: 'pw-test' } });
    assert.equal(login.status, 200);
    assert.match(cookie, /^xcai_console=/);

    // 状态
    const st = await call('/api/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.ok, true);
    assert.equal(st.data.provider, 'chatglm', '未配 AMD Key 时回退到已配的 GLM 网页版');
    assert.equal(st.data.model, 'glm-5.4');
    assert.equal(st.data.schema, 2);
    assert.equal(st.data.overview.main.provider, 'chatglm');
    assert.ok(st.data.overview.limiter, '状态里带限流器快照');
    assert.ok(Array.isArray(st.data.models) && st.data.models.some((m) => m.key === 'amd|DeepSeek-V4.1-Flash'));
    assert.equal(st.data.config.editable.echoLimit, bot.config.echoLimit);
    assert.equal(st.data.config.editable.echoLimit, 100, '配置值透出到控制台');
    assert.ok(Array.isArray(st.data.sessions));

    // 查看消息
    const msgs = await call('/api/sessions/g1/messages?limit=10');
    assert.equal(msgs.status, 200);
    assert.equal(msgs.data.messages.length, 2);
    assert.equal(msgs.data.messages[1].isMe, true);

    // 手动以机器人身份发送
    const send = await call('/api/sessions/g1/send', { method: 'POST', body: { content: '手动发一条' } });
    assert.equal(send.status, 200);
    assert.equal(driver.sent.at(-1).content, '手动发一条');

    // 配置热改（持久化 runtime.json）
    const cfg = await call('/api/config', { method: 'PATCH', body: { echoLimit: 9, thinking: 'max', isNetworking: false } });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.data.applied.echoLimit, 9);
    assert.equal(bot.config.echoLimit, 9);
    assert.equal(bot.config.thinking, 'max');
    assert.equal(bot.config.isNetworking, false);
    const rt = JSON.parse(await readFile(path.join(dir, 'runtime.json'), 'utf8'));
    assert.equal(rt.echoLimit, 9);
    assert.equal(rt.thinking, 'max');
    assert.equal((await call('/api/config', { method: 'PATCH', body: { echoLimit: -1 } })).status, 400, '非法值拒绝');
    assert.equal((await call('/api/config', { method: 'PATCH', body: { thinking: 'nope' } })).status, 400);

    // 暂停自动（接管）：注入消息只进 pending 不触发模型
    const pause = await call('/api/sessions/gPause/pause', { method: 'POST', body: { paused: true } });
    assert.equal(pause.status, 200);
    const s = bot.getSession('gPause');
    assert.equal(s.paused, true);
    await bot.handleEvent('message.created', { id: '55', conversation_id: 'gPause', sender_id: 7, sender_display_name: '小李', content: '@XCAI 在吗' });
    assert.equal(s.pending.length, 1, '暂停时消息挂起');
    assert.equal(driver.sent.filter((x) => x.cid === 'gPause').length, 0);
    // 恢复 → 自动补处理
    await call('/api/sessions/gPause/pause', { method: 'POST', body: { paused: false } });
    await sleep(80);
    assert.equal(s.pending.length, 0, '恢复后 pending 被处理');
    assert.ok(driver.sent.some((x) => x.cid === 'gPause' && x.content.includes('自动回复')));

    // 重连
    const rec = await call('/api/driver/reconnect', { method: 'POST', body: {} });
    assert.equal(rec.status, 200);
    assert.equal(driver.reconnected, true);

    // state 导出
    const ex = await call('/api/state/export');
    assert.equal(ex.status, 200);
    assert.ok(ex.data.state.sessions.gPause);

    // state 合并导入
    const imp = await call('/api/state/import', {
      method: 'POST',
      body: { mode: 'merge', state: { welcomed: { 999: '2026-12-01T00:00:00Z' }, lastIds: { g1: 777 } } },
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.data.state.welcomed[999], '2026-12-01T00:00:00Z');
    assert.equal(bot.state.lastIds.g1, 777);

    // 同步端点：无 token 401；有 token 合并并返回
    assert.equal((await call('/api/state/sync', { method: 'POST', body: { state: {} }, headers: { Cookie: '' } })).status, 401);
    const sync = await call('/api/state/sync', {
      method: 'POST',
      headers: { 'x-sync-token': 'ST-TEST', Cookie: '' },
      body: { state: { welcomed: { 888: '2026-12-02T00:00:00Z' }, sessions: { g9: { glmConversationId: 'GLM9', thinking: 'deep' } }, lastIds: { g9: 42 } } },
    });
    assert.equal(sync.status, 200);
    assert.equal(sync.data.state.welcomed[888], '2026-12-02T00:00:00Z');
    assert.equal(sync.data.state.sessions.g9.glmConversationId, 'GLM9');
    assert.equal(sync.data.state.lastIds.g9, 42);
    // 同步结果已进本地 state
    assert.equal(bot.state.welcomed[888], '2026-12-02T00:00:00Z');

    // 运行时无需登录的 ping
    assert.equal((await call('/api/ping', { headers: { Cookie: '' } })).status, 401);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('控制台：自动生成的随机密码可登录（未配 XCAI_CONSOLE_PASSWORD 时）', async () => {
  const dir = `test/.state/console-gen-${process.pid}-${Date.now()}`;
  await rm(dir, { recursive: true, force: true });
  const { fetchImpl } = fakeGLM(['【SILENCE】']);
  const driver = new FakeDriver();
  const bot = makeBot(driver, { fetchImpl, stateFile: path.join(dir, 'state.json') });
  await bot.attachDriver(driver);
  const rc = createConsoleServer({ bot, config: { ...bot.config, consolePassword: '', consoleHost: '127.0.0.1', consolePort: 0 }, logger: {} });
  const { host, port } = await rc.listen();
  try {
    assert.equal(rc.generated, true);
    assert.ok(rc.password.length >= 8);
    const res = await fetch(`http://${host}:${port}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: rc.password }),
    });
    assert.equal(res.status, 200);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('启动时自动从远端拉取合并 state（Render 冷启动恢复 GLM 会话与宣传记录）', async () => {
  const stateFile = 'test/.state/console-startup-sync.json';
  await rm(stateFile, { force: true });
  const { fetchImpl: glmFetch } = fakeGLM(['【SILENCE】']);
  let syncCalled = 0;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/api/state/sync')) {
      syncCalled += 1;
      const local = JSON.parse(init.body).state;
      return json({ ok: true, state: mergeStates(local, {
        welcomed: { 'remote-w': '2026-12-01T00:00:00Z' },
        sessions: { gR: { glmConversationId: 'GLM-REMOTE', thinking: 'deep' } },
        lastIds: { gR: 88 },
      }) });
    }
    return glmFetch(url, init);
  };
  const driver = new FakeDriver();
  const bot = makeBot(driver, {
    fetchImpl, stateFile,
    extra: { stateSyncUrl: 'http://sync.local/api/state/sync', stateSyncToken: 'T' },
  });
  await bot.attachDriver(driver);
  assert.equal(syncCalled, 1);
  assert.equal(bot.state.welcomed['remote-w'], '2026-12-01T00:00:00Z');
  assert.equal(bot.state.sessions.gR.glmConversationId, 'GLM-REMOTE');
  assert.equal(bot.state.lastIds.gR, 88);
  // 已落盘：重启后直接可用
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.sessions.gR.glmConversationId, 'GLM-REMOTE');
  clearInterval(bot._syncTimer);
  await rm(stateFile, { force: true });
});

// ------------------------------------------------------------------ GitHub Gist 同步
test('GitHubGistStore：无 gistId 时 pull=null / push 创建私密 Gist / 之后 PATCH / 可拉回', async () => {
  const calls = [];
  let gist = null;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST' && u.pathname === '/gists') {
      const body = JSON.parse(init.body);
      gist = { id: 'gist-123', files: body.files, public: body.public };
      return json({ id: 'gist-123' }, 201);
    }
    if (u.pathname === '/gists/gist-123') {
      if (init.method === 'PATCH') {
        const body = JSON.parse(init.body);
        gist = { ...gist, files: body.files };
        return json({ id: 'gist-123' });
      }
      return json({ id: gist.id, files: gist.files });
    }
    return json({ message: 'not found' }, 404);
  };
  let savedId = '';
  const store = new GitHubGistStore({
    token: 'ghp_test', fetchImpl, onGistId: async (id) => { savedId = id; },
  });
  assert.equal(await store.pull(), null, '没有 gistId 不请求远端');
  assert.equal(calls.length, 0);

  const state1 = { welcomed: { w1: 'a' }, sessions: { g1: { glmConversationId: 'GLM1' } }, lastIds: { g1: 5 } };
  const r = await store.push(state1);
  assert.equal(r.created, true);
  assert.equal(savedId, 'gist-123');
  assert.equal(calls[0].path, '/gists');
  assert.equal(calls[0].auth, 'Bearer ghp_test');
  assert.equal(calls[0].body.public, false, '必须私密 gist');
  assert.equal(calls[0].body.files['xcai-state.json'].content, JSON.stringify(state1));

  const pulled = await store.pull();
  assert.deepEqual(pulled.sessions.g1, { glmConversationId: 'GLM1' });

  const state2 = { ...state1, lastIds: { g1: 9 } };
  await store.push(state2);
  assert.equal(calls.at(-1).method, 'PATCH');
  assert.equal((await store.pull()).lastIds.g1, 9);
});

test('GitHubGistStore：401 给明确权限提示；gist 被删（PATCH 404）自动重建', async () => {
  let patch404 = false;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (init.method === 'GET' && u.pathname.startsWith('/gists/')) return json({ message: 'Not Found' }, 404);
    if (init.method === 'PATCH') {
      if (patch404) return json({ message: 'Not Found' }, 404);
      return json({ id: 'g1' });
    }
    if (init.method === 'POST') return json({ id: 'g-new' }, 201);
    return json({ message: 'Bad credentials' }, 401);
  };
  const bad = new GitHubGistStore({ token: 'bad', gistId: 'g1', fetchImpl: async () => json({ message: 'Bad credentials' }, 401) });
  await assert.rejects(() => bad.pull(), /GitHub 鉴权失败 HTTP 401.*gist 权限/);

  const recreated = new GitHubGistStore({ token: 't', gistId: 'g-old', fetchImpl });
  assert.equal(await recreated.pull(), null, '404 → 当作没有远端');
  patch404 = true;
  const r = await recreated.push({});
  assert.equal(r.created, true);
  assert.equal(r.id, 'g-new', '旧 gist 被删后重建并更新 id');
});

test('GitHubGistStore：瞬断自动重试一次、网络错误带出底层原因码；403 配额限流单独提示恢复时间', async () => {
  let calls = 0;
  const flaky = new GitHubGistStore({
    token: 't', gistId: 'g1', retryDelayMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        const e = new TypeError('fetch failed');
        e.cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' });
        throw e;
      }
      return json({ id: 'g1', files: { 'xcai-state.json': { content: '{"lastIds":{"g":1}}' } } });
    },
  });
  const got = await flaky.pull();
  assert.equal(calls, 2, '瞬断会先退避重试一次');
  assert.equal(got.lastIds.g, 1);

  const dead = new GitHubGistStore({
    token: 't', gistId: 'g1', retries: 0,
    fetchImpl: async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; throw e; },
  });
  await assert.rejects(() => dead.pull(), /GitHub 同步网络错误: fetch failed（ECONNRESET）/);

  const reset = Math.floor(Date.now() / 1000) + 1800;
  const limited = new GitHubGistStore({
    token: 't', gistId: 'g1',
    fetchImpl: async () => new Response(JSON.stringify({ message: 'API rate limit exceeded for user' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
    }),
  });
  await assert.rejects(() => limited.pull(), /GitHub 接口限流 HTTP 403.*恢复时间/);
});

test('启动时 GitHub Gist 同步：拉取远端合并 + 首次推送本地状态（无需本机公网端口）', async () => {
  const stateFile = 'test/.state/console-gh-startup.json';
  await rm(stateFile, { force: true });
  await rm(path.join('test/.state', 'github-sync.json'), { force: true });
  let gistContent = JSON.stringify({
    welcomed: { 'gh-w': '2026-12-10T00:00:00Z' },
    lastIds: { gGh: 55 },
    sessions: { gGh: { glmConversationId: 'GLM-GH', thinking: 'deep', updatedAt: '2026-12-10T00:00:00Z' } },
  });
  let pushes = 0;
  const { fetchImpl: glmFetch } = fakeGLM([]);
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === 'api.github.com') {
      if (init.method === 'GET' && u.pathname.startsWith('/gists/')) {
        return json({ id: 'g-1', files: { 'xcai-state.json': { content: gistContent } } });
      }
      if (init.method === 'PATCH') {
        pushes += 1;
        gistContent = JSON.parse(init.body).files['xcai-state.json'].content;
        return json({ id: 'g-1' });
      }
      return json({}, 404);
    }
    return glmFetch(url, init);
  };
  const driver = new FakeDriver();
  const bot = makeBot(driver, {
    fetchImpl, stateFile,
    extra: { stateGhToken: 'ghp_t', stateGhGist: 'g-1', stateGhApi: 'https://api.github.com' },
  });
  bot.state = { lastIds: { local: 3 }, welcomed: { 'loc-w': '2026-12-11T00:00:00Z' }, sessions: {} };
  await bot.attachDriver(driver);
  assert.equal(bot.state.welcomed['gh-w'], '2026-12-10T00:00:00Z', '远端宣传记录合并进来');
  assert.equal(bot.state.sessions.gGh.glmConversationId, 'GLM-GH');
  assert.equal(bot.state.lastIds.gGh, 55);
  assert.equal(bot.state.welcomed['loc-w'], '2026-12-11T00:00:00Z');
  assert.equal(pushes, 1, '启动时应把合并结果推回 Gist，供云端下次拉取');
  const pushed = JSON.parse(gistContent);
  assert.equal(pushed.sessions.gGh.glmConversationId, 'GLM-GH');
  assert.equal(pushed.welcomed['loc-w'], '2026-12-11T00:00:00Z');
  clearInterval(bot._syncTimer);
  await rm(stateFile, { force: true });
  await rm(path.join('test/.state', 'github-sync.json'), { force: true });
});

// ------------------------------------------------------------------ 每群设置 / 会话平台槽 / 同步修复
test('mergeStates：platformSessions 并集保留双平台会话，groupSettings 取较新', () => {
  const a = {
    sessions: {
      g1: {
        aiProvider: 'qianwen-web', aiModel: 'Qwen', glmConversationId: 'G1', qianwenSessionId: 'Q1',
        updatedAt: '2026-12-18T00:10:00Z',
        platformSessions: {
          'qianwen-web|Qwen': { sessionId: 'Q1', parentReqId: 'R1', updatedAt: '2026-12-18T00:10:00Z' },
          'chatglm|glm-5.4': { conversationId: 'G1', updatedAt: '2026-12-17T00:00:00Z' },
        },
      },
    },
    groupSettings: { g1: { enabled: false, provider: 'qianwen-web', model: 'Qwen', thinking: 'deep', updatedAt: '2026-12-18T00:10:00Z' } },
  };
  const b = {
    sessions: {
      g1: {
        aiProvider: 'chatglm', aiModel: 'glm-5.4', glmConversationId: 'G1', qianwenSessionId: '',
        updatedAt: '2026-12-17T00:09:00Z',
        platformSessions: { 'chatglm|glm-5.4': { conversationId: 'G1', updatedAt: '2026-12-17T00:09:00Z' } },
      },
    },
    groupSettings: { g1: { enabled: true, provider: 'auto', model: '', thinking: 'fast', updatedAt: '2026-12-17T00:00:00Z' } },
  };
  const m = mergeStates(a, b);
  assert.equal(m.sessions.g1.aiProvider, 'qianwen-web', '较新的本地记录胜出');
  assert.equal(m.sessions.g1.qianwenSessionId, 'Q1');
  assert.equal(m.sessions.g1.glmConversationId, 'G1', '另一家会话 id 仍保留');
  assert.equal(m.sessions.g1.platformSessions['qianwen-web|Qwen'].sessionId, 'Q1');
  assert.equal(m.sessions.g1.platformSessions['chatglm|glm-5.4'].conversationId, 'G1');
  assert.equal(m.groupSettings.g1.enabled, false);
  assert.equal(m.groupSettings.g1.thinking, 'deep');
});

test('每群设置：控制台关闭启用后该群不建会话不回复；改思考/模型生效并落盘', async () => {
  const dir = `test/.state/group-settings-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const { fetchImpl, streams } = fakeGLM(['被叫到了', '【SILENCE】', '【SILENCE】']);
  const driver = new FakeDriver();
  const bot = makeBot(driver, { fetchImpl, stateFile });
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
    // 关闭群 gOff 的模型
    const off = await call('/api/sessions/gOff/settings', { method: 'PATCH', body: { enabled: false, thinking: 'max' } });
    assert.equal(off.status, 200);
    assert.equal(off.data.settings.enabled, false);
    assert.equal(off.data.settings.thinking, 'max');
    await bot.handleEvent('message.created', { id: '101', conversation_id: 'gOff', sender_id: 5, sender_display_name: '小明', content: '@XCAI 你好' });
    assert.equal(bot.sessions.has('gOff'), false, '禁用群不创建会话');
    assert.equal(driver.sent.length, 0, '禁用群不回复');
    // 重新启用（模型设置仍保留）
    const on = await call('/api/sessions/gOff/settings', { method: 'PATCH', body: { enabled: true } });
    assert.equal(on.status, 200);
    await bot.handleEvent('message.created', { id: '102', conversation_id: 'gOff', sender_id: 5, sender_display_name: '小明', content: '@XCAI 在吗' });
    await sleep(80);
    assert.equal(bot.sessions.get('gOff').backend.thinking, 'max', '该群思考档位来自每群设置');
    assert.ok(driver.sent.some((x) => x.cid === 'gOff' && x.content.includes('被叫到了')));
    // 群级模型覆盖：gOff 单独切到自定义 GLM 模型
    const sw = await call('/api/sessions/gOff/settings', { method: 'PATCH', body: { provider: 'chatglm', model: 'glm-custom', thinking: 'fast' } });
    assert.equal(sw.status, 200);
    assert.equal(sw.data.effective.provider, 'chatglm');
    assert.equal(sw.data.effective.model, 'glm-custom');
    assert.equal(bot.resolveGroupConfig('gOff').model, 'glm-custom');
    const st = await call('/api/status');
    assert.ok(st.data.models.length >= 4 && st.data.modelCatalog.length >= 4);
    // 落盘
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(saved.groupSettings.gOff.model, 'glm-custom');
    assert.equal(saved.groupSettings.gOff.thinking, 'fast');
    // 非法值拒绝
    assert.equal((await call('/api/sessions/gOff/settings', { method: 'PATCH', body: { provider: 'nope' } })).status, 400);
    assert.equal((await call('/api/sessions/gOff/settings', { method: 'PATCH', body: { thinking: 'ultra' } })).status, 400);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('getSession：按 platformSessions 续接对应平台/模型的旧会话（切回 GLM 不重开）', async () => {
  const stateFile = 'test/.state/group-platform.json';
  await rm(stateFile, { force: true });
  const { fetchImpl } = fakeGLM(['好', '【SILENCE】']);
  const driver = new FakeDriver();
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver); // 启动加载空 state；下面直接注入测试用历史状态
  bot.state.groupSettings = { gBack: { enabled: true, provider: 'chatglm', model: 'glm-5.4', thinking: 'fast', updatedAt: '2026-12-18T00:00:00Z' } };
  bot.state.sessions.gBack = {
    aiProvider: 'qianwen-web', aiModel: 'Qwen', glmConversationId: 'G-OLD', qianwenSessionId: 'Q-QWEN',
    platformSessions: {
      'chatglm|glm-5.4': { conversationId: 'G-OLD', updatedAt: '2026-12-17T00:00:00Z' },
      'qianwen-web|Qwen': { sessionId: 'Q-QWEN', parentReqId: 'R-OLD', updatedAt: '2026-12-18T00:00:00Z' },
    },
  };
  const s = bot.getSession('gBack');
  assert.equal(s.backend.provider, 'chatglm');
  assert.equal(s.backend.config.resumeConversationId, 'G-OLD', '切回 GLM 应续接旧 GLM 会话而不是新建');
  assert.equal(s.backend.rejoinHistory, true, '跨平台切回要补一段最近群聊');
  await rm(stateFile, { force: true });
});

test('元宝每群设置：控制台可单独切到 yuanbao-web，状态与模型目录同步', async () => {
  const dir = `test/.state/yuanbao-settings-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const { fetchImpl } = fakeGLM(['hi', '【SILENCE】']);
  const driver = new FakeDriver();
  const bot = makeBot(driver, { fetchImpl, stateFile, extra: { yuanbaoCookie: 'hy_token=x', yuanbaoHeaders: { 'X-Uskey': 'SIG' } } });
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
    assert.ok(st.data.modelCatalog.some((m) => m.provider === 'yuanbao-web' && m.model === 'deep_seek'));
    const patch = await call('/api/sessions/gYb/settings', { method: 'PATCH', body: { provider: 'yuanbao-web', model: 'deep_seek', thinking: 'deep' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.data.effective.provider, 'yuanbao-web');
    assert.equal(patch.data.effective.model, 'deep_seek');
    const s = bot.getSession('gYb');
    assert.equal(s.backend.provider, 'yuanbao-web');
    assert.equal(s.backend.model, 'deep_seek');
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(saved.groupSettings.gYb.provider, 'yuanbao-web');
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('人工接管状态会落盘：重启后仍保持暂停', async () => {
  const stateFile = `test/.state/pause-${process.pid}-${Date.now()}/state.json`;
  const opts = { fetchImpl: async () => new Response('{}'), stateFile };
  const bot = makeBot(new FakeDriver(), opts);
  await bot.setGroupPaused('77', true);
  const again = makeBot(new FakeDriver(), opts);
  await again._loadState();
  assert.equal(again.getSession('77').paused, true);
  await again.setGroupPaused('77', false);
  assert.equal(again.getGroupSettings('77').paused, undefined);
});

test('isPrivateUrl：拦截本机/内网，放行公网', async () => {
  const { isPrivateUrl } = await import('../src/net-guard.js');
  for (const u of ['http://127.0.0.1:7788/a.png', 'http://localhost/x', 'http://169.254.169.254/meta', 'http://10.0.0.2/', 'http://192.168.1.1/', 'http://[::1]/', 'http://2130706433/']) assert.equal(isPrivateUrl(u), true, u);
  for (const u of ['https://chat-api.kuke.ink/a.png', 'https://example.com/a.jpg', 'http://8.8.8.8/']) assert.equal(isPrivateUrl(u), false, u);
});
