// 测试绝不允许写入生产的 .state/state.json。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatClient } from '../src/openai-compat.js';
import { XCAIBot } from '../src/bot.js';
import { DemoDriver } from '../src/drivers.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});

/** 假 chatglm fetch：/user/refresh 正常，/assistant/stream 返回 429 限流 */
function createRateLimitedGLMFetch() {
  let call = 0;
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      call += 1;
      return json({ status: 0, message: 'success', result: {
        user_id: 'u1', access_token: `ACCESS-${call}`, refresh_token: `REFRESH-${call + 1}`, is_guest: false,
      } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      return json({ code: '10061', message: '请求过于频繁，请稍后再试' }, 429);
    }
    return json({ status: 0, message: 'ok' });
  };
}

test('OpenAICompatClient：正常返回 choices[0].message.content，裸 Bearer 鉴权', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return json({ choices: [{ message: { role: 'assistant', content: '降级回复' } }] });
  };
  const c = new OpenAICompatClient({ apiKey: 'KEY1', base: 'https://api.deepseek.com', fetchImpl });
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '降级回复');
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer KEY1');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'deepseek-chat');
  assert.equal(body.stream, false);
  assert.equal(c.available, true);
  assert.equal(c.lastModelUsed, 'deepseek-chat');
});

test('OpenAICompatClient：<think> 思考块剥掉（deepseek-reasoner 同款行为）', async () => {
  const c = new OpenAICompatClient({
    apiKey: 'KEY1', base: 'https://api.deepseek.com',
    fetchImpl: async () => json({ choices: [{ message: { role: 'assistant', content: '<think>推理过程……</think>\n\n正文在这里' } }] }),
  });
  assert.equal(await c.chat([{ role: 'user', content: 'hi' }]), '正文在这里');
});

test('OpenAICompatClient：401 自动熔断 10 分钟，熔断期内直接拒绝', async () => {
  const c = new OpenAICompatClient({ apiKey: 'BAD', base: 'https://x', fetchImpl: async () => json({ error: { message: 'invalid api key' } }, 401) });
  await assert.rejects(() => c.chat([{ role: 'user', content: 'hi' }]), /鉴权失败/);
  assert.equal(c.available, false, '401 后要熔断');
  await assert.rejects(() => c.chat([{ role: 'user', content: 'hi' }]), /熔断/);
});

test('OpenAICompatClient：多模型接力（429 换下一个）', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    if (body.model === 'deepseek-chat') return json({ message: 'rate limited' }, 429);
    return json({ choices: [{ message: { role: 'assistant', content: '接上了' } }] });
  };
  const c = new OpenAICompatClient({ apiKey: 'K', base: 'https://x', models: ['deepseek-chat', 'ep-doubao-1'], fetchImpl });
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '接上了');
  assert.deepEqual(calls, ['deepseek-chat', 'ep-doubao-1']);
  assert.equal(c.lastModelUsed, 'ep-doubao-1');
});

test('OpenAICompatClient：未配置就不可用', async () => {
  const noKey = new OpenAICompatClient({ base: 'https://x', fetchImpl: async () => json({}) });
  assert.equal(noKey.available, false);
  await assert.rejects(() => noKey.chat([]), /XCAI_FALLBACK_KEY/);
  const noBase = new OpenAICompatClient({ apiKey: 'K', fetchImpl: async () => json({}) });
  assert.equal(noBase.available, false);
});

test('限流降级：主模型 429 → 备用通道顶一轮，回复正常发出，且记了降级补记', async () => {
  const bgCalls = [];
  const bgFetch = async (url, init = {}) => {
    bgCalls.push({ url, body: JSON.parse(init.body) });
    return json({ choices: [{ message: { role: 'assistant', content: '（备用模型回复）我在的' } }] });
  };
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-fallback.json',
    fetchImpl: createRateLimitedGLMFetch(),
    logLevel: 'quiet', batchMs: 0,
    fallbackBase: 'https://api.deepseek.com', fallbackKey: 'DSKEY', fallbackModels: ['deepseek-chat'],
    fallbackProvider: 'openai',
  });
  bot.fallback._fetch = bgFetch;

  const sent = [];
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', {
    id: '1', conversation_id: 'g1', sender_display_name: '小明', content: '@XCAI 你在吗',
  });

  // 1) 群里收到的是降级回复，不是"卡了一下"的限流提示（无缝降级）
  assert.deepEqual(sent, ['（备用模型回复）我在的']);
  // 2) 降级请求带了上下文：system 是完整设定，user 里有规则提醒和当前消息
  assert.ok(bgCalls.length >= 1, '主轮 + 回声轮各一次降级');
  assert.match(bgCalls[0].body.messages[0].content, /你叫 XCAI/);
  assert.match(bgCalls[0].body.messages[1].content, /规则提醒/);
  assert.match(bgCalls[0].body.messages[1].content, /你在吗/);
  // 3) 记了降级补记，下一轮正常请求（恢复后）会带上
  const session = bot.sessions.get('g1');
  assert.ok(session.backend.fallbackLog.length >= 1);
});

