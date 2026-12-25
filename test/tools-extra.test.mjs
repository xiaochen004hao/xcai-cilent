// 测试绝不允许写入生产的 .state/state.json。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRunner } from '../src/tools.js';
import { XCAIBot } from '../src/bot.js';
import { DemoDriver } from '../src/drivers.js';

test('react：点表情/取消/坏参数', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    toggleReaction: async (messageId, emoji) => calls.push({ messageId, emoji }),
  };
  const r1 = await runner.run(':[>react1001', ctx);
  assert.match(r1, /已回应 👍/);
  assert.deepEqual(calls[0], { messageId: 1001, emoji: '👍' }, '表情留空默认 👍');

  await runner.run(':[>react1002 🎉', ctx);
  assert.deepEqual(calls[1], { messageId: 1002, emoji: '🎉' });

  // 模型把正文/<msg/> 粘在表情后面时：只取第一个短词当表情，别整段传给 Kuke（会 422）
  await runner.run(':[>react1003 👍 <msg/> 傻不傻的不知道，反正人家现在官方认领了', ctx);
  assert.deepEqual(calls[2], { messageId: 1003, emoji: '👍' });
  await runner.run(':[>react1004 <msg/> 只回嘴不想点表情', ctx);
  assert.deepEqual(calls[3], { messageId: 1004, emoji: '👍' });

  const bad = await runner.run(':[>react', ctx);
  assert.match(bad, /^Error:/);
  const bad2 = await runner.run(':[>reactabc', ctx);
  assert.match(bad2, /^Error:/);
});

test('react/sendImage：无会话上下文时报错而不是崩', async () => {
  const runner = createToolRunner();
  const r = await runner.run(':[>react1001');
  assert.match(r, /^Error: 缺少会话上下文/);
  const r2 = await runner.run(':[>sendImagehttps://x/y.png');
  assert.match(r2, /^Error: 缺少会话上下文/);
});

test('sendImage：URL 校验 + 转发驱动', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    sendImageFromUrl: async (url) => calls.push(url),
  };
  const ok = await runner.run(':[>sendImage https://example.com/cat.png', ctx);
  assert.equal(ok, '图片已发出');
  assert.deepEqual(calls, ['https://example.com/cat.png']);

  const bad = await runner.run(':[>sendImage 不是链接', ctx);
  assert.match(bad, /^Error: 格式/);
});

test('工具名前缀匹配：:[>react123（无空格）也能路由到 react', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = { conversationId: '2248', toggleReaction: async (id, e) => calls.push({ id, e }) };
  const r = await runner.run(':[>react123 🚀', ctx);
  assert.match(r, /已回应/);
  assert.deepEqual(calls, [{ id: 123, e: '🚀' }]);
});

// ---------- 按钮交互事件（message.interaction） ----------

/** 假 GLM fetch：refresh + SSE（同 bot.test.mjs 的极简版，避免跨测试文件导入） */
function createFakeGLMFetch() {
  const state = { access: '', refresh: 'REFRESH-1', call: 0 };
  const streams = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const res = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    if (u.pathname.includes('/user/refresh')) {
      state.access = 'ACCESS-' + (++state.call);
      const nextRefresh = 'REFRESH-' + (state.call + 1);
      state.refresh = nextRefresh;
      return res({ status: 0, message: 'success', result: {
        user_id: 'u1', access_token: state.access, refresh_token: nextRefresh, is_guest: false,
      } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const body = JSON.parse(init.body);
      streams.push(body);
      const convId = body.conversation_id || 'glm-conv-1';
      const reply = '【SILENCE】';
      const enc = new TextEncoder();
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const bodyStream = new ReadableStream({ start(c) {
        for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n'));
        c.close();
      } });
      return new Response(bodyStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return res({ status: 0, message: 'ok' });
  };
  return { fetchImpl, streams };
}

test('按钮交互：message.interaction 事件被包装成 <系统事件> 交给模型', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const { rm } = await import('node:fs/promises');
  const stateFile = 'test/.state/bot-interaction.json';
  await rm(stateFile, { force: true });
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl, logLevel: 'quiet',
    batchMs: 0,
  });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);

  // 先有一条普通消息建会话，再来一次按钮点击
  await bot.handleEvent('message.created', {
    id: '1', conversation_id: 'g1', sender_display_name: '小明', content: '@XCAI 出个选择题',
  });
  assert.equal(bot.sessions.size, 1);

  await bot.handleEvent('message.interaction', {
    conversation_id: 'g1', message_id: 555, user_id: 9, user_name: '小明',
    kind: 'button', action: 'input', action_id: 'quiz_a', value: '选项A',
  });

  const session = bot.sessions.get('g1');
  const last = streams.at(-1);
  const text = last?.messages?.[0]?.content?.[0]?.text || '';
  assert.match(text, /系统事件/);
  assert.match(text, /小明/, '事件里要有谁点的');
  assert.match(text, /选项A/, '事件里要带按钮携带的值');
  await rm(stateFile, { force: true });
});

