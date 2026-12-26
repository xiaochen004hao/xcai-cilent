// 新工具链测试：avatar / user（昵称解析）/ search（统一搜索）/ 消息里带用户ID / 会话不可用健康度
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_TMP = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRunner, userCard } from '../src/tools.js';
import { KukeDriver } from '../src/kuke.js';
import { XCAIBot } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

// ------------------------------------------------------------------ userCard / user / avatar
test('userCard：完整资料卡含头像链接、CCW 主页与统计、在线状态', () => {
  const card = userCard({ user: {
    id: 643, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/avatar.png',
    online: true, account_level: 7, bio: '隔岸观火', profile_title: '群头衔', ccw_student_oid: 'oid643',
    ccw_name: '小陈', ccw_follower_count: 311, ccw_creation_count: 116, ccw_like_count: 689, profile_like_count: 5, charm: 77,
  }, online: true }, 643);
  assert.equal(card.id, 643);
  assert.equal(card.昵称, 'XiaoChen002Hao');
  assert.equal(card.头像, 'https://cdn/avatar.png');
  assert.equal(card.CCW主页, 'https://www.ccw.site/student/oid643');
  assert.equal(card.在线, true);
  assert.equal(card.ccw粉丝, 311);
  assert.equal(card.ccw作品, 116);
  assert.equal(card.账号等级, 7);
});

