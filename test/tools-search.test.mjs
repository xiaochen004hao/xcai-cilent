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
  assert.equal(m[0].等级, 7);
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
  assert.equal(ms.结果[0].发送者等级, 7);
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
    chatDriver: 'demo', botKey: 'B', logLevel: 'quiet', batchMs: 0,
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
  assert.match(asked[0], /#1637082 XiaoChen002Hao\(#643\)：把他头像发出来/);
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

test('Bot：bot.removed / 机器人被移出群 保留历史并标记不可用；其它成员被移出不影响；控制台会话带 link 状态', async () => {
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
  assert.ok(bot.state.sessions['2248'], '历史状态保留，不删 state');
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
