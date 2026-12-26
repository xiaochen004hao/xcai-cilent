// 会话/群隔离/节流/防抖/回应可见/游标与清空记忆 的功能测试
// 绝不写入生产 .state：全部落 test/.state 临时目录
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { XCAIBot } from '../src/bot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const okCompletion = (content) => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.history = [];
    this._n = 0;
  }
  onEvent() {}
  async sendMessage(cid, content) { this.sent.push({ cid, content }); this._n += 1; return { id: 9000 + this._n }; }
  async getMessages(cid, limit = 50) {
    const arr = this.history
      .filter((m) => String(m.conversation_id ?? cid) === String(cid))
      .sort((a, b) => Number(a.id) - Number(b.id));
    return arr.slice(-Math.max(1, Number(limit) || 50));
  }
  async getMembers() { return []; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3 }; }
  async getOnlineUsers() { return '[]'; }
  async getUser(id) { return { user: { id, nickname: id === 7 ? '小红' : (id === 8 ? '小刚' : `用户${id}`) } }; }
}

function makeBot(over = {}) {
  return new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: path.join('test/.state', `_session-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`),
    ...over,
  });
}

/** 给会话装上假模型：记录每次提问文本，返回 SILENCE，不碰真实后端 */
function stubSession(session, replies = []) {
  const asked = [];
  session._ensureInitialized = async () => { session.initialized = true; };
  session._ask = async (text) => {
    asked.push(String(text));
    return replies[Math.min(asked.length - 1, replies.length - 1)] ?? '【SILENCE】';
  };
  return asked;
}