test('resolveUser：先按用户ID，再按本群成员昵称（无需用户令牌），最后全站搜索', async () => {
  const calls = [];
  const runner = createToolRunner({
    getMembers: async () => [
      { user_id: 643, role: 'owner', user: { id: 643, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/643.png', bio: '隔岸观火', ccw_student_oid: 'oid643', ccw_name: '小陈', ccw_follower_count: 311 } },
      { user_id: 612, role: 'member', user: { id: 612, nickname: '磨不比', username: 'mobibi', avatar_url: 'https://cdn/612.png' } },
    ],
    getUser: async (id) => ({ user: { id, nickname: id === 643 ? 'XiaoChen002Hao' : `用户${id}`, avatar_url: `https://cdn/${id}.png` }, online: true }),
    communityApi: async (method, p, opts) => { calls.push([method, p, opts]); if (p === '/users/search') return [{ id: 999, nickname: '搜索到的', username: 'found', avatar_url: 'https://cdn/999.png' }]; throw new Error('nope'); },
  });
  const ctx = { conversationId: '2248', communityApi: async (method, p, opts) => { calls.push([method, p, opts]); if (p === '/users/search') return [{ id: 999, nickname: '搜索到的', username: 'found', avatar_url: 'https://cdn/999.png' }]; throw new Error('nope'); } };

  // 1) 昵称 → 本群成员 → getUser
  const byNick = JSON.parse(await runner.run(':[>userXiaoChen', ctx));
  assert.equal(byNick.id, 643);
  assert.equal(byNick.头像, 'https://cdn/643.png');
  assert.equal(byNick.CCW主页, 'https://www.ccw.site/student/oid643');
  assert.equal(byNick.群内角色, '群主');
  // 2) 用户ID
  const byId = JSON.parse(await runner.run(':[>user643', ctx));
  assert.equal(byId.id, 643);
  // 3) @昵称
  const byAt = JSON.parse(await runner.run(':[>user@磨不比', ctx));
  assert.equal(byAt.id, 612);
  assert.equal(byAt.头像, 'https://cdn/612.png');
  // 4) 本群没有 → 全站搜索
  const bySearch = JSON.parse(await runner.run(':[>user搜索到的', ctx));
  assert.equal(bySearch.id, 999);
  assert.equal(bySearch.头像, 'https://cdn/999.png');
  assert.ok(calls.some((c) => c[1] === '/users/search' && c[2].query.q === '搜索到的'));
  // 5) 全站搜索只返回不相关的人 → 给出候选 + 提示，不冒充精确匹配
  const nf = JSON.parse(await runner.run(':[>user不存在的人', ctx));
  assert.equal(nf.id, 999);
  assert.match(nf.提示, /没有昵称\/用户名完全匹配/);
  assert.equal(nf.其他同名候选[0].id, 999);
  // 6) 完全没有社区接口权限且不在群成员里 → 友好错误
  const runnerNo = createToolRunner({ getMembers: async () => [], communityApi: async () => { throw new Error('未配置 XCAI_KUKE_USER_TOKEN'); } });
  const nf2 = await runnerNo.run(':[>user查无此人', { conversationId: '2248' });
  assert.match(nf2, /没找到/);
  assert.match(nf2, /search用户/);
});

test('avatar：按昵称一步把头像发到群里（不用模型自己拼链接）', async () => {
  const sent = [];
  const runner = createToolRunner({
    getMembers: async () => [{ user_id: 612, nickname: null, user: { id: 612, nickname: '磨不比', avatar_url: 'https://cdn/612.png', ccw_student_oid: 'oid612' } }],
    getUser: async (id) => ({ user: { id, nickname: '磨不比', avatar_url: 'https://cdn/612.png' } }),
  });
  const ctx = { conversationId: '2248', sendImageFromUrl: async (url) => sent.push(url) };
  const r = await runner.run(':[>avatar磨不比', ctx);
  assert.deepEqual(sent, ['https://cdn/612.png']);
  assert.match(r, /已把「磨不比」.*头像发到群里/);
  // 无头像
  const sent2 = [];
  const runner2 = createToolRunner({
    getMembers: async () => [{ user_id: 700, user: { id: 700, nickname: '无头', avatar_url: '' } }],
    getUser: async (id) => ({ user: { id, nickname: '无头', avatar_url: '' } }),
    communityApi: async () => { throw new Error('未配置 XCAI_KUKE_USER_TOKEN'); },
  });
  const r2 = await runner2.run(':[>avatar无头', { conversationId: '2248', sendImageFromUrl: async (u) => sent2.push(u) });
  assert.match(r2, /没有头像链接/);
  assert.equal(sent2.length, 0);
  // 没找到
  const r3 = await runner2.run(':[>avatar谁也不是', { conversationId: '2248', sendImageFromUrl: async (u) => sent2.push(u) });
  assert.match(r3, /没找到/);
  // 直接给头像 URL 也支持
  const r4 = await runner2.run(':[>avatarhttps://cdn/direct.png', { conversationId: '2248', sendImageFromUrl: async (u) => sent2.push(u) });
  assert.deepEqual(sent2, ['https://cdn/direct.png']);
  assert.match(r4, /已把头像图片发到群里/);
  // 缺参
  assert.match(await runner.run(':[>avatar', ctx), /Error: 格式/);
});

// ------------------------------------------------------------------ search 统一入口
test('search：用户 / 成员 / 群 / 消息（含 @发送者、类别前缀）/ 动态 / 话题 / 机器人 / 组队', async () => {
  const calls = [];
  const communityApi = async (method, p, opts) => {
    calls.push([method, p, opts]);
    if (p === '/users/search') return [{ id: 643, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/643.png', ccw_student_oid: 'oid643', ccw_follower_count: 311, presence_status: 'online', bio: '隔岸观火' }];
    if (p === '/conversations/groups/search') return [{ id: 1357, title: 'KukeChat 官方 2 群', member_count: 394, joined: true, description: '官方二群', join_mode: 'open' }];
    if (p === '/conversations/2248/members/search') return [{ user_id: 643, role: 'owner', level: 7, title: null, muted: false, user: { id: 643, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/643.png', ccw_student_oid: 'oid643', bio: '隔岸观火' } }];
    if (p === '/conversations/2248/messages/search') {
      if (opts.query.sender_id === 643 && opts.query.q === '头像') return { total: 2, has_more: false, items: [{ message: { id: 1637080, sender_id: 643, sender_display_name: 'XiaoChen002Hao', sender_level: 7, content: '把他头像发出来', created_at: '2026-12-26T02:33:22Z' } }] };
      if (opts.query.category === 'image') return { total: 1, has_more: false, items: [{ message: { id: 1637000, sender_id: 5, sender_display_name: '小明', type: 'image', content: 'https://x/a.png', created_at: '2026-12-25T10:00:00Z' } }] };
      return { total: 0, items: [] };
    }
    if (p === '/posts/feed') {
      if (opts.query.topic) return [];
      if (opts.query.sort === 'hot') return [{ id: 1752, author_id: 1977, author: { nickname: 'Airbus' }, content: '#飞友报 通知', like_count: 3, comment_count: 21, topics: [{ name: '飞友报' }], created_at: '2026-12-25T10:00:00Z' }];
      return [{ id: 1823, author_id: 103, author: { nickname: '小马' }, content: '#HorseChat 安卓APP已出', like_count: 1, comment_count: 0, topics: [{ name: 'HorseChat' }], image_urls: ['https://x/p.jpg'] }];
    }
    if (p === '/posts/topics/search') return [{ id: 26, name: 'bot更新', post_count: 46 }];
    if (p === '/posts/topics/trending') return [{ id: 127, name: 'HorseChat', post_count: 22 }];
    if (p === '/bots/square') return { items: [{ id: 123, name: 'XCAI', description: '真人bot', rating_average: 4.5, review_count: 8, install_count: 17, online: true }], stats: { total_bots: 397, online_bots: 4 } };
    if (p === '/teamup/profiles') return [{ id: 5, user_id: 103, headline: '找程序搭子', intro: '会美术', skills: [{ skill: 'art' }], looking_for: ['program'], status: 'recruiting', author: { nickname: '舒小晚' } }];
    if (p === '/teamup/stats') return { profile_count: 184, recruiting_count: 172 };
    throw new Error(`unexpected ${p}`);
  };
  const runner = createToolRunner({
    getMembers: async () => [{ user_id: 643, role: 'owner', user: { id: 643, nickname: 'XiaoChen002Hao', username: '247111583', avatar_url: 'https://cdn/643.png', ccw_student_oid: 'oid643', bio: '隔岸观火' } }],
    getUser: async (id) => ({ user: { id, nickname: 'XiaoChen002Hao' } }),
    communityApi,
  });
  const ctx = { conversationId: '2248', botUserId: 1253, communityApi };

  // 用户
  const u = JSON.parse((await runner.run(':[>search用户XiaoChen', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(u[0].id, 643);
  assert.equal(u[0].头条 ?? u[0].昵称, 'XiaoChen002Hao');
  assert.equal(u[0].CCW号, 'oid643');
  assert.equal(u[0].在线, true);
  // 成员
  const m = JSON.parse((await runner.run(':[>search成员Xiao', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(m[0].用户ID, 643);
  assert.equal(m[0].角色, '群主');
  assert.equal(m[0].群等级, 7);
  assert.equal(m[0].CCW号, 'oid643');
  // 群
  const g = JSON.parse((await runner.run(':[>search群官方', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(g[0].群号, 1357);
  assert.equal(g[0].人数, 394);
  assert.equal(g[0].已加入, true);
  // 消息：关键词 + @昵称 发送者过滤（自动解析用户ID）
  const ms = JSON.parse((await runner.run(':[>search消息头像 @XiaoChen002Hao', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(ms.匹配总数, 2);
  assert.equal(ms.结果[0].发送者, 'XiaoChen002Hao');
  assert.equal(ms.结果[0].发送者ID, 643);
  assert.equal(ms.结果[0].群等级, 7);
  assert.match(ms.结果[0].内容, /^把他头像发出来/);
  const lastMsgCall = calls.filter((c) => c[1] === '/conversations/2248/messages/search').at(-1);
  assert.equal(lastMsgCall[2].query.sender_id, 643);
  assert.equal(lastMsgCall[2].query.q, '头像');
  // 消息：类别前缀 图片: + @ID 写法
  const mi = JSON.parse((await runner.run(':[>search消息图片: @643', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.ok(mi.结果.length >= 1);
  const imgCall = calls.filter((c) => c[1] === '/conversations/2248/messages/search').at(-1);
  assert.equal(imgCall[2].query.category, 'image');
  // 动态：热+最新合并、按关键词筛话题
  const posts = JSON.parse((await runner.run(':[>search动态HorseChat', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(posts[0].动态ID, 1823);
  assert.match(posts[0].内容, /HorseChat/);
  assert.equal(posts[0].图片[0], 'https://x/p.jpg');
  // 话题
  const topics = JSON.parse((await runner.run(':[>search话题', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(topics[0].话题, 'HorseChat');
  // 机器人
  const bots = JSON.parse((await runner.run(':[>search机器人XCAI', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(bots.结果[0].名称, 'XCAI');
  assert.equal(bots.机器人广场统计.total_bots, 397);
  // 组队
  const team = JSON.parse((await runner.run(':[>search组队美术', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(team.结果[0].标题, '找程序搭子');
  assert.equal(team.结果[0].会的, 'art');
  assert.equal(team.结果[0].想找, 'program');
  // 无参数报错
  assert.match(await runner.run(':[>search', ctx), /^Error: 格式/);
  assert.match(await runner.run(':[>search消息', ctx), /^Error: 格式/);
});

test('search消息：无用户令牌时本地退化筛选最近消息（不崩、不报技术错误）', async () => {
  const runner = createToolRunner({
    getMembers: async () => [{ user_id: 643, role: 'owner', user: { id: 643, nickname: 'XiaoChen002Hao' } }],
  });
  const ctx = {
    conversationId: '2248',
    communityApi: async () => { throw new Error('未配置 Xuke 用户令牌'); },
    getHistory: async () => [
      '#1637082 01:00:00 XiaoChen002Hao(#643)：把他头像发出来',
      '#1637083 01:00:10 XCAI：我这儿拿不到那人的头像链接，发不出来。',
      '#1637084 01:00:20 小明(#5)：[图片: https://x/a.png]',
    ],
  };
  const out = await runner.run(':[>search消息头像 @643', ctx);
  assert.match(out, /最近消息本地筛选|没找到/);
});

// ------------------------------------------------------------------ 消息格式带用户ID
test('提交给模型的文本带 (#用户ID)：模型能拿到查人工具所需的 ID', async () => {
  const asked = [];
  const bot = new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, throttleEnabled: false,
    stateFile: 'test/.state/_fmt-uid.json',
  });
  const driver = new (await import('../src/drivers.js')).DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);
  const s = bot.getSession('gFmt');
  s._ensureInitialized = async () => { s.initialized = true; };
  s._ask = async (text) => { asked.push(text); return '【SILENCE】'; };
  s._send = async () => '';
  bot.saveState = async () => {};
  await s.enqueue({ id: '1637082', conversation_id: 'gFmt', sender_id: 643, sender_display_name: 'XiaoChen002Hao', sender_level: 7, content: '把他头像发出来', type: 'text' });
  await new Promise((r) => setTimeout(r, 30));
  assert.match(asked[0], /#1637082 XiaoChen002Hao\(#643\)\[群等级:Lv\.7\]：把他头像发出来/, '群等级放在发送者后面，不贴在消息末尾');
  // 回声不带 (#id)
  await s.enqueue({ id: 'echo-1', conversation_id: 'gFmt', sender_display_name: 'XCAI', content: '我看看', type: 'text', _echo: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.match(asked[1], /#echo-1 XCAI：我看看/);
  await (await import('node:fs/promises')).rm('test/.state/_fmt-uid.json', { force: true });
});

// ------------------------------------------------------------------ 会话不可用健康度
test('KukeDriver 会话健康度：连续 2 次 404 Bot is not installed → 标记 missing 并冷却，期间不再请求上游/刷日志', async () => {
  const calls = [];
  const logs = [];
  let now = 1000000;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    if (u.pathname.includes('/conversations/14158')) return json({ detail: 'Bot is not installed in this conversation' }, 404);
    if (u.pathname.endsWith('/bot-api/conversations')) return json([]);
    return json({});
  };
  const logObj = {
    warn: (m) => logs.push({ level: 'warn', msg: m }),
    info: (m) => logs.push({ level: 'info', msg: m }),
    debug: (m) => logs.push({ level: 'debug', msg: m }),
    error: (m) => logs.push({ level: 'error', msg: m }),
  };
  const d = new KukeDriver({
    botKey: 'K', fetchImpl, log: logObj, now: () => now,
    missingThreshold: 2, missingCooldownMs: 600000,
  });
  // 第一次失败：计数 1，给一条 warn，未进入冷却
  assert.equal(await d.getConversationContext(14158), null);
  let h = d.getConversationHealth(14158);
  assert.equal(h.status, 'active');
  assert.equal(h.failCount, 1);
  assert.equal(d.isConversationUnavailable(14158), false);
  assert.equal(calls.length, 1);
  // 第二次失败：达到阈值 → missing + 冷却，warn 一条"已停止主动查询"
  assert.equal(await d.getConversationContext(14158), null);
  h = d.getConversationHealth(14158);
  assert.equal(h.status, 'missing');
  assert.equal(h.failCount, 2);
  assert.equal(h.totalFailures, 2);
  assert.equal(h.cooldownMs, 600000);
  assert.equal(h.nextCheckAt, now + 600000);
  assert.equal(d.isConversationUnavailable(14158), true);
  assert.equal(calls.length, 2, '只请求了 2 次');
  const warns = logs.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 2, '第一次 1 条 + 达到阈值 1 条，之后不再刷');
  assert.match(warns[1].msg, /机器人不在该会话.*停止主动查询 10 分钟/);
  // 冷却期内的所有调用：不发请求、不再打 warn（底层 api 也直接拒绝，不依赖每个调用方都记得判断）
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await d.getConversationContext(14158), null);
    assert.equal(await d.getGroupTitle(14158), '');
    assert.deepEqual(await d.getMembers(14158), []);
  }
  assert.equal(calls.length, 2, '冷却期间 0 次上游请求');
  assert.equal(logs.filter((l) => l.level === 'warn').length, 2, '冷却期间 0 条新 warn');
  // 冷却到期：自动再探测一次；仍失败 → 连续失败翻倍，冷却时间翻倍（封顶）
  now += 600000 + 1;
  assert.equal(d.isConversationUnavailable(14158), false);
  assert.equal(await d.getConversationContext(14158), null);
  h = d.getConversationHealth(14158);
  assert.equal(calls.length, 3, '到期后探测 1 次');
  assert.equal(h.status, 'missing');
  assert.equal(h.failCount, 3);
  assert.equal(h.cooldownMs, 1200000, '连续失败退避翻倍');
  // 列表接口把会话带回来（机器人重新进群/群恢复）→ 自动恢复并记 info
  now += 10;
  const before = calls.length;
  const list = await d.listConversations().catch(() => []);
  void list;
  // （这个假 fetch 返回 []，所以不会恢复——用另一条：API 成功时自动恢复）
  assert.equal(calls.length, before + 1);
});

test('KukeDriver 会话健康度：成功返回/列表包含/事件标记 → 恢复；429 也解析成可读错误', async () => {
  let fail = true;
  let now = 500000;
  const logs = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/bot-api/conversations')) return json([{ id: 2248, type: 'group', title: 'XCAI TEST', display_title: 'XCAI TEST', member_count: 9 }]);
    if (u.pathname.includes('/goods/1')) return json({ detail: 'x' }, 404);
    if (u.pathname.includes('/conversations/2248')) return json({ id: 2248, title: 'XCAI TEST', bot_enabled: true, member_count: 9 });
    if (u.pathname.includes('/conversations/14158')) {
      if (fail) return json({ detail: 'Bot is not installed in this conversation' }, 404);
      return json({ id: 14158, title: '回来了', member_count: 4, bot_enabled: true });
    }
    if (u.searchParams.get('q') === 'bad') return json({ detail: [{ loc: ['query', 'q'], msg: 'too short', type: 'string_too_short' }] }, 422);
    return json({});
  };
  const logObj = {
    warn: (m) => logs.push({ level: 'warn', msg: m }),
    info: (m) => logs.push({ level: 'info', msg: m }),
    debug: (m) => logs.push({ level: 'debug', msg: m }),
    error: (m) => logs.push({ level: 'error', msg: m }),
  };
  const d = new KukeDriver({ botKey: 'K', fetchImpl, log: logObj, now: () => now, missingCooldownMs: 60000 });
  await d.getConversationContext(14158);
  await d.getConversationContext(14158);
  assert.equal(d.getConversationHealth(14158).status, 'missing');
  // bot_enabled=false 的会话：不报错但记为 disabled（按冷却暂停）
  const disabled = new KukeDriver({
    botKey: 'K', log: () => {}, now: () => now,
    fetchImpl: async () => json({ id: 777, title: '禁用群', member_count: 3, bot_enabled: false }),
  });
  const ctx = await disabled.getConversationContext(777);
  assert.equal(ctx.botEnabled, false);
  assert.equal(disabled.getConversationHealth(777).status, 'disabled');
  assert.equal(disabled.isConversationUnavailable(777), true);
  // 机器人被移出的事件 → markConversationRemoved → 立即不可用，保留历史
  const d2 = new KukeDriver({ botKey: 'K', log: () => {}, now: () => now, fetchImpl });
  await d2.getConversationContext(2248);
  d2.markConversationRemoved(2248, 'bot.removed');
  const h = d2.getConversationHealth(2248);
  assert.equal(h.status, 'missing');
  assert.equal(h.totalFailures, 1);
  assert.match(h.lastError, /bot\.removed/);
  // 重新进群事件 → markConversationActive → 立即可用
  d2.markConversationActive(2248);
  assert.equal(d2.isConversationUnavailable(2248), false);
  // 列表包含该会话 → 自动恢复
  fail = false;
  now += 120000;
  await d.getConversationContext(14158);
  const after = d.getConversationHealth(14158);
  assert.equal(after.status, 'active');
  assert.equal(after.failCount, 0);
  assert.equal(after.totalFailures, 2, '累计不可用次数保留');
  // 社区接口 422 细节被解析成人话
  const d3 = new KukeDriver({ botKey: 'K', userToken: 'T', fetchImpl, log: () => {} });
  await assert.rejects(() => d3.communityApi('GET', '/users/search', { query: { q: 'bad' } }), /422.*too short/);
});

test('Bot：bot.removed / 机器人被移出群 彻底清除本地数据并标记不可用；其它成员被移出不影响；控制台会话带 link 状态', async () => {
  const dir = 'test/.state/_conn-health';
  const fs = await import('node:fs/promises');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const stateFile = `${dir}/state.json`;
  const driver = new KukeDriver({
    botKey: 'K', apiBase: 'https://kuke.test/api/v1', log: () => {},
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/conversations/14158')) return json({ detail: 'Bot is not installed in this conversation' }, 404);
      if (u.pathname.endsWith('/bot-api/conversations/2248')) return json({ id: 2248, title: 'XCAI TEST', display_title: 'XCAI TEST', member_count: 9, bot_enabled: true });
      if (u.pathname.endsWith('/bot-api/conversations/2248/members')) return json({ items: [{ user_id: 1253, role: 'admin', nickname: 'XCAI' }] });
      if (u.pathname.includes('/bot-api/conversations')) return json([{ id: 2248, type: 'group', title: 'XCAI TEST', display_title: 'XCAI TEST', member_count: 9 }]);
      return json({});
    },
  });
  driver.botUserId = 1253;
  const bot = new XCAIBot({
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0, mainProvider: 'amd', amdApiKey: 'k',
    amdBase: 'https://amd.test/v1', amdMaxRetries: 0, fetchImpl: async () => json({ detail: 'offline' }, 400),
    stateFile, stateSyncUrl: '',
  });
  await bot.attachDriver(driver);
  bot.state.sessions['14158'] = { aiProvider: 'amd', aiModel: 'DeepSeek-V4.1-Flash', messageCount: 6, updatedAt: '2026-12-25T00:00:00Z' };
  bot.state.sessions['2248'] = { aiProvider: 'amd', aiModel: 'DeepSeek-V4.1-Flash', messageCount: 3, updatedAt: '2026-12-25T00:00:00Z' };
  // 1) 模拟控制台轮询刷新两次：14158 连续 404 → missing + 冷却；2248 在列表里 → 正常
  await bot.groups.refreshMany(['14158', '2248']);
  await bot.groups.refreshMany(['14158', '2248'], { force: true });
  assert.equal(driver.getConversationHealth('14158').status, 'missing');
  const g1 = bot.groups.get('14158');
  assert.equal(g1.link.status, 'missing');
  assert.equal(g1.link.totalFailures, 2);
  assert.match(g1.link.lastError, /not installed/i);
  assert.equal(bot.groups.get('2248').link, null);
  assert.equal(bot.groups.get('2248').title, 'XCAI TEST');
  // refreshMany 之后冷却期内 14158 不会再把任何请求打出去
  let upstreamCalls = 0;
  const origFetch = driver._fetch;
  driver._fetch = async (...a) => { upstreamCalls += 1; return origFetch(...a); };
  await bot.groups.refreshMany(['14158'], { force: true });
  assert.equal(upstreamCalls, 0, '冷却期内 refreshMany 不发请求');
  assert.equal(await driver.getConversationContext('14158'), null);
  assert.equal(upstreamCalls, 0);
  driver._fetch = origFetch;

  // 2) 控制台 /api/status：会话带 link 信息与不可用原因（14158 不在会话列表里 2 次 → 只剩 1 次 404 + 1 次清单缺失）
  const rc = createConsoleServer({ bot, config: { ...bot.config, consolePassword: 'pw', consoleHost: '127.0.0.1', consolePort: 0 }, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const { host, port } = await rc.listen();
  const base = `http://${host}:${port}`;
  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
  const st = await (await fetch(base + '/api/status', { headers: { Cookie: cookie } })).json();
  const s14158 = st.sessions.find((s) => s.id === '14158');
  assert.equal(s14158.link.status, 'missing');
  assert.equal(s14158.link.failCount, 2);
  assert.equal(s14158.link.totalFailures, 2);
  assert.equal(s14158.link.unavailable, true);
  assert.match(s14158.link.lastError, /not installed/i);
  assert.equal(s14158.messageCount, 6, '历史会话仍在，只是标记不可用');
  const s2248 = st.sessions.find((s) => s.id === '2248');
  assert.equal(s2248.link, null);
  assert.equal(s2248.title, 'XCAI TEST');
  await rc.close();

  // 3) 事件：其它成员被移出 → 机器人不受影响；机器人自己被移出 → 标记 missing
  await bot.handleEvent('group.member.removed', { conversation_id: '2248', user_id: 999 });
  assert.equal(driver.isConversationUnavailable('2248'), false);
  // 机器人已被移出后，残留事件不会再创建会话/回复（消息事件直接忽略）
  await bot.handleEvent('bot.removed', { conversation_id: '2248' });
  assert.equal(driver.isConversationUnavailable('2248'), true);
  assert.equal(driver.getConversationHealth('2248').status, 'missing');
  assert.equal(bot.sessions.has('2248'), false);
  assert.equal(bot.state.sessions['2248'], undefined, '机器人被移出（不是禁用）：彻底删除 state 中的会话数据');
  assert.ok(bot.state.deletedConversations['2248'], '写入删除墓碑，防止状态同步复活');
  // 4) 重新入群事件 → 恢复可访问
  bot.driver.getGroupTitle = async () => 'XCAI TEST';
  await bot.handleEvent('bot.installed', { conversation_id: '2248', title: 'XCAI TEST' });
  assert.equal(driver.isConversationUnavailable('2248'), false);
  // 5) 控制台 /info 对不可用会话返回 link 与不可用状态、不崩
  const rc2 = createConsoleServer({ bot, config: { ...bot.config, consolePassword: 'pw', consoleHost: '127.0.0.1', consolePort: 0 }, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const h2 = await rc2.listen();
  const b2 = `http://${h2.host}:${h2.port}`;
  const lr2 = await fetch(b2 + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const ck2 = (lr2.headers.get('set-cookie') || '').split(';')[0];
  const info = await (await fetch(b2 + '/api/sessions/14158/info', { headers: { Cookie: ck2 } })).json();
  assert.equal(info.ok, true);
  assert.equal(info.conversationUnavailable, true);
  assert.equal(info.session.link.status, 'missing');
  assert.match(info.linkReason, /不在该会话|被移出/);
  await rc2.close();
  await fs.rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ search：参数清洗（防模型把正文粘进参数）
test('search 参数清洗：模型把整句解释/括号备注粘在关键词后，仍只取纯关键词（组队不再 80 字符 422）', async () => {
  const calls = [];
  const communityApi = async (method, p, opts) => {
    calls.push([method, p, opts]);
    if (p === '/teamup/profiles') {
      const q = opts.query.search || '';
      if (q.length > 80) throw new Error('KukeChat 社区接口 GET /teamup/profiles -> 422 search: String should have at most 80 characters（参数不合法）');
      return [{ id: 5, user_id: 103, headline: '招美术', author: { nickname: '舒小晚' }, skills: ['art'], looking_for: ['program'], status: 'recruiting' }];
    }
    if (p === '/users/search') return [{ id: 643, nickname: '小明', username: 'xm' }];
    if (p === '/conversations/2248/messages/search') return { total: 1, items: [{ message: { id: 1637082, sender_id: 643, sender_display_name: 'XiaoChen002Hao', content: '把他头像发出来', created_at: '2026-12-26T02:33:22Z' } }] };
    throw new Error(`unexpected ${p}`);
  };
  const runner = createToolRunner({ communityApi, getUser: async (id) => ({ user: { id, nickname: 'XiaoChen002Hao' } }) });
  const ctx = { conversationId: '2248', communityApi };
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    calls.push(['CCW', String(url), body]);
    return new Response(JSON.stringify({ code: 200, body: { data: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  ctx._fetch = fakeFetch;

  // 日志原样：search组队:GameJam （刚才搜到的放着）广场上现在挂着几条招募：...
  const teamOut = await runner.run(':[>search组队:GameJam （刚才搜到的放着）广场上现在挂着几条招募：舒小晚在招美术、策划、音效；鲲鹏展翅找美术', ctx);
  assert.match(teamOut, /【GameJam 组队中心】/);
  assert.match(teamOut, /招美术/);
  const teamCall = calls.filter((c) => c[1] === '/teamup/profiles').at(-1);
  assert.equal(teamCall[2].query.search, 'GameJam', '只取第一个词，不带解释/备注');

  // search学生 CCW 社区那边我看看。 → keyword=CCW
  await runner.run(':[>search学生 CCW 社区那边我看看。', ctx);
  const stuCall = calls.filter((c) => c[0] === 'CCW' && c[1].includes('es_student/search')).at(-1);
  assert.equal(stuCall[2].keyword, 'CCW');

  // search帖子scratch 嗯，搜作品这块我换个关键词试试。 → keyword=scratch
  await runner.run(':[>search帖子scratch 嗯，搜作品这块我换个关键词试试。', ctx);
  const postCall = calls.filter((c) => c[0] === 'CCW' && c[1].includes('post/search')).at(-1);
  assert.equal(postCall[2].keyword, 'scratch');

  // search用户 小明 帮我找一下这个人的资料 → q=小明
  await runner.run(':[>search用户 小明 帮我找一下这个人的资料', ctx);
  const userCall = calls.filter((c) => c[1] === '/users/search').at(-1);
  assert.equal(userCall[2].query.q, '小明');

  // search消息头像 @643 帮我看看。 → q=头像 + sender_id=643（@token 后面粘了说明也能解析）
  const msgOut = await runner.run(':[>search消息头像 @643 帮我看看。', ctx);
  assert.match(msgOut, /把他头像发出来/);
  const msgCall = calls.filter((c) => c[1] === '/conversations/2248/messages/search').at(-1);
  assert.equal(msgCall[2].query.q, '头像');
  assert.equal(msgCall[2].query.sender_id, 643);

  // 引号包裹：关键词里带空格也能保留；超长关键词按接口上限截断
  calls.length = 0;
  await runner.run(':[>search组队「Game Jam 组队」 帮我看看', ctx);
  const q2 = calls.filter((c) => c[1] === '/teamup/profiles').at(-1)[2].query.search;
  assert.equal(q2, 'Game Jam 组队');
  await runner.run(`:[>search组队${'超长关键词'.repeat(30)}`, ctx);
  const q3 = calls.filter((c) => c[1] === '/teamup/profiles').at(-1)[2].query.search;
  assert.ok(q3.length <= 80, `组队搜索关键词应截断到 80 字符内，实际 ${q3.length}`);
});

// ------------------------------------------------------------------ search：CCW 作品 / 创作者 / 热词 / 社区
test('search：CCW 作品（关键词/热门/作者作品）、创作者(大佬)、热词、社区总览', async () => {
  const apiCalls = [];
  const fetchCalls = [];
  const jsonBody = (body) => new Response(JSON.stringify({ code: 200, msg: 'ok', body }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(init.body || '{}');
    fetchCalls.push({ u, body });
    if (u.includes('creation/search/page')) {
      return jsonBody({ totalNum: 128, data: [{
        title: '<em>联机</em>枪战', oid: 'oid1', likeCount: 53880, viewCount: 2594198, favoriteCount: 32955, commentCount: 59401,
        tags: ['游戏', '射击'], description: '一个<b>联机</b>射击作品', createdAt: 1653996165000,
        student: { name: 'bob', oid: 's1' }, latestCoverLink: 'https://cover/1.png',
      }] });
    }
    if (u.includes('creation/recommend')) {
      return jsonBody({ data: [{ title: '热门作品A', oid: 'oidA', likeCount: 100, student: { name: 'flywen', oid: 's2' } }] });
    }
    if (u.includes('creation/page_by_student')) {
      return jsonBody({ totalNum: 3, data: [{ title: '家铭的联机教程', oid: 'oidB', likeCount: 50, student: { name: '家铭Jamin', oid: 's3' } }] });
    }
    if (u.includes('es_student/search')) {
      return jsonBody({ data: [{ name: '<em>家铭</em>Jamin', oid: 's3' }, { name: '家铭Jamin的小号', oid: 's9' }] });
    }
    if (u.includes('search/hot_words')) return jsonBody(['我的世界', '跑酷', '双人']);
    if (u.includes('post/search')) return jsonBody({ data: [] });
    return jsonBody({});
  };
  const communityApi = async (method, p, opts) => {
    apiCalls.push([method, p, opts]);
    if (p === '/users/ccw-creators') {
      return { items: [
        { id: 1, nickname: '酷可mc', ccw_name: '酷可mc', ccw_student_oid: 'oidC', ccw_follower_count: 38740, ccw_creation_count: 131, ccw_like_count: 103056, ccw_view_count: 4777494, ccw_bio: '咕咕咕~ 赞助' },
        { id: 2, nickname: '别的大佬', ccw_name: '别的大佬', ccw_student_oid: 'oidD', ccw_follower_count: 100, ccw_creation_count: 5, ccw_like_count: 10, ccw_view_count: 20, ccw_bio: '做游戏' },
      ], total: 2 };
    }
    if (p === '/posts/feed') return [{ id: 9, author: { nickname: 'Airbus' }, content: '#飞友报 通知', like_count: 3, comment_count: 1, topics: [] }];
    throw new Error(`unexpected ${p}`);
  };
  const runner = createToolRunner({ communityApi });
  const ctx = { conversationId: '2248', _fetch: fakeFetch, communityApi };

  // 1) 作品：按标题搜（POST creation/search/page），<em>/<b> 标签清掉
  const works = JSON.parse((await runner.run(':[>search作品联机枪战 帮我看看有没有人做', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(works.匹配总数, 128);
  assert.equal(works.结果[0].标题, '联机枪战');
  assert.equal(works.结果[0].作品号, 'oid1');
  assert.equal(works.结果[0].链接, 'https://www.ccw.site/detail/oid1');
  assert.equal(works.结果[0].作者, 'bob');
  assert.equal(works.结果[0].作者CCW号, 's1');
  assert.equal(works.结果[0].赞, 53880);
  assert.equal(works.结果[0].标签, '游戏、射击');
  assert.equal(works.结果[0].简介, '一个联机射击作品');
  assert.equal(works.结果[0].封面, 'https://cover/1.png');
  const searchCall = fetchCalls.filter((c) => c.u.includes('creation/search/page')).at(-1);
  assert.equal(searchCall.body.title, '联机枪战', '关键词清洗后传给 title（不带解释文字）');
  assert.equal(searchCall.body.sortField, 'likeCount');

  // 2) 作品（留空）= 热门推荐
  const hot = JSON.parse((await runner.run(':[>search作品', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(hot.结果[0].标题, '热门作品A');
  assert.equal(fetchCalls.filter((c) => c.u.includes('creation/recommend')).at(-1).body.num, 15);

  // 3) 作品作者:昵称 → 先解析 CCW 号，再按作者列出作品
  const byAuthor = JSON.parse((await runner.run(':[>search作品作者:家铭Jamin', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(byAuthor.作者, '家铭Jamin');
  assert.equal(byAuthor.作者CCW号, 's3');
  assert.equal(byAuthor.结果[0].标题, '家铭的联机教程');
  const byStu = fetchCalls.filter((c) => c.u.includes('creation/page_by_student')).at(-1);
  assert.deepEqual(byStu.body.studentOids, ['s3']);
  // 作者留空 → 格式错误
  assert.match(await runner.run(':[>search作品作者:', ctx), /^Error: 格式/);

  // 4) 创作者（别名 大佬）：走 /users/ccw-creators；关键词本地筛
  const creators = JSON.parse((await runner.run(':[>search创作者', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(creators.结果[0].排名, 1);
  assert.equal(creators.结果[0].昵称, '酷可mc');
  assert.equal(creators.结果[0].粉丝, 38740);
  assert.equal(creators.结果[0].主页, 'https://www.ccw.site/student/oidC');
  assert.equal(apiCalls.filter((c) => c[1] === '/users/ccw-creators').at(-1)[2].query.limit, 10);
  const filtered = JSON.parse((await runner.run(':[>search大佬游戏', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(filtered.结果.length, 1);
  assert.equal(filtered.结果[0].昵称, '别的大佬');
  assert.equal(filtered.结果[0].排名, 2, '筛选后仍保留原榜单名次');

  // 5) 热词
  const hotWords = JSON.parse((await runner.run(':[>search热词', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.deepEqual(hotWords.热词, ['我的世界', '跑酷', '双人']);

  // 6) 社区总览：热词 + 热门作品 + 创作者榜 + 动态广场
  const overview = await runner.run(':[>search社区', ctx);
  assert.match(overview, /【CCW 社区】/);
  assert.match(overview, /热门搜索词：我的世界、跑酷/);
  assert.match(overview, /热门作品/);
  assert.match(overview, /热门作品A/);
  assert.match(overview, /酷可mc（粉丝 38740/);
  assert.match(overview, /动态广场热门/);
  assert.match(overview, /Airbus/);
});

test('search：CCW 学生结果里的 <em> 高亮标签会被清掉', async () => {
  const runner = createToolRunner();
  const fakeFetch = async (url) => new Response(JSON.stringify({ code: 200, body: { data: [
    { name: '<em>联机</em>狙神', oid: 'oid1', followerCount: 19, creationCount: 3, bio: '<em>联机</em>爱好者' },
  ] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const out = await runner.run(':[>search学生联机', { _fetch: fakeFetch });
  assert.match(out, /联机狙神/);
  assert.doesNotMatch(out, /<em>/, '返回给模型的 JSON 里不应再带高亮标签');
});

// ------------------------------------------------------------------ search：参考仓库扩展的深度查询
test('search：作品详情 / 星球 / 推荐作者 / 作品精选·潜力 / 动态详情 / 上下文 / 精华 / 公告 / 排行榜 / 组队总览', async () => {
  const fetchCalls = [];
  const apiCalls = [];
  const jb = (body) => new Response(JSON.stringify({ code: 200, msg: 'ok', body }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(init.body || '{}');
    fetchCalls.push({ u, body });
    if (u.includes('creation/detail')) {
      return jb({
        title: 'mmo联机枪战1', oid: '6295fa855831fa49f7fa592a', likeCount: 53880, viewCount: 2594198, favoriteCount: 32955, commentCount: 59401,
        tags: ['游戏', '射击'], description: '**长简介**：好玩', createdAt: 1653996165000, updatedAt: 1700000000000,
        student: { name: 'bob', oid: 's1' }, creationRelease: { version: '769.0', customVersion: '1.17.224', updatedAt: 1772960696000, description: '修了bug' },
        teamMemberRespList: [{ nickname: '队员A' }],
      });
    }
    if (u.includes('comment/page_by_topic')) {
      return jb({ data: [
        { commenter: { name: '玩家甲' }, content: '好玩！<b>推荐</b>', likeCount: 27, replyCount: 3 },
        { commenter: { name: '玩家乙' }, content: '一般', likeCount: 5 },
      ] });
    }
    if (u.includes('hash_tag/search/v2')) {
      return jb({ data: [{ id: 59, identifier: '<em>游戏</em>', description: '做<em>游戏</em>最酷', creationCount: 100, memberCount: 50, favoritedStudentCount: 5287 }] });
    }
    if (u.includes('recommend_creator/list')) {
      return jb([
        { name: '春星', studentOid: 'oidX', followerCount: 2283, creationCount: 10, bio: '编程人', creatorType: 'EXCELLENT' },
        { name: '潜力君', studentOid: 'oidY', followerCount: 20, creationCount: 2, creatorType: 'POTENTIAL' },
      ]);
    }
    if (u.includes('creation/excellent/list')) return jb([{ title: '精选作品X', oid: 'oidE', likeCount: 100, student: { name: 'A', oid: 'sA' } }]);
    if (u.includes('creation/potential/list')) return jb([{ title: '潜力作品Y', oid: 'oidP', likeCount: 10, student: { name: 'B', oid: 'sB' } }]);
    return jb({});
  };
  const communityApi = async (method, p, opts) => {
    apiCalls.push([p, opts]);
    if (p === '/conversations/2248/messages/1637082/context') {
      return [
        { id: 1637080, sender_id: 643, sender_display_name: 'XiaoChen', content: '前一条', created_at: '2026-12-26T02:33:20Z' },
        { id: 1637082, sender_id: 643, sender_display_name: 'XiaoChen', content: '锚点消息', created_at: '2026-12-26T02:33:22Z' },
      ];
    }
    if (p === '/conversations/2248/featured-messages') {
      return [{ id: 1, message_id: 1637000, created_at: '2026-12-25T10:00:00Z', set_by: { nickname: '群主' }, message: { id: 1637000, sender_id: 5, sender_display_name: '小明', content: '重要的话' } }];
    }
    if (p === '/conversations/2248/announcements') {
      return [{ id: 3, content: '群规：<b>友好</b>', author_display_name: '群主', pinned: true, created_at: '2026-12-20T10:00:00Z', confirmed_count: 12 }];
    }
    if (p === '/conversations/2248/leaderboard') {
      return { items: [{ rank: 1, user_id: 5, user: { nickname: '小明' }, level: 7, activity_score: 100, message_count: 50, checkin_count: 5, current_checkin_streak: 2 }] };
    }
    if (p === '/posts/1752') {
      return { id: 1752, author_id: 1977, author: { nickname: 'Airbus' }, content: '#飞友报 通知', topics: [{ name: '飞友报' }], like_count: 3, comment_count: 21, image_urls: ['https://x/1.png'], created_at: '2026-12-25T10:00:00Z' };
    }
    if (p === '/posts/1752/comments') {
      return [{ author: { nickname: '小王' }, content: '收到', like_count: 2, created_at: '2026-12-25T11:00:00Z' }];
    }
    if (p === '/teamup/profiles') return [{ id: 5, user_id: 103, headline: '找美术', author: { nickname: '舒小晚' }, skills: ['art'], looking_for: ['program'], status: 'recruiting' }];
    if (p === '/teamup/stats') return { profile_count: 184 };
    if (p === '/teamup/event/current') return { title: '2026 冬季 GameJam', days_left: 5 };
    if (p === '/teamup/skills') return [{ skill: 'program', count: 128 }, { skill: 'art', count: 72 }];
    throw new Error(`unexpected ${p}`);
  };
  const runner = createToolRunner({ communityApi });
  const ctx = { conversationId: '2248', botUserId: 1253, botName: 'XCAI', _fetch: fakeFetch, communityApi };

  // 作品详情：全资料 + 版本 + 团队成员 + 热门评论（按赞排序）+ 去标签
  const detail = JSON.parse((await runner.run(':[>search作品详情6295fa855831fa49f7fa592a', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(detail.标题, 'mmo联机枪战1');
  assert.equal(detail.当前发布, '版本 769.0 · 自定义版本 1.17.224 · 发布 03-08 17:04');
  assert.equal(detail.更新说明, '修了bug');
  assert.deepEqual(detail.团队成员, ['队员A']);
  assert.equal(detail.热门评论[0].评论者, '玩家甲');
  assert.equal(detail.热门评论[0].内容, '好玩！推荐');
  assert.equal(detail.热门评论[0].赞, 27);
  assert.equal(fetchCalls.filter((c) => c.u.includes('creation/detail')).at(-1).body.oid, '6295fa855831fa49f7fa592a');
  // 没给作品号 → 友好提示不报错
  assert.match(await runner.run(':[>search作品详情', ctx), /需要作品号/);

  // 星球
  const planet = JSON.parse((await runner.run(':[>search星球游戏', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(planet.结果[0].星球, '游戏');
  assert.equal(planet.结果[0].简介, '做游戏最酷');
  assert.equal(planet.结果[0].作品数, 100);
  assert.match(await runner.run(':[>search星球', ctx), /^Error: 格式/);

  // 推荐作者
  const rec = JSON.parse((await runner.run(':[>search推荐作者', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(rec.结果[0].昵称, '春星');
  assert.equal(rec.结果[0].类型, '精选创作者');
  assert.equal(rec.结果[1].类型, '潜力创作者');

  // 作品精选 / 作品潜力
  const ex = JSON.parse((await runner.run(':[>search作品精选', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(ex.结果[0].标题, '精选作品X');
  assert.equal(ex.说明, 'CCW 精选作品');
  const pot = JSON.parse((await runner.run(':[>search作品潜力', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(pot.结果[0].标题, '潜力作品Y');

  // 动态详情：正文 + 评论摘录
  const post = JSON.parse((await runner.run(':[>search动态详情1752', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(post.动态ID, 1752);
  assert.equal(post.作者, 'Airbus');
  assert.match(post.内容, /飞友报/);
  assert.equal(post.评论摘录[0].作者, '小王');
  assert.equal(post.评论摘录[0].内容, '收到');
  assert.match(await runner.run(':[>search动态详情', ctx), /需要动态ID/);

  // 上下文
  const ctxOut = JSON.parse((await runner.run(':[>search上下文1637082', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(ctxOut.锚点消息, 1637082);
  assert.equal(ctxOut.共, 2);
  assert.match(ctxOut.上下文[0], /#1637080 .*XiaoChen\(#643\)：前一条/);
  const ctxCall = apiCalls.filter((c) => c[0] === '/conversations/2248/messages/1637082/context').at(-1);
  assert.equal(ctxCall[1].query.before, 6);
  assert.equal(ctxCall[1].query.after, 6);

  // 精华 / 公告 / 排行榜
  const feat = JSON.parse((await runner.run(':[>search精华', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(feat.精华消息[0].发送者, '小明');
  assert.equal(feat.精华消息[0].内容, '重要的话');
  const ann = JSON.parse((await runner.run(':[>search公告', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(ann.群公告[0].内容, '群规：友好');
  assert.equal(ann.群公告[0].置顶, true);
  const lb = JSON.parse((await runner.run(':[>search排行榜发言本周', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(lb.榜单, '本周发言榜');
  assert.equal(lb.结果[0].昵称, '小明');
  assert.equal(lb.结果[0].发言数, 50);
  const lbCall = apiCalls.filter((c) => c[0] === '/conversations/2248/leaderboard').at(-1);
  assert.equal(lbCall[1].query.type, 'message');
  assert.equal(lbCall[1].query.period, 'week');

  // 组队（无关键词）：带统计 + 当前活动 + 技能分布
  const team = JSON.parse((await runner.run(':[>search组队', ctx)).replace(/^【[^】]*】\n/, ''));
  assert.equal(team.组队中心统计.profile_count, 184);
  assert.equal(team.当前活动.title, '2026 冬季 GameJam');
  assert.equal(team.技能分布[0].skill, 'program');
  assert.equal(team.结果[0].标题, '找美术');
});
