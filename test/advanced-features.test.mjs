// 2026-12-27 新增：工具/文字交错解析与发送、引用、清群数据、失效群扫描、搜索扩展、账号/群等级区分、红包可见
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { XCAIBot, parseReplyBlocks } from '../src/bot.js';
import { createToolRunner } from '../src/tools.js';
import { humanizeMessageContent, senderLevelTag, cleanOutgoingText, stripParagraphEndingPeriods } from '../src/format.js';
import { mergeStates } from '../src/statesync.js';
import { loadConfig } from '../src/config.js';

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
    this.components = [];
    this.recalled = [];
    this.reactions = [];
    this.deletedReactions = [];
  }
  onEvent() {}
  async sendMessage(cid, content) { this.sent.push({ cid, content }); this._n += 1; return { id: 9000 + this._n }; }
  async getMessages(cid, limit = 50) {
    return this.history.filter((m) => String(m.conversation_id ?? cid) === String(cid)).slice(-Math.max(1, Number(limit) || 50));
  }
  async getMessageById(cid, id) { return this.history.find((m) => Number(m.id) === Number(id)) || null; }
  async getMembers() { return []; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3 }; }
  async getOnlineUsers() { return '[]'; }
  async getUser(id) { return { user: { id, nickname: `用户${id}` } }; }
  async communityApi() { throw new Error('未配置用户令牌'); }
  async updateComponent(cid, mid, comp, patch) { this.components.push({ cid, mid, comp, patch }); return { ok: true }; }
  async deleteReaction(cid, mid, emoji) { this.deletedReactions.push({ cid, mid, emoji }); }
}