test('按钮交互：缺会话 id 的事件被跳过而不是崩', async () => {
  const { fetchImpl } = createFakeGLMFetch();
  const { rm } = await import('node:fs/promises');
  const stateFile = 'test/.state/bot-interaction-2.json';
  await rm(stateFile, { force: true });
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  await bot.attachDriver(driver);
  await bot.handleEvent('message.interaction', { message_id: 1 }); // 没有 conversation_id
  assert.equal(bot.sessions.size, 0);
  await rm(stateFile, { force: true });
});

test('thinking 旋钮：:[>thinkingdeep 后面跟着的正文要被发出去，不能被吞', async () => {
  // 复刻真机 bug：": [>thinkingdeep 算完了，最大公约数是 3…" —— 正文被当参数吞掉
  const sent = [];
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'deep',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-thinking.json',
    fetchImpl: makeStreamFetch([':[>thinkingdeep 算完了，最大公约数是 3，没跑。', '【SILENCE】']),
    logLevel: 'quiet', batchMs: 0,
  });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.sendMessage = async (cid, content) => sent.push(content);
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gT', sender_display_name: '小明', content: '@XCAI 认真算一下 1 和 2 的最大公约数' });

  assert.ok(sent.some((t) => t.includes('最大公约数是 3')), 'thinking 后面的正文必须发出去');
  const s = bot.sessions.get('gT');
  assert.equal(s.backend.thinking, 'deep');
});

