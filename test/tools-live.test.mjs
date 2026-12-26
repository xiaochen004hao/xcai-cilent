// 工具系统补充测试：搜索/头像/CCW/入群事件/重新检测 等（离线 mock）
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRunner } from '../src/tools.js';
import { KukeDriver } from '../src/kuke.js';
import { XCAIBot } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';
import { convertNativeToolCalls, cleanOutgoingText } from '../src/format.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

function makeBotWith({ driverFetch, stateFile }) {
  const driver = new KukeDriver({ botKey: 'K', apiBase: 'https://kuke.test/api/v1', log: () => {}, fetchImpl: driverFetch });
  driver.botUserId = 1253;
  const bot = new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, mainProvider: 'amd', amdApiKey: 'k',
    amdBase: 'https://amd.test/v1', amdMaxRetries: 0, fetchImpl: async () => json({ detail: 'offline' }, 400),
    stateFile, stateSyncUrl: '',
  });
  return { driver, bot };
}

async function startConsole(bot) {
  const rc = createConsoleServer({ bot, config: { ...bot.config, consolePassword: 'pw', consoleHost: '127.0.0.1', consolePort: 0 }, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const { host, port } = await rc.listen();
  const base = `http://${host}:${port}`;
  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
  const call = async (p, opts = {}) => {
    const res = await fetch(base + p, { method: opts.method || 'GET', headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return { rc, base, call };
}

test('search消息：@发送者 / 类别前缀 / 空结果；search用户：无令牌时退化到本群成员', async () => {
  const calls = [];
  const communityApi = async (method, p, opts) => {
    calls.push([p, opts?.query]);
    if (p === '/users/search') throw new Error('401 用户令牌无效');
    if (p === '/conversations/2248/messages/search') {
      const q = opts?.query || {};
      if (q.category === 'image') return { total: 0, items: [], has_more: false };
      return { total: 1, has_more: false, items: [{ message: { id: 1637082, sender_id: 643, sender_display_name: 'XiaoChen002Hao', sender_level: 7, content: '把他头像发出来', created_at: '2026-12-26T02:33:22Z' } }] };
    }
    throw new Error('未知接口');
  };
  const runner = createToolRunner({
    getMembers: async () => [{ user_id: 643, role: 'owner', user: { id: 643, nickname: 'XiaoChen002Hao', username: '247111583', bio: '隔岸观火', avatar_url: 'https://cdn/643.png' } }],
    getUser: async (id) => ({ user: { id, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/643.png' } }),
  });
  const ctx = { conversationId: '2248', botUserId: 1253, communityApi, getHistory: async () => [] };
  const r = await runner.run(':[>search消息图片: @XiaoChen002Hao', ctx);
  assert.match(r, /没有找到匹配的消息/);
  const r2 = await runner.run(':[>search消息头像 @643 全部', ctx);
  assert.match(r2, /匹配总数/);
  assert.match(r2, /XiaoChen002Hao/);
  // 用户搜索接口 401 → 降级到本群成员
  const u = await runner.run(':[>search用户XiaoChen', ctx);
  assert.match(u, /【站内用户】/);
  assert.match(u, /XiaoChen002Hao/);
  assert.match(u, /隔岸观火/);
});

test('ccw：CCW 名片（正在玩/好友关系/共同好友）；search组队/动态/话题/机器人 无令牌时给出可执行提示不崩', async () => {
  const runner = createToolRunner({
    getUser: async (id) => ({ user: { id, nickname: '小陈', ccw_student_oid: 'oid123', ccw_name: '小陈CCW', avatar_url: 'https://cdn/a.png' } }),
    communityApi: async (method, p) => {
      if (p === '/ccw/users/oid123') return { ccw_oid: 'oid123', has_account: true, online: true, friendship: 'friend', mutual_friend_count: 3, mutual_group_count: 2, activity: { kind: 'play', title: 'KukeChat NEXT', ccw_oid: 'w1', cover_url: 'https://cdn/c.png' }, user: { id: 643, nickname: '小陈', ccw_student_oid: 'oid123', ccw_name: '小陈CCW', ccw_follower_count: 88 } };
      if (p === '/users/search') return [{ id: 643, nickname: '小陈', username: 'xc' }];
      throw new Error('401 用户令牌无效或过期');
    },
  });
  // 查人用正常接口；其它社区搜索接口都不可用（无令牌）
  const ctx = {
    conversationId: '2248',
    getMembers: async () => [],
    getUser: async (id) => ({ user: { id, nickname: '小陈', username: 'xc', ccw_student_oid: 'oid123', ccw_name: '小陈CCW', avatar_url: 'https://cdn/a.png' } }),
    communityApi: async (method, p) => {
      if (p === '/users/search') return [{ id: 643, nickname: '小陈', username: 'xc' }];
      if (p === '/ccw/users/oid123') return { ccw_oid: 'oid123', has_account: true, online: true, friendship: 'friend', mutual_friend_count: 3, mutual_group_count: 2, activity: { kind: 'play', title: 'KukeChat NEXT', ccw_oid: 'w1' }, user: { id: 643, nickname: '小陈', ccw_student_oid: 'oid123', ccw_name: '小陈CCW', ccw_follower_count: 88 } };
      throw new Error('401 用户令牌无效或过期');
    },
  };
  const c = JSON.parse(await runner.run(':[>ccw小陈', ctx));
  assert.equal(c.CCW号, 'oid123');
  assert.equal(c.正在做.类型, '在玩');
  assert.equal(c.正在做.内容, 'KukeChat NEXT');
  assert.equal(c.好友关系, '好友');
  assert.equal(c.共同好友数, 3);
  assert.equal(c.共同群数, 2);
  assert.match(c.CCW主页, /ccw\.site\/student\/oid123/);
  // 社区接口都不可用 → 提示令牌问题（不是崩）
  for (const cmd of [':[>search组队美术', ':[>search动态HorseChat', ':[>search话题', ':[>search机器人XCAI']) {
    const out = await runner.run(cmd, ctx);
    assert.match(out, /用户令牌|不可用|失败/, `${cmd} 应给出可读提示`);
    assert.doesNotMatch(out, /Error: 401|undefined|NaN/);
  }
});

test('review 待审批列表带申请人昵称与资料', async () => {
  const runner = createToolRunner({
    getUser: async (id) => ({ user: { id, nickname: '申请人甲', username: 'apply1', account_level: 4, ccw_student_oid: 'oid1', bio: '想进群学习' } }),
  });
  const ctx = {
    conversationId: '2248',
    listJoinRequests: async () => [{ id: 31, user_id: 777, request_note: '想进来' }],
    reviewJoinRequest: async () => ({}),
  };
  const out = await runner.run(':[>review', ctx);
  assert.match(out, /申请#31/);
  assert.match(out, /申请人甲/);
  assert.match(out, /@apply1/);
  assert.match(out, /Lv\.4/);
  assert.match(out, /想进群学习/);
});

test('原生工具调用泄漏（DSML / tool_call / JSON）→ 转成 :[> 工具标记，绝不会把乱码发到群里', async () => {
  // 1) DSML 变体（DeepSeek 实际泄漏过的格式，含全角/半角 bar）
  const dsml = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="search">\n<｜DSML｜ parameter name="message" string="true">头像 @643</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  const r1 = convertNativeToolCalls(dsml);
  assert.equal(r1.text, '');
  assert.deepEqual(r1.calls, [':[>search头像 @643']);
  const dsmlAvatar = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="avatar">\n<｜DSML｜ parameter name="name" string="true">XiaoChen002Hao</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  // 2) DSML function_calls + avatar
  const r2 = convertNativeToolCalls('<｜DSML｜function_calls>\n<｜DSML｜invoke name="avatar">\n<｜DSML｜parameter name="name" string="true">XiaoChen002Hao</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>');
  assert.deepEqual(r2.calls, [':[>avatarXiaoChen002Hao']);
  // 3) tool_call JSON + 前导正文
  const r3 = convertNativeToolCalls('好嘞\n<tool_call>{"name":"avatar","arguments":{"name":"磨不比"}}</tool_call>');
  assert.equal(r3.text, '好嘞');
  assert.deepEqual(r3.calls, [':[>avatar磨不比']);
  // 4) 整条回复就是 JSON 调用
  const r4 = convertNativeToolCalls('{"name":"search","arguments":{"type":"消息","keyword":"头像 @643"}}');
  assert.equal(r4.text, '');
  assert.deepEqual(r4.calls, [':[>search消息:头像 @643']);
  // 5) 正常回复不受影响
  assert.deepEqual(convertNativeToolCalls('普通回复 :[>avatarX').calls, []);
  // 6) cleanOutgoingText 兜底：漏网 DSML 不会发到群里
  assert.equal(cleanOutgoingText(dsml), '');
  assert.equal(cleanOutgoingText('普通回复，没有调用'), '普通回复，没有调用');

  // 7) 端到端：模型吐出 DSML → Session 接住 → 执行 avatar → 头像发出
  const sent = [];
  const bot = new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, throttleEnabled: false,
    mainProvider: 'amd', amdApiKey: 'k', amdBase: 'https://amd.test/v1', amdMinIntervalMs: 0,
    stateFile: 'test/.state/_native-call.json', stateSyncUrl: '',
    fetchImpl: async () => json({ choices: [{ message: { content: dsmlAvatar } }] }),
  });
  const driver = new (await import('../src/drivers.js')).DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.sendMessage = async (_cid, content) => { sent.push(content); return { id: 1 }; };
  driver.getMembers = async () => [{ user_id: 643, role: 'owner', user: { id: 643, nickname: 'XiaoChen002Hao', avatar_url: 'https://cdn/643.png' } }];
  driver.sendImageFromUrl = async (_cid, url) => { sent.push(`[图]${url}`); return { id: 2 }; };
  driver.getMessages = async () => [];
  await bot.attachDriver(driver);
  const s = bot.getSession('gNative');
  s._ensureInitialized = async () => { s.initialized = true; };
  const asked = [];
  s._ask = async (text) => {
    asked.push(text);
    // 第一轮模型吐出 DSML；工具执行后的续问返回沉默
    return asked.length === 1 ? dsmlAvatar : '【SILENCE】';
  };
  const origRun = bot.toolRunner.run.bind(bot.toolRunner);
  const executed = [];
  bot.toolRunner.run = async (cmd, ctx) => { executed.push(cmd); return origRun(cmd, ctx); };
  await s.enqueue({ id: '1', conversation_id: 'gNative', sender_id: 5, sender_display_name: '小明', content: '把他头像发出来' });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(executed.some((c) => c.startsWith(':[>avatar')), `应把 DSML 转成 avatar 工具调用（实际执行：${executed.join(' / ')}）`);
  assert.ok(sent.includes('[图]https://cdn/643.png'), '接住 DSML 后真的把头像发出去了');
  assert.ok(!sent.some((t) => /DSML|｜/.test(t)), '群里不能出现 DSML 乱码');
  assert.equal(asked.length, 2, '工具执行后应续问一轮');
  await (await import('node:fs/promises')).rm('test/.state/_native-call.json', { force: true });
});

test('重新检测：仍 404 → 确认不可用并重新冷却；恢复后 → 正常', async () => {
  const dir = 'test/.state/_recheck';
  const fs = await import('node:fs/promises');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  let broken = true;
  const { driver, bot } = makeBotWith({
    stateFile: `${dir}/state.json`,
    driverFetch: async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/conversations/14158')) {
        if (broken) return json({ detail: 'Bot is not installed in this conversation' }, 404);
        return json({ id: 14158, title: '回来了', display_title: '回来了', member_count: 4, bot_enabled: true });
      }
      // 会话列表里始终没有 14158（机器人不在该会话）；它只能通过 GET /conversations/14158 确认
      if (u.pathname.endsWith('/bot-api/conversations')) return json([]);
      return json({});
    },
  });
  await bot.attachDriver(driver);
  bot.state.sessions['14158'] = { aiProvider: 'amd', aiModel: 'DeepSeek-V4.1-Flash', messageCount: 6 };
  // 第一轮：列表没有它 + GET 404 → failCount 1；第二轮（force）：再 GET 404 → 达到阈值 → missing + 冷却
  await bot.groups.refreshMany(['14158']);
  assert.equal(driver.getConversationHealth('14158').failCount, 1);
  await bot.groups.refreshMany(['14158'], { force: true });
  assert.equal(driver.getConversationHealth('14158').status, 'missing');
  const { rc, call } = await startConsole(bot);
  try {
    // 仍坏：recheck 一次（单次 404）→ 人工确认仍不可用 → 回到 missing + 冷却，计数仍只 +1 累计
    const r1 = await call('/api/sessions/14158/recheck', { method: 'POST', body: {} });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.conversationUnavailable, true);
    assert.equal(r1.data.link.status, 'missing');
    const h = driver.getConversationHealth('14158');
    assert.equal(h.status, 'missing');
    assert.equal(h.failCount, 2, '重新检测失败一次就确认（达到阈值）');
    assert.ok(h.nextCheckAt > Date.now());
    // 修好后再 recheck → 恢复
    broken = false;
    const r2 = await call('/api/sessions/14158/recheck', { method: 'POST', body: {} });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.conversationUnavailable, false);
    assert.equal(r2.data.session.title, '回来了');
    assert.equal(driver.isConversationUnavailable('14158'), false);
  } finally {
    await rc.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