test('限流降级：降级也失败 → 抛回原错误，走冷却流程（消息不丢）', async () => {
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-fallback-2.json',
    fetchImpl: createRateLimitedGLMFetch(),
    logLevel: 'quiet', batchMs: 0, rateLimitCooldownMs: 50,
    fallbackBase: 'https://api.deepseek.com', fallbackKey: 'DSKEY',
    fallbackProvider: 'openai',
  });
  // 降级通道自己也在限流
  bot.fallback._fetch = async () => json({ message: 'rate limited' }, 429);

  const sent = [];
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', {
    id: '1', conversation_id: 'g2', sender_display_name: '小明', content: '@XCAI 你在吗',
  });

  // 没有降级回复；群里说了限流提示（真人消息在队列 → 要喊一声）；消息收回队列等待补喂
  assert.equal(sent.filter((t) => t.includes('（备用模型回复）')).length, 0);
  assert.ok(sent.some((t) => t.startsWith('⏳')), '要有 ⏳ 限流提示');
  assert.equal(bot.sessions.get('g2').pending.length, 1, '消息已收回队列');
  assert.ok(bot.sessions.get('g2')._rateLimitedUntil > Date.now() - 1000, '进入冷却');
});

test('降级补记：恢复后的下一轮上下文带 <降级补记>，且只带一次', async () => {
  const { fetchImpl, streams } = createNormalGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-fallback-3.json',
    fetchImpl, logLevel: 'quiet', batchMs: 0,
    fallbackBase: 'https://api.deepseek.com', fallbackKey: 'DSKEY',
    fallbackProvider: 'openai',
  });
  bot.fallback._fetch = async () => json({ choices: [{ message: { role: 'assistant', content: '备用答的' } }] });

  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'g3', sender_display_name: '小明', content: '@XCAI 一' });
  // 模拟第一轮后发生过一次降级（直接记一笔，等同 _ask 降级路径的 noteFallbackExchange）
  bot.sessions.get('g3').backend.noteFallbackExchange('小明：@XCAI 一', '备用答的');
  await bot.handleEvent('message.created', { id: '2', conversation_id: 'g3', sender_display_name: '小明', content: '@XCAI 二' });

  const texts = streams.map((s) => s.messages[0].content[0].text);
  // 找到带第二条消息（'二'）的那次提交：它必须带 <降级补记>，且补记只出现一次
  const withSecond = texts.filter((t) => t.includes('@XCAI 二'));
  assert.ok(withSecond.length >= 1, '第二条消息要有提交');
  assert.match(withSecond[0], /降级补记/, '第二轮要带上降级期间的问答');
  assert.match(withSecond[0], /备用答的/);
  assert.equal(texts.filter((t) => t.includes('降级补记')).length, 1, '补记只发一次');
});

/** 正常的 chatglm 假 fetch（第 1、2 轮返回正常回复，第 3 轮起 SILENCE；streams 记录请求体） */
function createNormalGLMFetch() {
  let call = 0;
  const streams = [];
  return {
    streams,
    fetchImpl: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname.includes('/user/refresh')) {
        call += 1;
        return json({ status: 0, message: 'success', result: {
          user_id: 'u1', access_token: `ACCESS-${call}`, refresh_token: `REFRESH-${call + 1}`, is_guest: false,
        } });
      }
      if (u.pathname.includes('/assistant/stream')) {
        const body = JSON.parse(init.body);
        streams.push(body);
        const convId = body.conversation_id || 'glm-conv-1';
        const reply = streams.length <= 2 ? `正常回复${streams.length}` : '【SILENCE】';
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
    },
  };
}

test('降级特别指令：主轮强制回应（不输出 SILENCE），回声轮保留 SILENCE 规则', async () => {
  const { fetchImpl } = createNormalGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state',
    stateFile: 'test/.state/bot-fallback-4.json',
    fetchImpl, logLevel: 'quiet', batchMs: 0,
    fallbackBase: 'https://api.deepseek.com', fallbackKey: 'DSKEY',
    fallbackProvider: 'openai',
  });
  bot.fallback._fetch = async () => json({ choices: [{ message: { role: 'assistant', content: '（备用模型回复）在呢' } }] });
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '测试群';
  await bot.attachDriver(driver);
  const backend = bot.getSession('gF').backend;

  // 主轮（skipWorldUpdate=false）→ 特别指令必须在
  const primary = backend.composeFallbackMessages('小明：冰冰冰！禁言酷可mc', { history: [], allowSilence: false });
  const primaryUser = primary.at(-1).content;
  assert.match(primaryUser, /备用通道特别指令/);
  assert.match(primaryUser, /不许输出【SILENCE】/);
  // 回声轮（allowSilence=true）→ 不要特别指令，SILENCE 规则保留
  const echo = backend.composeFallbackMessages('XCAI：在呢', { history: [], allowSilence: true });
  const echoUser = echo.at(-1).content;
  assert.doesNotMatch(echoUser, /备用通道特别指令/);
  assert.match(echoUser, /规则提醒/);
});