/** 假 GLM：按次序回固定文本的极简流 */
function makeStreamFetch(replies) {
  let refresh = 0;
  let n = 0;
  return async (url, init = {}) => {
    const u = new URL(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.includes('/user/refresh')) {
      refresh += 1;
      return json({ status: 0, message: 'success', result: {
        user_id: 'u1', access_token: `A${refresh}`, refresh_token: `R${refresh + 1}`, is_guest: false,
      } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const body = JSON.parse(init.body);
      const reply = replies[n++] ?? '【SILENCE】';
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
    return json({ status: 0, message: 'ok' });
  };
}

test('getRecentMessages：行首带 #消息ID，时间是本地时区', async () => {
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-history-fmt.json',
    fetchImpl: makeStreamFetch(['【SILENCE】']), logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.getMessages = async () => [
    { id: 1537858, sender_id: 9, sender_display_name: '小明', content: '你好', created_at: '2026-12-12T13:31:23Z' },
  ];
  await bot.attachDriver(driver);
  const s = bot.sessions.get('1999');
  // DemoDriver 会话 id 固定？直接走 Session 实例
  const session = bot.getSession('gH');
  session.driver = undefined;
  bot.driver.getMessages = driver.getMessages;
  const lines = await session.getRecentMessages(5);
  assert.match(lines[0], /^#1537858 /, '行首要带 #消息ID');
  assert.match(lines[0], /21:31:23/, 'UTC 13:31 要转成本地 21:31');
});

test('user 工具：查单个用户含在线状态', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    getUser: async (id) => { calls.push(id); return { user: { id, nickname: '酷可mc', online: true, level: 42 } }; },
  };
  const r = await runner.run(':[>user1', ctx);
  const parsed = JSON.parse(r);
  assert.equal(parsed.id, 1);
  assert.equal(parsed.昵称, '酷可mc');
  assert.equal(parsed.在线, true);
  assert.deepEqual(calls, [1]);
  const bad = await runner.run(':[>user', ctx);
  assert.match(bad, /^Error: 格式/);
});

test('getOnlineUsers：精简为人数+名单', async () => {
  const runner = createToolRunner({ getOnlineUsers: async () => ({ online_count: 2, users: [
    { id: 1, nickname: '酷可mc', username: 'kukemc', email: 'x@x', is_bot: false },
    { id: 799, nickname: 'XCAI', username: 'x', is_bot: true },
  ] }) });
  const r = await runner.run(':[>getOnlineUsers');
  assert.match(r, /当前在线 2 人/);
  const list = JSON.parse(r.slice(r.indexOf('[')));
  assert.equal(list[0].id, 1);
  assert.equal(list[0].email, undefined, '不该带敏感/冗余字段');
});

test('群友进群：group.member.joined 查出昵称/用户名/等级/头衔/CCW/简介，包装成 <系统事件> 交给模型', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const { rm } = await import('node:fs/promises');
  const stateFile = 'test/.state/bot-join.json';
  await rm(stateFile, { force: true });
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl, logLevel: 'quiet',
    batchMs: 0,
  });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gJ', sender_display_name: '小明', content: '大家好' });
  bot.driver.getUser = async (id) => ({ user: {
    id, username: 'new_friend', nickname: '新朋友', account_level: 5, profile_title: '萌新', bio: '喜欢玩我的世界',
    ccw_student_oid: 'oid777', ccw_name: '新朋友CCW', ccw_follower_count: 12, ccw_creation_count: 3,
  } });
  await bot.handleEvent('group.member.joined', { conversation_id: 'gJ', user_id: 777 });

  const last = streams.at(-1);
  const text = last?.messages?.[0]?.content?.[0]?.text || '';
  assert.match(text, /系统事件/);
  assert.match(text, /新朋友/, '要查出进群者的昵称');
  assert.match(text, /用户ID：777/);
  assert.match(text, /@new_friend/, '用户名');
  assert.match(text, /Lv\.5/, '账号等级');
  assert.match(text, /萌新/, '头衔');
  assert.match(text, /喜欢玩我的世界/, '简介');
  assert.match(text, /CCW号.*oid777|oid777.*CCW/, 'CCW 号');
  assert.match(text, /粉丝 12/);
  assert.doesNotMatch(text, /<当前消息>\n*新成员进群/, '进群是系统事件，不能当真人消息');
  assert.doesNotMatch(text, /(#777)：/, '系统事件不是群友发言，不能被拼成 昵称(#id)：内容');
  await rm(stateFile, { force: true });
});

test('表情回应等低价值事件只记日志不烧请求', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const { rm } = await import('node:fs/promises');
  const stateFile = 'test/.state/bot-react-event.json';
  await rm(stateFile, { force: true });
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl, logLevel: 'quiet',
    batchMs: 0,
  });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);
  const before = streams.length;
  await bot.handleEvent('message.reaction.updated', { conversation_id: 'gR', message_id: 1 });
  assert.equal(streams.length, before, '不能为表情回应事件调模型');
  await rm(stateFile, { force: true });
});

test('私聊宣传三段式：市场卡片 → 文案 → 测试群邀请卡片', async () => {
  const { rm } = await import('node:fs/promises');
  const file = 'test/.state/welcome-3part.json';
  await rm(file, { force: true });
  const bot = new XCAIBot({ chatDriver: 'demo', botKey: 'B', stateFile: file, logLevel: 'quiet' });
  const sent = [];
  await bot.attachDriver({
    onEvent() {},
    sendMessage: async (cid, content, opts) => sent.push({ cid, content, metadata: opts?.metadata }),
    // 有市场卡片能力的驱动
    botCard: async () => ({ type: 'bot', bot_id: 123, name: 'XCAI', description: '测试' }),
  });
  await bot._sendWelcome('dm-9');
  assert.equal(sent.length, 3, '卡片 + 文案 + 群邀请 = 3 条');
  assert.deepEqual(sent[0].metadata, { share_card: { type: 'bot', bot_id: 123, name: 'XCAI', description: '测试' } }, '第 1 条挂市场卡片');
  assert.match(sent[1].content, /XCAI/, '第 2 条是宣传文案');
  assert.match(sent[2].content, /测试群/, '第 3 条是测试群邀请');
  assert.equal(sent[1].metadata, undefined, '文案不带卡片');
  await rm(file, { force: true });
});

