import test from 'node:test';
import assert from 'node:assert/strict';
import { KukeDriver } from '../src/kuke.js';
import { createLogger, maskSecret } from '../src/logger.js';

test('KukeDriver REST：Bot Key 鉴权 / 发消息 / 历史 / 在线用户', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method, headers: init.headers, body: init.body });
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/messages') && init.method === 'POST') return json({ id: 1001 });
    if (u.pathname.endsWith('/messages') && init.method === 'GET') return json({ messages: [{ id: 1, content: 'hi' }] });
    if (u.pathname.endsWith('/users/online')) return json({ online_count: 2, users: [{ id: 1, nickname: '小明' }] });
    if (u.pathname.endsWith('/conversations/123')) return json({ title: '测试群', member_count: 3 });
    return json({});
  };
  const d = new KukeDriver({ botKey: 'BOTKEY123', fetchImpl, log: () => {} });

  await d.sendMessage(123, '你好');
  const send = calls.find((c) => c.method === 'POST');
  assert.equal(send.headers.Authorization, 'Bot BOTKEY123');
  assert.equal(send.headers['X-Kuke-Bot-Key'], 'BOTKEY123');
  assert.equal(send.body, JSON.stringify({ message: '你好' }));

  const msgs = await d.getMessages(123, 50);
  assert.equal(msgs.length, 1);
  assert.equal(calls.find((c) => c.method === 'GET' && c.path.endsWith('/messages')).query.limit, '50');

  const online = JSON.parse(await d.getOnlineUsers());
  assert.equal(online.length, 1);
  assert.equal(online[0].nickname, '小明');

  assert.equal(await d.getGroupTitle(123), '测试群');
  assert.equal(await d.isGroupChat(123), true);
});

test('KukeDriver：私聊（无群标题）判定为个人会话', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/conversations/direct-1')) return json({ is_direct: true, title: '' });
    return json({});
  };
  const d = new KukeDriver({ botKey: 'K', fetchImpl, log: () => {} });
  assert.equal(await d.getGroupTitle('direct-1'), '');
  assert.equal(await d.isGroupChat('direct-1'), false);
});

test('KukeDriver：401 给出明确鉴权错误', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401 });
  const d = new KukeDriver({ botKey: 'BAD', fetchImpl, log: () => {} });
  await assert.rejects(() => d.sendMessage(1, 'hi'), /401.*Bot Key 无效/);
});

test('日志脱敏：token/key 不泄露完整值', () => {
  const secret = 'abcdef1234567890XYZ';
  const masked = maskSecret(secret);
  assert.ok(!masked.includes(secret));
  assert.match(masked, /^abcdef.*XYZ/);
  const logger = createLogger({ level: 'info', tag: 'T', color: false });
  assert.equal(typeof logger.info, 'function');
});

test('KukeDriver：新接口（元素/私信 payload/会话列表/取消回应/群上下文/大文件票）', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: init.method, body: init.body });
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/bot-api/conversations')) return json({ conversations: [{ id: 1, title: '群A' }] });
    if (u.pathname.includes('/conversations/7') && init.method === 'GET') {
      return json({ id: 7, title: '测试群', announcement: '别发广告', member_count: 9, join_mode: 'approval' });
    }
    if (u.pathname.endsWith('/files/uploads') && init.method === 'POST') {
      return json({ upload_id: 'up1', url: 'https://cdn/put/up1', method: 'PUT' });
    }
    if (u.pathname.endsWith('/complete')) return json({ file: { id: 5 }, message: { id: 6 } });
    if (u.pathname.includes('/complete') || u.pathname.includes('/reactions/')) return json({ ok: true });
    return json({ id: 99 });
  };
  const d = new KukeDriver({ botKey: 'K', fetchImpl, log: () => {} });

  await d.sendMessage(7, '**hi**', { elements: [{ type: 'button', name: 'b1' }], metadata: { a: 1 } });
  const send = calls.find((c) => c.path.endsWith('/conversations/7/messages'));
  const sendBody = JSON.parse(send.body);
  assert.equal(sendBody.elements.length, 1);
  assert.deepEqual(sendBody.metadata, { a: 1 });

  await d.sendDirectByPayload(42, '私信');
  const direct = calls.find((c) => c.path.endsWith('/bot-api/direct/messages'));
  assert.equal(JSON.parse(direct.body).user_id, 42);

  const convs = await d.listConversations();
  assert.equal(convs.length, 1);

  await d.deleteReaction(7, 1001, '👍');
  const del = calls.find((c) => c.method === 'DELETE');
  assert.match(del.path, /reactions\/%F0%9F%91%8D/);

  const ctx = await d.getConversationContext(7);
  assert.equal(ctx.title, '测试群');
  assert.equal(ctx.announcement, '别发广告');
  assert.equal(ctx.memberCount, 9);

  const up = await d.sendLargeFile(7, Buffer.from('hello'), { announce: false });
  assert.equal(up.message.id, 6);
  assert.ok(calls.some((c) => c.method === 'PUT' && c.path === '/put/up1'));
});

test('群成员：Kuke 返回 {items:[…]} 也能解析（以前恒为空）', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/members')) {
      return json({ items: [{ user_id: 643, role: 'owner', nickname: '群主甲', user: { id: 643, nickname: '群主甲' } }] });
    }
    return json({});
  };
  const d = new KukeDriver({ botKey: 'K', fetchImpl, log: () => {} });
  const list = await d.getMembers(2248);
  assert.equal(list.length, 1);
  assert.equal(list[0].user_id, 643);
});