// ------------------------------------------------------------------ 默认模型/降级链
test('默认配置：主模型 GLM-5.3-Flash，降级链 DeepSeek-V4.1-Flash → Hy4.1-flash（含默认降级客户端构建）', async () => {
  const bot = makeBot({
    mainProvider: 'amd', amdApiKey: 'K', amdBase: 'https://amd.test/v1',
    model: 'GLM-5.3-Flash', amdFallbackModels: ['DeepSeek-V4.1-Flash', 'Hy4.1-flash'],
    thumb: false,
  });
  bot.saveState = async () => {};
  assert.equal(bot.config.model, 'GLM-5.3-Flash');
  assert.deepEqual(bot.config.amdFallbackModels, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.ok(bot.fallback, '应构建降级客户端');
  assert.deepEqual(bot.fallback.models, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  await rm(bot.config.stateFile, { force: true });
});

test('降级链接力：GLM 满载 → DeepSeek 也满载 → 自动落到最后兜底 Hy4.1-flash 顶一轮', async () => {
  const seen = [];
  const fetchImpl = async (_url, init = {}) => {
    const body = JSON.parse(init.body);
    seen.push(body.model);
    if (body.model === 'GLM-5.3-Flash' || body.model === 'DeepSeek-V4.1-Flash') {
      return new Response(JSON.stringify({ detail: { error: { message: `Model '${body.model}' is at capacity; you can also use another model` } } }), {
        status: 429, headers: { 'Content-Type': 'application/json' },
      });
    }
    return okCompletion('兜底模型在呢');
  };
  const dir = `test/.state/chain-${process.pid}-${Date.now()}`;
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'K', amdBase: 'https://amd.test/v1',
    model: 'GLM-5.3-Flash', amdFallbackModels: ['DeepSeek-V4.1-Flash', 'Hy4.1-flash'],
    thinking: 'fast', amdConcurrency: 1, amdMinIntervalMs: 0, amdMaxRetries: 2,
    persistCredentials: false, storageDir: 'test/.state', stateFile: path.join(dir, 'state.json'),
    fetchImpl, logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gChain', sender_id: 5, sender_display_name: '小明', content: '@XCAI 在吗' });
  assert.ok(driver.sent.some((x) => x.content === '兜底模型在呢'), '应由 Hy4.1-flash 回复');
  assert.deepEqual(seen.slice(0, 3), ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.equal(bot.getSession('gChain').lastModelUsed, 'Hy4.1-flash');
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 每群游标 + 清空记忆
test('每群 lastSeenMessageId：历史只注入未见过的消息；清空记忆后旧记录不再补回来（按群隔离）', async () => {
  const dir = `test/.state/cursor-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  const bodies = [];
  const fetchImpl = async (_url, init = {}) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return okCompletion('【SILENCE】');
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'GLM-5.3-Flash',
    thinking: 'fast', amdConcurrency: 1, amdMinIntervalMs: 0, amdMaxRetries: 0,
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '', throttleEnabled: false,
  });
  const driver = new FakeDriver();
  driver.history = [
    { id: 1, conversation_id: 'gA', sender_id: 5, sender_display_name: '小明', content: '旧消息甲', created_at: '2026-12-26T01:00:00Z' },
    { id: 2, conversation_id: 'gA', sender_id: 5, sender_display_name: '小明', content: '旧消息乙', created_at: '2026-12-26T01:01:00Z' },
    { id: 3, conversation_id: 'gB', sender_id: 6, sender_display_name: '小李', content: 'B群旧消息', created_at: '2026-12-26T01:02:00Z' },
  ];
  await bot.attachDriver(driver);

  // 群 A 第一次发言（id 10）：游标 0 → 未见过的历史（1/2）随首轮一起注入
  await bot.handleEvent('message.created', { id: '10', conversation_id: 'gA', sender_id: 5, sender_display_name: '小明', content: '@XCAI 第一句' });
  assert.equal(bot.getMessageCursor('gA'), 10, '模型看到 id 10 后游标推进到 10');
  assert.equal(bot.getMessageCursor('gB'), 0, '群 B 不受群 A 影响');
  const firstText = JSON.stringify(bodies[0]);
  assert.match(firstText, /旧消息甲/, '首次会话应注入未见过的历史');
  assert.match(firstText, /旧消息乙/);
  assert.doesNotMatch(firstText, /B群旧消息/, '不能把 B 群历史混进 A 群');

  // 清空前补一条更新的旧消息（id 10 已有；history 更新为含 id 10 的内容）
  driver.history.push({ id: 10, conversation_id: 'gA', sender_id: 5, sender_display_name: '小明', content: '清空前说的最后一句', created_at: '2026-12-26T01:05:00Z' });
  bot.setMessageCursor('gB', 500); // 单独推进 B 群游标，验证隔离
  // 清空群 A 记忆：游标应推进到当前最新消息 id（10），不等于重置成 0
  await bot.resetSessionMemory('gA');
  assert.equal(bot.getMessageCursor('gA'), 10, '清空记忆 = 游标推进到最新消息，旧记录视为已读过');
  assert.equal(bot.getMessageCursor('gB'), 500, '清空 A 不影响 B 的游标');

  const before = bodies.length;
  // 清空后发一条新消息（id 11）：新会话首轮不应再带旧消息资料
  await bot.handleEvent('message.created', { id: '11', conversation_id: 'gA', sender_id: 5, sender_display_name: '小明', content: '@XCAI 清空后的新问题' });
  assert.ok(bodies.length > before, '清空后应正常请求模型');
  const afterText = JSON.stringify(bodies.slice(before));
  assert.doesNotMatch(afterText, /旧消息甲/, '清空后旧记录不应被补回');
  assert.doesNotMatch(afterText, /旧消息乙/);
  assert.doesNotMatch(afterText, /清空前说的最后一句/);
  assert.match(afterText, /清空后的新问题/);
  assert.equal(bot.getMessageCursor('gA'), 11, '新消息被模型看到后游标推进到 11');

  // 游标落盘（重启/同步后仍有效）
  await bot.saveState();
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(stateFile, 'utf8'));
  assert.equal(saved.messageCursors.gA, 11);
  assert.equal(saved.messageCursors.gB, 500);
  await rm(dir, { recursive: true, force: true });
});

test('状态合并 mergeStates：messageCursors 按群取较大值（只增不减）', async () => {
  const { mergeStates } = await import('../src/statesync.js');
  const merged = mergeStates(
    { messageCursors: { g1: 100, g2: 30 } },
    { messageCursors: { g1: 120, g2: 5, g3: 77 } },
  );
  assert.deepEqual(merged.messageCursors, { g1: 120, g2: 30, g3: 77 });
});

// ------------------------------------------------------------------ 低活跃节流模式
test('节流模式：冷清群单条普通消息先攒着不请求；1 分钟内第 2 条触发响应并把多条按格式一起给模型', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstWindowMs: 60000, throttleBurstCount: 2, throttleIdleMs: 60000 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gT');
  const asked = stubSession(s);

  // 单条普通消息：节流累积，不调用模型
  await bot.handleEvent('message.created', { id: '101', conversation_id: 'gT', sender_id: 5, sender_display_name: '小明', content: '今天天气不错' });
  assert.equal(asked.length, 0, '冷清群单条消息先攒着');
  assert.equal(s.pending.length, 1);
  assert.equal(s.inThrottleMode(), true);

  // 1 分钟内第 2 条 → 频率够了 → 响应；两条按 `#id 昵称：内容` 格式一起提交
  await bot.handleEvent('message.created', { id: '102', conversation_id: 'gT', sender_id: 5, sender_display_name: '小明', content: '有人吗' });
  assert.equal(asked.length, 1, '第 2 条触发响应');
  assert.match(asked[0], /#101 小明\(#5\)：今天天气不错/);
  assert.match(asked[0], /#102 小明\(#5\)：有人吗/);
  assert.equal(s.inThrottleMode(), false, '响应后进入活跃期');

  // 活跃期内单条普通消息也正常响应
  await bot.handleEvent('message.created', { id: '103', conversation_id: 'gT', sender_id: 5, sender_display_name: '小明', content: '嗯嗯' });
  assert.equal(asked.length, 2, '活跃期内正常处理');
  assert.match(asked[1], /#103 小明\(#5\)：嗯嗯/);
});

test('节流模式：消息里出现 xcai/XCAI 等字样立即响应（不区分大小写）；3 分钟无消息后回到节流', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstWindowMs: 30, throttleBurstCount: 2, throttleIdleMs: 60 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gT2');
  const asked = stubSession(s);

  // 小写 xcai 也算叫到 → 单条立即响应
  await bot.handleEvent('message.created', { id: '201', conversation_id: 'gT2', sender_id: 5, sender_display_name: '小明', content: 'hey xcai 帮我看看' });
  assert.equal(asked.length, 1, '提到 xcai 立即响应');
  assert.match(asked[0], /hey xcai 帮我看看/);
  assert.equal(s.inThrottleMode(), false, '进入活跃期');

  // 等到活跃期过期（idle 60ms）→ 回到节流模式
  await sleep(90);
  assert.equal(s.inThrottleMode(), true, '一段时间没有消息回到节流模式');
  await bot.handleEvent('message.created', { id: '202', conversation_id: 'gT2', sender_id: 5, sender_display_name: '小明', content: '一条没人理的普通消息' });
  assert.equal(asked.length, 1, '回到节流后单条普通消息再次先攒着');
  assert.equal(s.pending.length, 1);

  // 大写 XCAI 同样触发
  await bot.handleEvent('message.created', { id: '203', conversation_id: 'gT2', sender_id: 5, sender_display_name: '小明', content: 'XCAI 出来' });
  assert.equal(asked.length, 2);
  assert.match(asked[1], /#202 小明\(#5\)：一条没人理的普通消息/);
  assert.match(asked[1], /#203 小明\(#5\)：XCAI 出来/);
});

test('节流模式：群会话严格隔离（A 群攒着的消息/活跃期不影响 B 群）', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstWindowMs: 60000, throttleBurstCount: 2, throttleIdleMs: 60000 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const sA = bot.getSession('gIsoA');
  const sB = bot.getSession('gIsoB');
  const askedA = stubSession(sA);
  const askedB = stubSession(sB);

  // A 群单条 → 节流攒着
  await bot.handleEvent('message.created', { id: '301', conversation_id: 'gIsoA', sender_id: 5, sender_display_name: '小明', content: 'A群闲聊' });
  assert.equal(askedA.length, 0);
  assert.equal(sB.pending.length, 0, 'A 群的消息不能落进 B 群 pending');

  // B 群点名叫机器人 → 只触发 B 群；A 群的累积不受影响
  await bot.handleEvent('message.created', { id: '302', conversation_id: 'gIsoB', sender_id: 6, sender_display_name: '小李', content: '@XCAI B群问一下' });
  assert.equal(askedB.length, 1);
  assert.match(askedB[0], /B群问一下/);
  assert.doesNotMatch(askedB[0], /A群闲聊/, 'B 群的提问不能带上 A 群消息');
  assert.equal(askedA.length, 0, 'A 群仍处于节流');
  assert.equal(sA.pending.length, 1);
  assert.equal(sB.inThrottleMode(), false, 'B 群进入活跃期');
  assert.equal(sA.inThrottleMode(), true, 'A 群仍在节流模式');
});

test('节流模式：群里最近一条是 XCAI 发的且 30 分钟内，群友单条消息也继续响应；超时/中间有人说过话则不算', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstWindowMs: 60, throttleBurstCount: 2, throttleIdleMs: 60 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gFU');
  const asked = stubSession(s);

  // 机器人自己在群里发过一条（走真实 _send 路径记账，不排回声）
  await s._send('我先说一句', { echo: false });
  assert.ok(s._throttle.lastBotAt > 0, '机器人发消息后应记下时间');
  assert.equal(s.inThrottleMode(), true, '此时仍在节流模式');
  assert.equal(asked.length, 0);

  // 群友单条消息（没叫 XCAI、频率也不够）→ 因为上一条是 XCAI 发的，放行并进入活跃期
  await bot.handleEvent('message.created', { id: '801', conversation_id: 'gFU', sender_id: 5, sender_display_name: '小明', content: '哈哈哈真的假的' });
  assert.equal(asked.length, 1, '群友在接 XCAI 的话，单条也响应');
  assert.match(asked[0], /哈哈哈真的假的/);
  assert.equal(s.inThrottleMode(), false, '进入活跃期');
  assert.equal(s._throttle.lastBotAt, 0, '真人接话后「最近一条是机器人」状态清零');

  // 活跃期过期 → 回到节流；此时最近一条是群友发的，再来单条普通消息不触发
  await sleep(90);
  assert.equal(s.inThrottleMode(), true);
  await bot.handleEvent('message.created', { id: '802', conversation_id: 'gFU', sender_id: 5, sender_display_name: '小明', content: '随便聊一句' });
  assert.equal(asked.length, 1, '最近一条不是 XCAI 发的，单条继续攒着');
  assert.equal(s.pending.length, 1);

  // 机器人又说话了 → 下一条群友消息再次算接话
  await s._send('对呀', { echo: false });
  await bot.handleEvent('message.created', { id: '803', conversation_id: 'gFU', sender_id: 5, sender_display_name: '小明', content: '那确实' });
  assert.equal(asked.length, 2, '机器人再次发言后群友接话又触发');
  assert.match(asked[1], /那确实/);
});

test('节流模式：接话窗口可配（默认 30 分钟），超过窗口后单条消息不再因为上一条是 XCAI 而触发', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstCount: 2, throttleIdleMs: 60000, throttleFollowupWindowMs: 50 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gFU2');
  const asked = stubSession(s);
  await s._send('我说完了', { echo: false });
  await sleep(80);
  await bot.handleEvent('message.created', { id: '811', conversation_id: 'gFU2', sender_id: 5, sender_display_name: '小明', content: '过了很久才回' });
  assert.equal(asked.length, 0, '超过接话窗口就不再算在回 XCAI');
  assert.equal(s.pending.length, 1);
  assert.equal(s.inThrottleMode(), true);
});

// ------------------------------------------------------------------ 2 秒滑动防抖合批
test('防抖合批：每来一条新消息重新计时，直到安静下来才把多条一起按原格式交给模型', async () => {
  const bot = makeBot({ batchMs: 160, batchMaxWaitMs: 5000, throttleEnabled: false });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gDeb');
  const asked = stubSession(s);

  const p1 = s.enqueue({ id: '401', conversation_id: 'gDeb', sender_id: 5, sender_display_name: '小明', content: '第一条' });
  await sleep(90);
  const p2 = s.enqueue({ id: '402', conversation_id: 'gDeb', sender_id: 5, sender_display_name: '小明', content: '第二条' });
  await sleep(90);
  const p3 = s.enqueue({ id: '403', conversation_id: 'gDeb', sender_id: 5, sender_display_name: '小明', content: '第三条' });
  // 距第一条已 180ms（> 160ms），但最后一条才过 0ms：还在滑动窗口内，不应提前提交
  await sleep(40);
  assert.equal(asked.length, 0, '有新消息就重新等，不能提前提交');
  await Promise.all([p1, p2, p3]);
  assert.equal(asked.length, 1, '安静后只提交一轮');
  assert.match(asked[0], /#401 小明\(#5\)：第一条/);
  assert.match(asked[0], /#402 小明\(#5\)：第二条/);
  assert.match(asked[0], /#403 小明\(#5\)：第三条/);
});

// ------------------------------------------------------------------ 点赞/撤回/成员变动可见（静默提示）
test('群友点赞等回应：只攒成静默提示不单独烧请求；下一次正常回复时模型能看到（含点的是自己哪句话）；按群隔离', async () => {
  const bot = makeBot({ throttleEnabled: true, throttleBurstCount: 2, throttleIdleMs: 60000 });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gR');
  const asked = stubSession(s);
  // 机器人自己刚发过的一条消息
  s._rememberSent({ id: 500 }, '今天天气不错');

  // 群友给机器人的消息点赞 → 不触发模型请求
  await bot.handleEvent('message.reaction.updated', {
    conversation_id: 'gR', message_id: 500,
    reactions: [{ emoji: '👍', count: 1, users: [{ id: 7, nickname: '小红' }] }],
  });
  assert.equal(asked.length, 0, '点赞不单独触发请求');
  assert.equal(s.pending.length, 1, '攒成一条静默提示');

  // 重复投递同一份快照 → 不重复攒
  await bot.handleEvent('message.reaction.updated', {
    conversation_id: 'gR', message_id: 500,
    reactions: [{ emoji: '👍', count: 1, users: [{ id: 7, nickname: '小红' }] }],
  });
  assert.equal(s.pending.length, 1, '没有变化不重复记录');

  // 撤回 + 成员退群也以静默提示塞进本群
  await bot.handleEvent('message.recalled', { conversation_id: 'gR', message_id: 600, recalled_by_id: 7 });
  await bot.handleEvent('group.member.left', { conversation_id: 'gR', user_id: 8 });
  assert.equal(asked.length, 0, '这些背景信息同样不单独触发请求');

  // 下一次正常消息到来 → 一起带进模型上下文
  await bot.handleEvent('message.created', { id: '601', conversation_id: 'gR', sender_id: 7, sender_display_name: '小红', content: '@XCAI 看看' });
  assert.equal(asked.length, 1, '正常消息触发一轮请求');
  const q = asked[0];
  assert.match(q, /小红/, '回应人昵称');
  assert.match(q, /点了 👍/, '回应表情');
  assert.match(q, /今天天气不错/, '能对上点的是机器人说过的哪句话');
  assert.match(q, /撤回了消息 #600/, '撤回事件可见');
  assert.match(q, /小刚.*退出了本群/, '成员变动可见');
  assert.equal(bot.sessions.has('gOther'), false, '回应/撤回事件不能凭空造出别的群会话');
});

test('防抖上限 batchMaxWaitMs：一直有新消息也不会无限等下去（防刷屏饿死）', async () => {
  const bot = makeBot({ batchMs: 300, batchMaxWaitMs: 150, throttleEnabled: false });
  bot.saveState = async () => {};
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  const s = bot.getSession('gCap');
  const asked = stubSession(s);
  const t0 = Date.now();
  const p1 = s.enqueue({ id: '701', conversation_id: 'gCap', sender_id: 5, sender_display_name: '小明', content: '刷屏1' });
  await sleep(60);
  const p2 = s.enqueue({ id: '702', conversation_id: 'gCap', sender_id: 5, sender_display_name: '小明', content: '刷屏2' });
  await Promise.all([p1, p2]);
  const elapsed = Date.now() - t0;
  assert.equal(asked.length, 1, '达到最长等待后必须先处理一批');
  assert.ok(elapsed >= 120 && elapsed < 280, `应在 batchMaxWaitMs 左右就提交（不是 300+60ms），实际等了 ${elapsed}ms`);
  assert.match(asked[0], /刷屏1/);
});