test('user 工具：返回完整公开资料（ccwid/粉丝/等级/presence）', async () => {
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    getUser: async (id) => ({ user: {
      id, username: 'rxxw', nickname: 'Rxxw', online: false, presence_text: '摸鱼中',
      account_level: 8, bio: '来协作', profile_title: '群头衔', profile_location: '地球',
      ccw_student_oid: 'abc123', ccw_name: 'RxxwCCW', ccw_follower_count: 12, ccw_like_count: 99,
      profile_like_count: 5, charm: 77, jury_badge: null,
    }, online: false }),
  };
  const parsed = JSON.parse(await runner.run(':[>user580', ctx));
  assert.equal(parsed.ccwid, 'abc123');
  assert.equal(parsed.ccw粉丝, 12);
  assert.equal(parsed.账号等级, 8);
  assert.equal(parsed.在线, false);
  assert.equal(parsed.正在做, '摸鱼中');
  assert.equal(parsed.资料获赞, 5);
  assert.equal(parsed.风纪委员, undefined, 'null 字段不输出');
});

test('mute/kick/review：管理员工具转发与格式校验', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    muteMember: async (uid, opts) => calls.push(['mute', uid, opts]),
    kickMember: async (uid) => calls.push(['kick', uid]),
    listJoinRequests: async () => [{ id: 31, user_id: 777, request_note: '想进来' }],
    reviewJoinRequest: async (rid, approved) => calls.push(['review', rid, approved]),
  };
  assert.match(await runner.run(':[>mute694 10', ctx), /已禁言用户 694 10 分钟/);
  // 真实事故：省略分钟数必须报错，不能当成解禁（"禁言0.2"被误操作成解禁）
  assert.match(await runner.run(':[>mute694', ctx), /禁言必须带分钟数/);
  assert.equal(calls.filter((c) => c[0] === 'mute').length, 1, '省略分钟数不得真的调用 mute');
  assert.match(await runner.run(':[>mute694 0', ctx), /已解除用户 694/);
  assert.match(await runner.run(':[>kick694', ctx), /已将用户 694 移出/);
  const listed = await runner.run(':[>review', ctx);
  assert.match(listed, /申请#31/);
  assert.match(listed, /想进来/);
  assert.match(await runner.run(':[>review31 同意', ctx), /已同意/);
  assert.match(await runner.run(':[>review32 拒绝', ctx), /已拒绝/);
  assert.deepEqual(calls, [
    ['mute', 694, { muted: true, minutes: 10 }],
    ['mute', 694, { muted: false }],
    ['kick', 694],
    ['review', 31, true],
    ['review', 32, false],
  ]);
  // 无上下文不崩
  assert.match(await runner.run(':[>mute694'), /^Error: 缺少会话上下文/);
  // 空申请列表
  const empty = createToolRunner();
  const r2 = await empty.run(':[>review', { conversationId: 'x', listJoinRequests: async () => [], reviewJoinRequest: async () => {} });
  assert.match(r2, /没有待审批/);
});