test('history 分页（before_id）翻成正序', async () => {
  const calls = [];
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname + (u.search || '') });
    if (u.pathname.endsWith('/messages')) {
      // 服务端返回新→旧
      return json([{ id: 3, type: 'text', content: 'c' }, { id: 2, type: 'text', content: 'b' }, { id: 1, type: 'text', content: 'a' }]);
    }
    return json({});
  };
  const d = new KukeDriver({ botKey: 'K', log: () => {}, fetchImpl });

  const msgs = await d.getMessages(2248, 3, { before: 100 });
  assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3], '要翻成正序');
  assert.match(calls[0].path, /before_id=100/);
});

test('客户端证明头：公开请求带 x-kuke-proof，算法与 request_guard.py 一致；分享卡片走 metadata', async () => {
  const { createHash } = await import('node:crypto');
  const calls = [];
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, headers: init.headers, body: init.body });
    if (u.pathname.endsWith('/messages') && init.method === 'POST') return json({ id: 1 });
    return json({});
  };
  const d = new KukeDriver({ botKey: 'K', log: () => {}, fetchImpl });

  // 公开请求（不带鉴权）必须带证明头
  await d._publicApi('GET', '/bots/123');
  const pub = calls[0];
  const h = pub.headers;
  assert.match(h['x-kuke-client'], /^kukechat-web\//, 'client 前缀要过 ALLOWED_CLIENT_PREFIXES');
  assert.ok(h['x-kuke-nonce'].length >= 12, 'nonce ≥12 字符');
  assert.equal(h.Authorization, undefined, '公开请求不带鉴权');
  const expected = createHash('sha256')
    .update(`GET|/bots/123|${h['x-kuke-timestamp']}|${h['x-kuke-nonce']}|KukeChat`)
    .digest('hex');
  assert.equal(h['x-kuke-proof'], expected);

  // 分享卡片：普通 bot 消息 metadata 即可带（无需任何用户登录）
  const card = { type: 'group', conversation_id: 2248, invite_url: 'https://x' };
  await d.sendShareCard(2248, '来看看', card);
  const body = JSON.parse(calls[1].body);
  assert.deepEqual(body.metadata, { share_card: card });
  assert.equal(body.message, '来看看');
});

test('KukeDriver：社区接口客户端证明头与用户令牌', async () => {
  let captured;
  const fetchImpl = async (url, init = {}) => {
    captured = { url, headers: init.headers };
    return new Response(JSON.stringify([{ id: 7, nickname: '找搭子' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const d = new KukeDriver({ botKey: 'K', userToken: 'USERJWT', fetchImpl, log: () => {} });
  const out = await d.communityApi('GET', '/teamup/profiles', { query: { scope: 'square', search: 'unity' } });
  assert.equal(out[0].id, 7);
  const u = new URL(captured.url);
  assert.equal(u.pathname, '/api/v1/teamup/profiles');
  assert.equal(u.searchParams.get('search'), 'unity');
  assert.equal(captured.headers.Authorization, 'Bearer USERJWT');
  assert.match(captured.headers['X-Kuke-Client'], /^kukechat-/);
  assert.match(captured.headers['X-Kuke-Nonce'], /^[0-9a-f]{24}$/);
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256')
    .update(`GET|/teamup/profiles|${captured.headers['X-Kuke-Timestamp']}|${captured.headers['X-Kuke-Nonce']}|KukeChat`)
    .digest('hex');
  assert.equal(captured.headers['X-Kuke-Proof'], expected);

  const noToken = new KukeDriver({ botKey: 'K', fetchImpl, log: () => {} });
  await assert.rejects(() => noToken.communityApi('GET', '/posts/feed'), /XCAI_KUKE_USER_TOKEN/);
});

test('KukeDriver：群文件列表（Bot API，支持关键字）', async () => {
  let captured;
  const fetchImpl = async (url, init = {}) => {
    captured = new URL(url);
    return new Response(JSON.stringify([{ id: 3, name: '素材.zip', size: 1024 }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const d = new KukeDriver({ botKey: 'K', fetchImpl, log: () => {} });
  const list = await d.listGroupFiles(1474, { q: '素材', limit: 5 });
  assert.equal(list[0].name, '素材.zip');
  assert.equal(captured.pathname, '/api/v1/bot-api/conversations/1474/files');
  assert.equal(captured.searchParams.get('q'), '素材');
  assert.equal(captured.searchParams.get('limit'), '5');
});

test('connect() 前先关掉仍存活的旧 WebSocket（防双连接重复处理消息）', () => {
  const makeWs = () => {
    const listeners = {};
    const ws = {
      readyState: 1,
      closed: false,
      on(type, fn) { (listeners[type] ||= []).push(fn); },
      removeAllListeners() { for (const k of Object.keys(listeners)) delete listeners[k]; },
      close() { ws.closed = true; },
      _emit(type, ...args) { (listeners[type] || []).forEach((fn) => fn(...args)); },
    };
    return ws;
  };
  const logs = [];
  const d = new KukeDriver({ botKey: 'K', log: (lvl, msg) => logs.push(`${lvl} ${msg}`) });
  const old = makeWs();
  d.ws = old; // 模拟探活恢复时旧连接还活着
  let created = null;
  d._createSocket = () => { created = makeWs(); created.readyState = 0; return created; };
  d.connect();
  assert.equal(old.closed, true, '旧 socket 必须先关闭');
  assert.equal(created, d.ws, '新 socket 接管');
  assert.ok(logs.some((l) => l.includes('旧 WebSocket 仍存活')), '要有明确告警日志');
  // 旧连接挂掉的事件不能再触发重连逻辑
  old._emit('message', '{"type":"message.created","data":{"id":1,"conversation_id":1}}');
  d.close();
});
