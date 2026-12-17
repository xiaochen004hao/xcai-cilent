// 测试绝不允许写入生产的 .state/state.json。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { KukeDriver } from '../src/kuke.js';
import { XCAIBot } from '../src/bot.js';
import { DemoDriver } from '../src/drivers.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假 WebSocket：只记录 on() 回调，可手动 emit close/open */
class FakeSocket {
  constructor() { this.handlers = {}; this.readyState = 0; }
  on(ev, cb) { (this.handlers[ev] ||= []).push(cb); return this; }
  emit(ev, ...a) { for (const cb of this.handlers[ev] || []) cb(...a); }
  ping() {}
  close() { this.readyState = 3; }
}

function makeDriver(over = {}) {
  const sockets = [];
  const driver = new KukeDriver({
    botKey: 'K',
    log: () => {},
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    reconnectDelay: 3,
    maxReconnectAttempts: 2,
    maxReconnectDelay: 6,
    probeInterval: 15,
    // 默认探活也返回 401：熔断测试里确认"不会自动恢复重连"；探活恢复测试单独覆盖 fetchImpl
    fetchImpl: async () => json({ message: 'invalid bot key' }, 401),
    ...over,
  });
  return { driver, sockets };
}

test('WS 重连：指数退避 + 超次数上限熔断，不再无限重连', async () => {
  const { driver, sockets } = makeDriver();
  driver.connect();
  assert.equal(sockets.length, 1);

  // 第 1 次断开 → 重连 1
  sockets[0].emit('close', 1006, '');
  assert.equal(driver.halted, false);
  await sleep(12);
  assert.equal(sockets.length, 2, '退避后重连第 1 次');

  // 第 2 次 → 重连 2
  sockets[1].emit('close', 1006, '');
  await sleep(16);
  assert.equal(sockets.length, 3, '重连第 2 次');

  // 第 3 次 → 超过上限 2 → 熔断，不再建连
  sockets[2].emit('close', 1006, '');
  assert.equal(driver.halted, true, '超过上限要熔断');
  await sleep(30);
  assert.equal(sockets.length, 3, '熔断后不得再重连');
  driver.close();
});

test('WS 重连：鉴权类关闭码（1008）直接熔断，不重试', async () => {
  const { driver, sockets } = makeDriver();
  driver.connect();
  sockets[0].emit('close', 1008, 'policy violation');
  assert.equal(driver.halted, true);
  await sleep(15);
  assert.equal(sockets.length, 1, '鉴权失败不重试');
  driver.close();
});

test('WS 重连：REST 401 触发熔断；探活恢复后自动重连', async () => {
  let meOk = false;
  const { driver, sockets } = makeDriver({
    fetchImpl: async (url) => {
      if (String(url).includes('/bot-api/me')) {
        return meOk ? json({ bot: { id: 1 } }) : json({ message: 'bot key invalid' }, 401);
      }
      return json({});
    },
  });
  driver.connect();
  // 401 响应 → _noteAuthFailure → 熔断
  await assert.rejects(() => driver.api('GET', '/bot-api/me'), /401/);
  assert.equal(driver.halted, true);
  await sleep(10);
  assert.equal(sockets.length, 1, '401 后不重连');
  // 换成有效 Key：探活成功 → 自动重连
  meOk = true;
  await sleep(45);
  assert.equal(driver.halted, false, '探活成功应解除熔断');
  assert.equal(sockets.length, 2, '探活成功应自动重连');
  driver.close();
});

test('限流退避：按连续限流次数指数增长并封顶', async () => {
  const bot = new XCAIBot({
    chatglmRefreshToken: 'R', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/phase0-backoff.json',
    fetchImpl: async () => json({}),
    logLevel: 'quiet',
    rateLimitCooldownMs: 1000, rateLimitMaxCooldownMs: 5000,
  });
  const s = bot.getSession('gBackoff');
  assert.equal(s._backoffCooldownMs(), 1000, '第 1 次 = 基础值');
  s._rlCount = 2; assert.equal(s._backoffCooldownMs(), 2000);
  s._rlCount = 3; assert.equal(s._backoffCooldownMs(), 4000);
  s._rlCount = 4; assert.equal(s._backoffCooldownMs(), 5000, '封顶');
  s._rlCount = 20; assert.equal(s._backoffCooldownMs(), 5000, '永远不超上限');
  s._rlCount = 3; s._resetRateLimitState();
  assert.equal(s._rlCount, 0);
  assert.equal(s._outageNotified, false);
});

test('限流提示：一次限流周期只发一条（不刷屏），恢复后下一周期可再提示', async () => {
  const bot = new XCAIBot({
    chatglmRefreshToken: 'R', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/phase0-notice.json',
    fetchImpl: async () => json({}), logLevel: 'quiet',
  });
  const sent = [];
  const driver = new DemoDriver();
  driver.sendMessage = async (cid, content) => sent.push(content);
  await bot.attachDriver(driver);

  const s = bot.getSession('gNotice');
  await s._notifyRateLimited();
  await s._notifyRateLimited();
  await s._notifyRateLimited();
  assert.equal(sent.length, 1, '同一断流周期只提示 1 次');
  assert.match(sent[0], /^⏳/);

  // 模拟主模型恢复后再次限流：新周期应能再提示一次
  s._resetRateLimitState();
  await s._notifyRateLimited();
  assert.equal(sent.length, 2, '恢复后新周期可再提示');
});

test('工具循环 lead 正文不排回声（修复回声堆积）+ 链上限只数最终回复', async () => {
  // 第一轮回复：正文 + 工具；工具结果后回 SILENCE；回声链不应被 lead 污染
  const replies = ['好的，我看看 :[>getTime', '【SILENCE】'];
  let n = 0;
  let streamIdx = 0;
  const bot = new XCAIBot({
    chatglmRefreshToken: 'R', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/phase0-echo.json',
    logLevel: 'quiet', batchMs: 0,
    fetchImpl: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname.includes('/user/refresh')) {
        n += 1;
        return json({ status: 0, message: 'success', result: { user_id: 'u', access_token: `A${n}`, refresh_token: `R${n + 1}`, is_guest: false } });
      }
      if (u.pathname.includes('/assistant/stream')) {
        const body = JSON.parse(init.body);
        const reply = replies[streamIdx] ?? '【SILENCE】';
        streamIdx += 1;
        const convId = body.conversation_id || 'c1';
        const enc = new TextEncoder();
        const frames = [
          { status: 'init', conversation_id: convId, parts: [{ id: 'h', status: 'init', content: [{ type: 'text', text: reply }] }] },
          { id: 'h', status: 'finish', conversation_id: convId, parts: [{ id: 'h', status: 'finish', content: [{ type: 'text', text: reply }] }] },
        ];
        return new Response(new ReadableStream({ start(c) {
          for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n'));
          c.close();
        } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return json({ status: 0, message: 'ok' });
    },
  });
  const sent = [];
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.sendMessage = async (cid, content) => sent.push(content);
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gE', sender_display_name: '小明', content: '@XCAI 现在几点' });

  const s = bot.sessions.get('gE');
  assert.equal(sent[0], '好的，我看看', 'lead 正文正常发出');
  const echoes = s.pending.filter((m) => m._echo);
  assert.equal(echoes.length, 0, 'lead 不应产生回声，SILENCE 结束本轮后 pending 里不应有回声堆积');
  assert.equal(s.chain.recent.length, 0, '未形成最终回复时链计数不增长');
});