test('search：统一搜索入口（组队 / 动态 / CCW 名片 / 群文件）', async () => {
  const calls = [];
  const runner = createToolRunner({
    listGroupFiles: async (cid, opts) => { calls.push(['files', cid, opts]); return [{ id: 1, name: '设定.png', size: 99 }]; },
    communityApi: async (method, p, opts) => { calls.push([method, p, opts]); if (p === '/posts/feed') return [{ id: 9, content: '今天做了个小游戏', like_count: 3 }]; if (p === '/teamup/profiles') return [{ id: 5, user_id: 103, headline: '找程序搭子', author: { nickname: '美术' }, skills: ['art'], looking_for: ['program'] }]; if (p.startsWith('/users/')) return { id: 643, ccw_student_oid: 'abc', ccw_name: '小陈' }; if (p.startsWith('/ccw/users/')) return { ccw_oid: 'abc', has_account: true, user: { id: 643, nickname: '小陈', ccw_student_oid: 'abc', ccw_name: '小陈', ccw_follower_count: 311 } }; return []; },
    getUser: async (id) => ({ user: { id, nickname: '小陈', username: 'xc', online: true, avatar_url: 'https://cdn/a.png', ccw_student_oid: 'abc', ccw_name: '小陈', ccw_follower_count: 311 } }),
    getGroupInfo: async () => ({ announcement: '群规' }),
  });
  const ctx = { conversationId: '1474' };
  const files = JSON.parse(await runner.run(':[>files设定', ctx));
  assert.equal(files[0].名称, '设定.png');
  assert.equal(calls[0][2].q, '设定');
  const team = JSON.parse((await runner.run(':[>search组队美术', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(team.结果[0].标题, '找程序搭子');
  assert.equal(team.结果[0].作者, '美术');
  assert.ok(calls.some((c) => c[1] === '/teamup/profiles' && c[2].query.search === '美术'));
  const feed = JSON.parse((await runner.run(':[>search动态小游戏', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.match(feed[0].内容, /小游戏/);
  assert.ok(calls.some((c) => c[1] === '/posts/feed' && c[2].query.scope === 'square'));
  const ccw = JSON.parse(await runner.run(':[>ccw643', ctx));
  assert.equal(ccw.ccw_name, '小陈');
  assert.equal(ccw.CCW号, 'abc');
  assert.match(ccw.CCW主页, /ccw\.site\/student\/abc/);
});

test('react：英文表情名映射成 emoji（服务端只收 emoji）', async () => {
  const reactions = [];
  const runner = createToolRunner();
  const ctx = { conversationId: 'g', toggleReaction: async (mid, emoji) => reactions.push([mid, emoji]) };
  await runner.run(':[>react1573714 thumbsup', ctx);
  await runner.run(':[>react1573714 fire', ctx);
  await runner.run(':[>react1573714 👍', ctx);
  assert.deepEqual(reactions, [[1573714, '👍'], [1573714, '🔥'], [1573714, '👍']]);
});

test('stickers：搜群表情包 + 收藏，按关键词过滤', async () => {
  const runner = createToolRunner();
  const ctx = {
    conversationId: '2248',
    communityApi: async (method, path) => {
      if (method === 'GET' && path === '/conversations/2248/emojis') {
        return [
          { id: 1, name: '举双手', url: 'https://k.example/1.gif' },
          { id: 2, name: '鼓掌', url: 'https://k.example/2.gif' },
        ];
      }
      if (method === 'GET' && path === '/stickers/favorites') {
        return [{ asset_id: 9, url: 'https://k.example/fav.png' }];
      }
      throw new Error('unknown path');
    },
  };
  const out = await runner.run(':[>stickers举', ctx);
  assert.match(out, /本群表情包 1\/2/);
  assert.ok(out.includes('举双手：https://k.example/1.gif'), '关键词命中的表情要给出 url');
  assert.doesNotMatch(out, /鼓掌/);
  assert.match(out, /收藏表情包 1/);
  // 用户令牌没配 → 给可读提示而不是崩
  const out2 = await runner.run(':[>stickers', { conversationId: '2248', communityApi: async () => { throw new Error('未配置 XCAI_KUKE_USER_TOKEN'); } });
  assert.match(out2, /不可用/);
  assert.match(out2, /XCAI_KUKE_USER_TOKEN/);
});

test('search：搜 CCW 学生/帖子/表情包（CCW 开放接口）', async () => {
  const runner = createToolRunner();
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    const json = (body) => new Response(JSON.stringify({ code: 200, msg: 'ok', body }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (String(url).includes('es_student/search')) {
      return json({ data: [{ name: '小明', oid: '5d6cc593c71e870ad824c22f', studentNumber: '10086', followerCount: 311, creationCount: 116, bio: '隔岸观火' }] });
    }
    if (String(url).includes('emoji/all')) {
      return json([
        { name: '举双手', imageUrl: 'https://ccw.example/1.png' },
        { name: '鼓掌', imageUrl: 'https://ccw.example/2.png' },
      ]);
    }
    if (String(url).includes('post/search')) {
      return json({ data: [{ oid: 'p1', title: 'GameJam 报名帖', author: { name: '酷可mc', oid: 'a1' }, likeCount: 9, commentCount: 2, tags: ['gamejam'] }] });
    }
    return json({});
  };
  const ctx = { _fetch: fakeFetch };
  // 综合搜：站内用户不可用（无 communityApi）也要给出 CCW 学生/帖子
  const both = await runner.run(':[>search举', ctx);
  assert.match(both, /【站内用户】/);
  assert.match(both, /【CCW 学生】/);
  assert.match(both, /小明/);
  assert.match(both, /GameJam 报名帖/);
  // 表情包：带图片直链
  const emo = await runner.run(':[>search表情举双手', ctx);
  assert.match(emo, /举双手：https:\/\/ccw\.example\/1\.png/);
  // 指定类型
  const post = await runner.run(':[>search帖子:gamejam', ctx);
  assert.match(post, /【CCW 帖子】/);
  assert.match(post, /GameJam 报名帖/);
  assert.match(post, /a1/);
  // 空关键词
  assert.match(await runner.run(':[>search学生', ctx), /格式/);
  // 请求体带 keyword
  assert.ok(calls.some((c) => c.url.includes('es_student/search') && c.body.keyword));
});