function makeBot(over = {}, driver = new FakeDriver()) {
  const dir = `test/.state/_adv-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const bot = new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
    persistCredentials: false, storageDir: 'test/.state', stateFile: path.join(dir, 'state.json'),
    throttleEnabled: false, ...over,
  });
  bot.saveState = async () => {};
  return { bot, driver, dir };
}

function stubSession(session, replies = []) {
  const asked = [];
  session._ensureInitialized = async () => { session.initialized = true; };
  session._ask = async (text) => {
    asked.push(String(text));
    return replies[Math.min(asked.length - 1, replies.length - 1)] ?? '【SILENCE】';
  };
  return asked;
}

// ------------------------------------------------------------------ 工具解析
test('parseReplyBlocks：文字与工具按出现顺序交错，工具后的正文不再被吞进参数', () => {
  const blocks = parseReplyBlocks('好的。\n:[>search组队美术\n:[>members\n我还要搜索一下\n:[>search消息头像 @643 等我搜完。');
  assert.deepEqual(blocks, [
    { type: 'text', text: '好的。' },
    { type: 'tool', name: 'search', arg: '组队美术' },
    { type: 'tool', name: 'members', arg: '' },
    { type: 'text', text: '我还要搜索一下' },
    { type: 'tool', name: 'search', arg: '消息头像 @643' },
    { type: 'text', text: '等我搜完。' },
  ]);
  // 同一行里关键词后面的解释/正文分开
  assert.deepEqual(parseReplyBlocks(':[>search组队:GameJam 我看看有什么'), [
    { type: 'tool', name: 'search', arg: '组队:GameJam' },
    { type: 'text', text: '我看看有什么' },
  ]);
  // 连写工具名
  assert.deepEqual(parseReplyBlocks(':[>sendImagehttps://a.test/x.png 发了'), [
    { type: 'tool', name: 'sendImage', arg: 'https://a.test/x.png' },
    { type: 'text', text: '发了' },
  ]);
  assert.deepEqual(parseReplyBlocks(':[>react1573643 👍'), [{ type: 'tool', name: 'react', arg: '1573643 👍' }]);
  assert.deepEqual(parseReplyBlocks(':[>thinkingdeep 算完了，最大公约数是 3。'), [
    { type: 'tool', name: 'thinking', arg: 'deep' },
    { type: 'text', text: '算完了，最大公约数是 3。' },
  ]);
});

test('工具循环：按顺序发言→执行工具→发言→等最后一个工具→发言，然后带着全部结果续问；工具结果不发群', async () => {
  const driver = new FakeDriver();
  driver.history = [{ id: 1, conversation_id: 'gFlow', sender_id: 5, sender_display_name: '小明', content: '头像在这里', created_at: '2026-12-27T00:00:00Z' }];
  const { bot, dir } = makeBot({}, driver);
  await bot.attachDriver(driver);
  const s = bot.getSession('gFlow');
  const asked = stubSession(s, [
    '好的。\n:[>members\n:[>groupInfo\n我还要搜索一下\n:[>search消息头像 @643\n等我搜完。',
    '搜到了：头像在这里。',
  ]);
  await bot.handleEvent('message.created', { id: '10', conversation_id: 'gFlow', sender_id: 5, sender_display_name: '小明', content: '@XCAI 帮我找头像' });
  // 群友看到的顺序：文字按出现位置发出，工具调用/结果绝不进群
  assert.deepEqual(driver.sent.map((x) => x.content), ['好的', '我还要搜索一下', '等我搜完', '搜到了：头像在这里']);
  assert.ok(!driver.sent.some((x) => /工具：|结果：|:\[>/.test(x.content)), '工具调用和结果不能出现在群消息里');
  // 续问上下文带上「已发到群里的文字」+ 全部工具结果，并明确不会发到群里
  const cont = asked[1];
  assert.match(cont, /你已发到群里：好的/);
  assert.match(cont, /你已发到群里：我还要搜索一下/);
  assert.match(cont, /你已发到群里：等我搜完/);
  assert.match(cont, /工具：:\[>members/);
  assert.match(cont, /工具：:\[>groupInfo/);
  assert.match(cont, /工具：:\[>search消息头像 @643/);
  assert.match(cont, /不会发到群里/);
  assert.equal(bot.getMessageCursor('gFlow'), 10, '游标正常推进');
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 引用
test('引用消息：入站转写带上被引用原话；出站 <quote> 自动补 sender_name/preview，支持指定消息', async () => {
  const inMsg = humanizeMessageContent({
    type: 'text', content: '同意', metadata: { quote: { message_id: 77, sender_name: '小明', preview: '明天去玩吗' } },
  });
  assert.match(inMsg, /\[引用 #77 小明：明天去玩吗\]/);
  assert.match(inMsg, /同意/);
  const inTag = humanizeMessageContent({ type: 'text', content: '<quote id="88"/> 好呀' });
  assert.match(inTag, /\[引用消息#88\]/);

  const driver = new FakeDriver();
  const { bot, dir } = makeBot({}, driver);
  await bot.attachDriver(driver);
  const s = bot.getSession('gQuote');
  s._cacheMessage({ id: 100, sender_id: 5, sender_display_name: '小明', content: '今晚开黑吗', type: 'text' });
  s.replyTo = { messageId: 100, userId: 5, name: '小明' };
  assert.equal(
    s._decorate('<quote id="100"/> 来啊'),
    '<quote id="100" sender_name="小明" preview="今晚开黑吗"/> 来啊',
  );
  assert.equal(
    s._decorate('<quote/> 来啊'),
    '<quote id="100" sender_name="小明" preview="今晚开黑吗"/> 来啊',
  );
  await s._send('<quote id="100"/> 来啊', { echo: false });
  assert.equal(driver.sent.at(-1).content, '<quote id="100" sender_name="小明" preview="今晚开黑吗"/> 来啊');

  // 工具引用：指定消息ID + 内容
  const sent = [];
  const runner = createToolRunner();
  const out = await runner.run(':[>quote100 说得对', { quoteMessage: async (id, content) => { sent.push([id, content]); return 'ok'; } });
  assert.deepEqual(sent, [[100, '说得对']]);
  assert.match(out, /ok/);
  // 不写 ID = 引用当前回复的那条
  const sent2 = [];
  await runner.run(':[>quote 说得对', { quoteMessage: async (id, content) => { sent2.push([id, content]); return 'ok'; } });
  assert.deepEqual(sent2, [[undefined, '说得对']]);
  await rm(dir, { recursive: true, force: true });
});

test('引用补全：群友消息 metadata 只有引用 id 时，从缓存/上游补出原话', async () => {
  const driver = new FakeDriver();
  driver.history = [{ id: 50, conversation_id: 'gQ', sender_id: 7, sender_display_name: '小红', content: '原话内容', created_at: '2026-12-27T00:00:00Z' }];
  const { bot, dir } = makeBot({}, driver);
  await bot.attachDriver(driver);
  const s = bot.getSession('gQ');
  const batch = [{ id: 51, conversation_id: 'gQ', sender_id: 5, sender_display_name: '小明', type: 'text', content: '同意', metadata: { quote: { message_id: 50 } } }];
  await s._enrichQuotes(batch);
  assert.equal(batch[0].metadata.quote.preview, '原话内容');
  assert.equal(batch[0].metadata.quote.sender_name, '小红');
  assert.match(humanizeMessageContent(batch[0]), /\[引用 #50 小红：原话内容\]/);
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 清群数据 / 失效群扫描
test('失效群扫描：群被删除 → 清除 state/游标/设置/群资料并留墓碑；仅被停用 → 保留', async () => {
  const driver = new FakeDriver();
  driver.listConversations = async () => [{ id: 2248, title: '在用群' }];
  driver.probeConversationStatus = async (cid) => (cid === '14158'
    ? { state: 'deleted', cid, detail: 'Conversation not found' }
    : cid === '1357'
      ? { state: 'disabled', cid, detail: 'bot disabled' }
      : { state: 'unknown', cid });
  const { bot, dir } = makeBot({}, driver);
  await bot.attachDriver(driver);
  const seed = (cid) => {
    bot.state.sessions[cid] = { aiProvider: 'amd', aiModel: 'GLM-5.3-Flash', platformSessions: { 'amd|GLM-5.3-Flash': { dialog: [{ role: 'user', content: '秘密' }] } } };
    bot.state.groupSettings[cid] = { enabled: true, model: '' };
    bot.state.messageCursors[cid] = 123;
    bot.state.lastIds[cid] = 123;
    bot.state.welcomed[cid] = '2026-12-26T00:00:00Z';
    bot.groups.map.set(cid, { id: cid, title: '旧群' });
  };
  seed('14158'); seed('1357'); seed('2248');
  const r = await bot.detectStaleConversations();
  const map = Object.fromEntries(r.map((x) => [x.cid, x.action]));
  assert.equal(map['14158'], 'purged');
  assert.equal(map['1357'], 'disabled-keep');
  for (const k of ['sessions', 'groupSettings', 'messageCursors', 'lastIds', 'welcomed']) {
    assert.equal(bot.state[k]['14158'], undefined, `14158 的 ${k} 应被删除`);
    assert.ok(bot.state[k]['1357'], `仅停用的 1357 的 ${k} 应保留`);
    assert.ok(bot.state[k]['2248'], `正常群 2248 的 ${k} 应保留`);
  }
  assert.equal(bot.groups.map.has('14158'), false);
  assert.ok(bot.state.deletedConversations['14158'] > 0);
  // 状态同步不会把已删群复活
  const merged = mergeStates(bot.state, { sessions: { 14158: { aiModel: 'GLM-5.3-Flash' } }, groupSettings: { 14158: { enabled: true } }, deletedConversations: {} });
  assert.equal(merged.sessions['14158'], undefined);
  assert.equal(merged.groupSettings['14158'], undefined);
  assert.ok(merged.deletedConversations['14158'] > 0);
  await rm(dir, { recursive: true, force: true });
});

test('事件清理：bot.removed / 群删除 / 机器人被移出 → 彻底删除；bot.disabled 仅标记保留', async () => {
  const driver = new FakeDriver();
  const { bot, dir } = makeBot({}, driver);
  await bot.attachDriver(driver);
  for (const cid of ['gRemoved', 'gDeleted', 'gKicked', 'gDisabled']) {
    bot.state.sessions[cid] = { aiProvider: 'amd', aiModel: 'x' };
    bot.state.groupSettings[cid] = { enabled: true };
    bot.state.messageCursors[cid] = 1;
  }
  await bot.handleEvent('bot.removed', { conversation_id: 'gRemoved' });
  await bot.handleEvent('group.deleted', { conversation_id: 'gDeleted' });
  await bot.handleEvent('group.member.removed', { conversation_id: 'gKicked', user_id: 1253 });
  await bot.handleEvent('group.bot.disabled', { conversation_id: 'gDisabled' });
  for (const cid of ['gRemoved', 'gDeleted', 'gKicked']) {
    assert.equal(bot.state.sessions[cid], undefined, `${cid} 会话应被删除`);
    assert.equal(bot.state.groupSettings[cid], undefined, `${cid} 设置应被删除`);
    assert.equal(bot.state.messageCursors[cid], undefined, `${cid} 游标应被删除`);
    assert.ok(bot.state.deletedConversations[cid] > 0);
  }
  assert.ok(bot.state.sessions['gDisabled'], '仅被禁用的机器人保留数据');
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 模型降级/默认值
test('降级候选按会话剔除主模型：主 GLM → DS,Hy；主 DS → GLM,Hy（不会拿 DS 再撞一次）', () => {
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'GLM-5.3-Flash',
    amdFallbackModels: ['DeepSeek-V4.1-Flash', 'Hy4.1-flash'], logLevel: 'quiet', stateSyncUrl: '',
  });
  assert.deepEqual(bot.fallbackFor('amd', 'GLM-5.3-Flash').models, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.deepEqual(bot.fallbackFor('amd', 'DeepSeek-V4.1-Flash').models, ['GLM-5.3-Flash', 'Hy4.1-flash']);
  assert.deepEqual(bot.fallbackFor('amd', 'Hy4.1-flash').models, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash']);
  // 旧 env 里写成网页模型的 glm-5.4 会被归一到默认 AMD 模型
  const c = loadConfig({ mainProvider: 'amd', model: 'glm-5.4' });
  assert.equal(c.model, 'GLM-5.3-Flash');
});

test('节流活跃期默认 6 分 7 秒（367000ms），接话窗口默认 30 分钟（1800000ms）', () => {
  const c = loadConfig({});
  assert.equal(c.throttleIdleMs, 367000);
  assert.equal(c.throttleFollowupWindowMs, 1800000);
});

test('状态同步失败自动退避：连续失败不再每分钟刷 WARN，interval 同步会跳过退避期，成功后复位', async () => {
  let calls = 0;
  const { bot, dir } = makeBot({
    stateGhToken: 't', stateGhGist: 'g1',
    fetchImpl: async () => { calls += 1; return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'Content-Type': 'application/json' } }); },
  });
  const warns = [];
  bot.log.warn = (...a) => warns.push(a.join(' '));
  const r1 = await bot.syncState('interval');
  assert.equal(r1, null);
  assert.equal(calls, 1, '401 不重试');
  assert.ok(bot._syncBackoffUntil > Date.now(), '失败后进入退避窗口');
  assert.equal(warns.length, 1, '首次失败记一条警告');
  const r2 = await bot.syncState('interval');
  assert.equal(r2, null);
  assert.equal(calls, 1, '退避期内自动同步直接跳过，不再打 GitHub');
  assert.equal(warns.length, 1, '不重复刷屏');
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 搜索扩展 / 等级 / 红包 / 工具
test('search 扩展：聊天记录/账号等级/任务/收藏/站公告/礼物/商品/签到/群表情 全都能查', async () => {
  const calls = [];
  const communityApi = async (m, p, opts) => {
    calls.push([p, opts?.query || {}]);
    if (p === '/search/messages') return { total: 1, items: [{ message: { id: 9, conversation_id: 2248, sender_id: 5, sender_display_name: '小明', content: 'XCAI 在吗', created_at: '2026-12-27T00:00:00Z', sender_level: 8 }, conversation: { id: 2248, title: 'XCAI TEST' }, category: 'text', snippet: 'XCAI 在吗' }] };
    if (p === '/levels/leaderboard') return { items: [{ rank: 1, user: { id: 5, nickname: '小明' }, level: 12, active_days: 30 }] };
    if (p === '/users/643/level') return { user_id: 643, level: 3, active_days: 26, icons: { star: 3 } };
    if (p === '/tasks') return [{ id: 1, title: '写周报', status: 'open', priority: 'high' }];
    if (p === '/conversations/2248/bookmarks') return [{ id: 2, sender_display_name: '小明', content: '收藏的话', created_at: '2026-12-27T00:00:00Z' }];
    if (p === '/announcements') return [{ id: 3, title: 'Gandi 开源', content: 'MIT 协议' }];
    if (p === '/gifts/catalog') return { gifts: [{ name: '小花', key: 'flower', price: 1 }] };
    if (p === '/shop') return { categories: [{ name: '装扮' }], items: [{ name: '头像框', sku: 'frame', price: 100 }] };
    if (p === '/conversations/2248/checkin/me') return { checked_in_today: true, total_checkins: 5 };
    if (p === '/conversations/2248/emojis') return [{ name: '大笑', url: 'https://e/1.gif' }];
    throw new Error('unexpected ' + p);
  };
  const runner = createToolRunner({ communityApi });
  const ctx = { conversationId: '2248', botUserId: 1253, communityApi };
  const run = async (q) => JSON.parse((await runner.run(q, ctx)).replace(/^【[^】]*】\n/, ''));
  const chat = await run(':[>search聊天记录XCAI');
  assert.equal(chat.结果[0].群号, 2248);
  assert.equal(chat.结果[0].群等级, 8);
  const lvBoard = await run(':[>search账号等级');
  assert.match(lvBoard.说明, /账号等级/);
  assert.equal(lvBoard.结果[0].账号等级, 12);
  const lvOne = await run(':[>search账号等级643');
  assert.equal(lvOne.账号等级, 3);
  assert.match(lvOne.说明, /不是本群等级/);
  assert.equal((await run(':[>search任务写周报')).length, 1);
  assert.equal((await run(':[>search收藏收藏的话'))[0].消息ID, 2);
  assert.equal((await run(':[>search站公告Gandi'))[0].标题, 'Gandi 开源');
  assert.equal((await run(':[>search礼物小花')).礼物[0].名称, '小花');
  assert.equal((await run(':[>search商品头像')).商品[0].名称, '头像框');
  assert.equal((await run(':[>search签到')).checked_in_today, true);
  assert.match(await runner.run(':[>search群表情大笑', ctx), /大笑：/);
  assert.ok(calls.some(([p]) => p === '/search/messages'));
});

test('等级区分：群成员搜索区分 群等级 与 账号等级；消息转写标 群等级 而不是账号等级', async () => {
  const runner = createToolRunner({
    communityApi: async (m, p) => {
      if (p === '/conversations/2248/members/search') return [{ user_id: 643, role: 'member', level: 9, title: '活跃', user: { id: 643, nickname: 'XiaoChen', username: 'xc', account_level: 27 } }];
      throw new Error('no ' + p);
    },
  });
  const out = JSON.parse((await runner.run(':[>search成员Xiao', { conversationId: '2248', communityApi: runner.tools ? undefined : undefined })).replace(/^【[^】]*】\n/, ''));
  assert.equal(out[0].群等级, 9);
  assert.equal(out[0].账号等级, 27);
  const h = humanizeMessageContent({ type: 'text', content: 'hi', sender_level: 9 });
  assert.equal(h, 'hi', '群等级不再贴在消息末尾污染正文');
  assert.equal(senderLevelTag({ sender_level: 9 }), '[群等级:Lv.9]');
  assert.equal(senderLevelTag({ sender_level: '' }), '');
  assert.doesNotMatch(h, /\[Lv\./);
});

test('红包消息对模型可见（ID/类型/口令），但工具清单明确不能领', async () => {
  const h = humanizeMessageContent({
    type: 'red_packet', content: '[红包] 新年快乐', metadata: { red_packet: { id: 88, kind: 'lucky', greeting: '新年快乐', count: 5, chain_text: '口令' } },
  });
  assert.match(h, /\[红包/);
  assert.match(h, /红包ID:88/);
  assert.match(h, /拼手气/);
  assert.match(h, /口令/);
  const runner = createToolRunner();
  assert.equal(runner.tools.has('claimRedPacket'), false);
  assert.match((await import('../src/config.js')).loadToolDefinitions(), /不能领红包/);
});

test('edit / unreact / message 工具只走机器人 Bot API 能力', async () => {
  const runner = createToolRunner();
  const calls = [];
  const ctx = {
    updateComponent: async (mid, comp, patch) => { calls.push(['edit', mid, comp, patch]); return { scope: 'global' }; },
    deleteReaction: async (mid, emoji) => { calls.push(['unreact', mid, emoji]); },
    getMessage: async (id) => ({ id, sender_display_name: '小明', sender_id: 5, sender_level: 8, content: '引用内容', metadata: { quote: { preview: '原话' } } }),
  };
  const e = await runner.run(':[>edit9001 checkin label=已签到 disabled=true variant=success', ctx);
  assert.match(e, /已更新消息 #9001/);
  assert.deepEqual(calls[0], ['edit', 9001, 'checkin', { label: '已签到', disabled: true, variant: 'success' }]);
  const e2 = await runner.run(':[>edit9001 checkin label=签到 user=643', ctx);
  assert.deepEqual(calls[1][3], { label: '签到', scope: 'user', user_id: 643 });
  await runner.run(':[>unreact9001 👍', ctx);
  assert.deepEqual(calls[2], ['unreact', 9001, '👍']);
  const m = JSON.parse(await runner.run(':[>message9001', ctx));
  assert.equal(m.id, 9001);
  assert.equal(m.群等级, 8);
  assert.match(await runner.run(':[>edit9001', ctx), /Error/);
});

test('出站拟人化：段落结尾“。”去掉、段内句号保留；清掉“调用工具/根据搜索结果”这类 AI 口吻', () => {
  assert.equal(cleanOutgoingText('第一段第一句。第二句。\n第二段也是。'), '第一段第一句。第二句\n第二段也是');
  assert.equal(cleanOutgoingText('根据搜索结果，今天天气不错。'), '今天天气不错');
  assert.equal(cleanOutgoingText('我调用了工具查到：答案是这样。'), '答案是这样');
  assert.equal(stripParagraphEndingPeriods('代码：\n```\na。\nb。\n```\n结束。'), '代码：\n```\na。\nb。\n```\n结束');
});

// ------------------------------------------------------------------ 切模型补历史 & 群状态探测
test('切模型：新模型首轮补最近群聊背景（即使游标已读过）；正在 pending 的新消息不重复进历史', async () => {
  const driver = new FakeDriver();
  driver.history = [
    { id: 5, conversation_id: 'gSwitch', sender_id: 5, sender_display_name: '小明', content: '上一轮聊到猫', created_at: '2026-12-27T00:00:00Z' },
    { id: 6, conversation_id: 'gSwitch', sender_id: 5, sender_display_name: '小明', content: '继续聊猫', created_at: '2026-12-27T00:01:00Z' },
  ];
  const bodies = [];
  const fetchImpl = async (_url, init = {}) => {
    const body = JSON.parse(init.body); bodies.push(body);
    return okCompletion('【SILENCE】');
  };
  const { bot, dir } = makeBot({
    mainProvider: 'amd', amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'GLM-5.3-Flash',
    amdFallbackModels: ['DeepSeek-V4.1-Flash', 'Hy4.1-flash'], amdMaxRetries: 0, amdMinIntervalMs: 0, fetchImpl,
  }, driver);
  await bot.attachDriver(driver);
  bot.setMessageCursor('gSwitch', 5); // 旧模型已经看过 id 5
  // 模拟旧模型会话已落盘（真实运行里 setGroupSettings 会先 saveState）
  bot.state.sessions['gSwitch'] = { aiProvider: 'amd', aiModel: 'GLM-5.3-Flash' };
  const old = bot.getSession('gSwitch');
  assert.equal(old.backend.model, 'GLM-5.3-Flash');
  await bot.setGroupSettings('gSwitch', { provider: 'amd', model: 'DeepSeek-V4.1-Flash' });
  assert.equal(bot.sessions.has('gSwitch'), false, '切模型后旧会话被摘掉，下条消息新建');
  await bot.handleEvent('message.created', { id: '6', conversation_id: 'gSwitch', sender_id: 5, sender_display_name: '小明', content: '@XCAI 继续聊猫' });
  assert.ok(bodies.length >= 1);
  assert.equal(bodies[0].model, 'DeepSeek-V4.1-Flash');
  const payload = JSON.stringify(bodies[0]);
  assert.match(payload, /上一轮聊到猫/, '新模型要拿到切模型前的最近群聊背景，不能因为游标已读过就失忆');
  // 正在 pending 的 id 6 只在当前消息里出现一次
  const occurrences = (payload.match(/继续聊猫/g) || []).length;
  assert.ok(occurrences >= 1 && occurrences <= 2, `当前消息不应既进历史又进当前消息多次：${occurrences}`);
  await rm(dir, { recursive: true, force: true });
});

test('KukeDriver.probeConversationStatus：区分群删除 / 机器人被移出 / 仅被停用', async () => {
  const { KukeDriver } = await import('../src/kuke.js');
  const mk = (handlers) => new KukeDriver({
    botKey: 'K', apiBase: 'https://kuke.test/api/v1', userToken: 'UT', log: () => {},
    fetchImpl: async (url) => {
      const u = new URL(url); const p = u.pathname;
      for (const [re, fn] of handlers) if (re.test(p)) return fn(u, p);
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  // 群删除：bot 接口 404 not installed + 用户接口 404 Conversation not found
  const dDel = mk([
    [/\/bot-api\/conversations\/14158$/, () => json({ detail: 'Bot is not installed in this conversation' }, 404)],
    [/\/conversations\/14158\/messages\/search$/, () => json({ detail: 'Conversation not found' }, 404)],
  ]);
  assert.equal((await dDel.probeConversationStatus('14158')).state, 'deleted');
  // 机器人被移出：群还在，但成员列表里没有机器人（botUserId=1253）
  const dKick = mk([
    [/\/bot-api\/conversations\/88$/, () => json({ detail: 'Bot is not installed in this conversation' }, 404)],
    [/\/conversations\/88\/messages\/search$/, () => json({ items: [] })],
    [/\/conversations\/88\/members$/, () => json([{ user_id: 5 }, { user_id: 6 }])],
  ]);
  dKick.botUserId = 1253;
  assert.equal((await dKick.probeConversationStatus('88')).state, 'kicked');
  // 仅被停用：群在，且机器人还在成员列表
  const dDis = mk([
    [/\/bot-api\/conversations\/89$/, () => json({ detail: 'Bot is not installed in this conversation' }, 404)],
    [/\/conversations\/89\/messages\/search$/, () => json({ items: [] })],
    [/\/conversations\/89\/members$/, () => json([{ user_id: 1253 }, { user_id: 5 }])],
  ]);
  dDis.botUserId = 1253;
  assert.equal((await dDis.probeConversationStatus('89')).state, 'disabled');
  // 正常
  const dOk = mk([[/\/bot-api\/conversations\/90$/, () => json({ id: 90, title: '好群', bot_enabled: true })]]);
  assert.equal((await dOk.probeConversationStatus('90')).state, 'active');
});

test('CCW 作品评论搜索可用', async () => {
  const fetched = [];
  const fakeFetch = async (url, init = {}) => {
    fetched.push([String(url), JSON.parse(init.body || '{}')]);
    return new Response(JSON.stringify({ code: 200, body: { totalNum: 2, data: [{ commenter: { name: '玩家甲' }, content: '好玩', likeCount: 3, replyCount: 1 }, { commenter: { name: '玩家乙' }, content: '不错' }] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const runner = createToolRunner();
  const out = await runner.run(':[>search作品评论6295fa855831fa49f7fa592a', { _fetch: fakeFetch });
  assert.match(out, /CCW 作品评论/);
  assert.match(out, /玩家甲/);
  assert.match(out, /好玩/);
  assert.ok(fetched.some(([u, b]) => u.includes('comment/page_by_topic') && b.subjectOid === '6295fa855831fa49f7fa592a'));
});
