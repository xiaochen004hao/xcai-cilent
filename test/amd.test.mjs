// AMD GPU Cloud 通道测试（DeepSeek-V4.1-Flash 默认主模型 + GLM-5.3-Flash 自动降级）
// 测试绝不允许写入生产的 .state/state.json（状态全部落到 test/.state）
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { OpenAICompatClient, ApiError, buildImageContentParts, attachImagesToMessages, extractApiErrorDetail } from '../src/openai-compat.js';
import { AmdBackend, createBackend, normalizeMainProvider, reasoningParamsForModel } from '../src/ai.js';
import { ApiLimiter } from '../src/api-limiter.js';
import { XCAIBot } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';
import {
  AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL, AMD_FALLBACK_CHAIN, AMD_DEFAULT_BASE, AMD_CATALOG,
  normalizeProviderId, isAutoFallbackProvider, providerSupportsVision, providerHasBuiltinNetworking,
} from '../src/providers.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const okCompletion = (content, extra = {}) => json({
  choices: [{ message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  ...extra,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.messages = [];
    this.members = [];
    this.handler = null;
  }
  onEvent(fn) { this.handler = fn; }
  async sendMessage(cid, content) { this.sent.push({ cid, content }); return { id: this.sent.length }; }
  async getMessages() { return this.messages; }
  async getMembers() { return this.members; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3, avatarUrl: 'https://img.test/group.png' }; }
  async getOnlineUsers() { return '[]'; }
}

// ------------------------------------------------------------------ 思考档位映射
test('reasoningParamsForModel：DeepSeek-V4.1-Flash fast 不传 / deep=high / max=max', () => {
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'fast'), {});
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'deep'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'max'), { reasoning_effort: 'max' });
  // 未知档位按 fast 处理
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'bogus'), {});
});

test('reasoningParamsForModel：GLM-5.3-Flash fast=low / deep=high / max=max；其它模型 fast 不传', () => {
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'fast'), { reasoning_effort: 'low' });
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'deep'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'max'), { reasoning_effort: 'max' });
  assert.deepEqual(reasoningParamsForModel('some-model', 'fast'), {});
  assert.deepEqual(reasoningParamsForModel('some-model', 'deep'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsForModel('some-model', 'max'), { reasoning_effort: 'max' });
});

test('提供方注册表：只有 amd 允许自动降级；旧 zai/hy4 别名只映射到 amd', () => {
  assert.equal(isAutoFallbackProvider('amd'), true);
  assert.equal(isAutoFallbackProvider('chatglm'), false);
  assert.equal(isAutoFallbackProvider('qianwen-web'), false);
  assert.equal(isAutoFallbackProvider('yuanbao-web'), false);
  assert.equal(providerSupportsVision('amd'), true);
  assert.equal(providerHasBuiltinNetworking('amd'), false);
  assert.equal(providerHasBuiltinNetworking('chatglm'), true);
  for (const x of ['amd', 'AMD', 'hy4', 'Hy4-flash', 'zai', 'z.ai', 'Z-AI', 'zai-api', 'radeon', 'amd-cloud']) {
    assert.equal(normalizeProviderId(x), 'amd', `${x} → amd`);
    assert.equal(normalizeMainProvider(x), 'amd', `${x} → amd`);
  }
  assert.equal(AMD_DEFAULT_MODEL, 'GLM-5.3-Flash');
  assert.equal(AMD_FALLBACK_MODEL, 'DeepSeek-V4.1-Flash');
  assert.deepEqual(AMD_FALLBACK_CHAIN, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.deepEqual(AMD_CATALOG, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.equal(AMD_DEFAULT_BASE, 'https://developer.amd.com.cn/radeon/api/v1');
});

// ------------------------------------------------------------------ 图片内容
test('buildImageContentParts / attachImagesToMessages：data URL 内联到最后一条 user；无图或非视觉返回 null / 追加提示', () => {
  const png = Buffer.from('iVBORw0KGgo=', 'base64');
  assert.equal(buildImageContentParts('看这张', [], { vision: true }), null);
  assert.equal(buildImageContentParts('看这张', [{ buffer: png, mime: 'image/png' }], { vision: false }), null);
  const parts = buildImageContentParts('这图什么颜色', [{ buffer: png, mime: 'image/png' }], { vision: true });
  assert.equal(parts[0].type, 'image_url');
  assert.match(parts[0].image_url.url, /^data:image\/png;base64,/);
  assert.deepEqual(parts[1], { type: 'text', text: '这图什么颜色' });

  const msgs = [
    { role: 'system', content: '设定' },
    { role: 'user', content: '历史' },
    { role: 'assistant', content: '答' },
    { role: 'user', content: '[图片: https://x/a.png] 这图什么颜色' },
  ];
  const out = attachImagesToMessages(msgs, [{ buffer: png, mime: 'image/png' }], { vision: true });
  assert.equal(out.length, 4);
  assert.equal(out[0].content, '设定', '前面消息不动');
  const last = out[3];
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content[0].type, 'image_url');
  assert.equal(last.content[1].type, 'text');
  assert.doesNotMatch(last.content[1].text, /https:\/\/x\/a\.png/, '文本里不重复 URL');
  // 已经是多模态 content 的不重复挂
  assert.equal(attachImagesToMessages(out, [{ buffer: png, mime: 'image/png' }], { vision: true }), out);
  // 看不了图的模型：不挂图，改成诚实提示
  const noVision = attachImagesToMessages(msgs, [{ buffer: png, mime: 'image/png' }], { vision: false });
  assert.equal(typeof noVision[3].content, 'string');
  assert.match(noVision[3].content, /看不了图/);
});

test('extractApiErrorDetail：解析 AMD 错误格式 {detail:{error:{message,type,code}}}', () => {
  const raw = JSON.stringify({ detail: { error: { message: 'Rate limit exceeded, retry in 20 seconds', type: 'rate_limit_error', code: '429' } } });
  const detail = extractApiErrorDetail(raw);
  assert.match(detail, /Rate limit exceeded/);
  assert.match(detail, /rate_limit_error/);
});

// ------------------------------------------------------------------ OpenAICompatClient（AMD）
test('OpenAICompatClient：默认 base=AMD 官方地址，GLM fast=low；DeepSeek fast 不传 reasoning 参数，裸 Bearer 鉴权', async () => {
  const calls = [];
  const c = new OpenAICompatClient({
    apiKey: 'AMD-KEY', models: [AMD_DEFAULT_MODEL],
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return okCompletion('正文');
    },
  });
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '正文');
  assert.equal(calls[0].url, 'https://developer.amd.com.cn/radeon/api/v1/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer AMD-KEY');
  assert.equal(calls[0].body.model, 'GLM-5.3-Flash', '默认模型改为 GLM-5.3-Flash');
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.reasoning_effort, 'low', 'GLM-5.3-Flash fast=low');
  assert.equal('thinking' in calls[0].body, false, '不再发送旧版 thinking.type');
  assert.equal(c.lastModelUsed, 'GLM-5.3-Flash');
  assert.equal(c.lastUsage.totalTokens, 15);
  // DeepSeek-V4.1-Flash 的 fast 档不传 reasoning_effort
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'DeepSeek-V4.1-Flash', thinking: 'fast' });
  assert.equal(calls[1].body.model, 'DeepSeek-V4.1-Flash');
  assert.equal('reasoning_effort' in calls[1].body, false, 'DeepSeek fast 不传 reasoning_effort');
});

test('OpenAICompatClient：deep / max 与 GLM-5.3-Flash / DeepSeek / Hy4.1-flash 的 reasoning_effort 映射正确', async () => {
  const bodies = [];
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL],
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return okCompletion('ok'); },
  });
  await c.chat([{ role: 'user', content: 'hi' }], { thinking: 'deep' });
  assert.equal(bodies[0].model, 'GLM-5.3-Flash');
  assert.equal(bodies[0].reasoning_effort, 'high');
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'DeepSeek-V4.1-Flash', thinking: 'max' });
  assert.equal(bodies[1].model, 'DeepSeek-V4.1-Flash');
  assert.equal(bodies[1].reasoning_effort, 'max');
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'GLM-5.3-Flash', thinking: 'fast' });
  assert.equal(bodies[2].model, 'GLM-5.3-Flash');
  assert.equal(bodies[2].reasoning_effort, 'low');
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'GLM-5.3-Flash', thinking: 'deep' });
  assert.equal(bodies[3].reasoning_effort, 'high');
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'Hy4.1-flash', thinking: 'fast' });
  assert.equal(bodies[4].model, 'Hy4.1-flash');
  assert.equal('reasoning_effort' in bodies[4], false, 'Hy4.1-flash fast 不传 reasoning_effort');
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'Hy4.1-flash', thinking: 'deep' });
  assert.equal(bodies[5].reasoning_effort, 'high');
  // reasoningEffort 显式覆盖
  await c.chat([{ role: 'user', content: 'hi' }], { model: 'GLM-5.3-Flash', reasoningEffort: 'max' });
  assert.equal(bodies[6].reasoning_effort, 'max');
});

test('OpenAICompatClient：<think> 思考块剥离；思考占满预算时去掉 reasoning 重试一次', async () => {
  const c1 = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    fetchImpl: async () => okCompletion('<think>推理……</think>\n\n正文在这里'),
  });
  assert.equal(await c1.chat([{ role: 'user', content: 'hi' }]), '正文在这里');

  const seen = [];
  const c2 = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body);
      if (body.reasoning_effort) {
        return json({ choices: [{ message: { role: 'assistant', content: '', reasoning_content: '想太多' }, finish_reason: 'length' }] });
      }
      return okCompletion('正文');
    },
  });
  const out = await c2.chat([{ role: 'user', content: 'hi' }], { thinking: 'max' });
  assert.equal(out, '正文');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].reasoning_effort, 'max');
  assert.equal('reasoning_effort' in seen[1], false, '第二次去掉 reasoning 参数');
});

test('OpenAICompatClient：401 自动熔断 10 分钟，熔断期内直接拒绝', async () => {
  const c = new OpenAICompatClient({
    apiKey: 'BAD', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    fetchImpl: async () => json({ detail: { error: { message: 'invalid api key', code: '401' } } }, 401),
  });
  await assert.rejects(() => c.chat([{ role: 'user', content: 'hi' }]), /鉴权失败/);
  assert.equal(c.available, false, '401 后要熔断');
  await assert.rejects(() => c.chat([{ role: 'user', content: 'hi' }]), /熔断/);
});

test('OpenAICompatClient：多模型接力（429 换下一个），记录 lastModelUsed', async () => {
  const calls = [];
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL],
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (body.model === AMD_DEFAULT_MODEL) {
        return json({ detail: { error: { message: 'Too many requests, retry in 0 seconds' } } }, 429);
      }
      return okCompletion('接上了');
    },
  });
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '接上了');
  assert.deepEqual(calls, [AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL]);
  assert.equal(c.lastModelUsed, AMD_FALLBACK_MODEL);
});

test('OpenAICompatClient：429 暂停共享限流器并按 retry-after 退避重试（带抖动）', async () => {
  const limiter = new ApiLimiter({ key: 'amd', minIntervalMs: 0, maxRetries: 2 });
  let n = 0;
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    limiter, maxRetries: 1, maxRateLimitWaitMs: 5000,
    sleep: async () => {},
    fetchImpl: async () => {
      n += 1;
      if (n === 1) {
        return json({ detail: { error: { message: 'concurrency limit reached, retry in 1 seconds' } } }, 429);
      }
      return okCompletion('重试成功');
    },
  });
  // 避免真的等 1s：把 limiter 的时钟与 sleep 换成假实现
  let fakeNow = 1000000;
  limiter._now = () => fakeNow;
  limiter._sleep = async (ms) => { fakeNow += ms; };
  c._now = () => fakeNow;
  c._sleep = async (ms) => { fakeNow += ms; };
  const out = await c.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(out, '重试成功');
  assert.equal(n, 2);
  assert.equal(c.lastAttempts, 2);
  // 429 时暂停过共享通道（暂停时间 > 0，且记录了限流次数）
  const snap = limiter.snapshot();
  assert.ok(snap.totalRateLimited >= 1);
  assert.ok(limiter.pausedUntil > 0);
});

test('OpenAICompatClient：429 等待时间超过上限时不再本地干等，抛出带 retryAfterMs 的错误', async () => {
  const limiter = new ApiLimiter({ key: 'amd', minIntervalMs: 0 });
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    limiter, maxRetries: 2, maxRateLimitWaitMs: 1000, sleep: async () => {},
    fetchImpl: async () => json({ detail: { error: { message: 'retry in 30 seconds' } } }, 429),
  });
  await assert.rejects(
    () => c.chat([{ role: 'user', content: 'hi' }]),
    (e) => e instanceof ApiError && e.code === 'rate_limit' && e.retryAfterMs === 30000,
  );
  assert.ok(limiter.pauseRemainingMs() > 0, '共享通道已暂停');
});

test('OpenAICompatClient：5xx 退避重试，最终失败抛错', async () => {
  let n = 0;
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    maxRetries: 2, retryBaseMs: 0, sleep: async () => {},
    fetchImpl: async () => {
      n += 1;
      if (n < 3) return json({ detail: 'bad gateway' }, 502);
      return okCompletion('恢复了');
    },
  });
  assert.equal(await c.chat([{ role: 'user', content: 'hi' }]), '恢复了');
  assert.equal(n, 3);

  const bad = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    maxRetries: 1, retryBaseMs: 0, sleep: async () => {},
    fetchImpl: async () => json({}, 503),
  });
  await assert.rejects(() => bad.chat([{ role: 'user', content: 'hi' }]), /HTTP 503/);
});

test('OpenAICompatClient：未配置就不可用，错误提示指到 XCAI_AMD_API_KEY', async () => {
  const noKey = new OpenAICompatClient({ base: 'https://amd.test/v1', fetchImpl: async () => json({}) });
  assert.equal(noKey.available, false);
  await assert.rejects(() => noKey.chat([]), /XCAI_AMD_API_KEY/);
  const ok = new OpenAICompatClient({ apiKey: 'K', fetchImpl: async () => json({}) });
  assert.equal(ok.base, AMD_DEFAULT_BASE);
  assert.equal(ok.available, true);
});

test('OpenAICompatClient：带 images 时自动把图片内联到最后一条 user 消息', async () => {
  const seen = [];
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL],
    fetchImpl: async (_url, init) => { seen.push(JSON.parse(init.body)); return okCompletion('红色'); },
  });
  const png = Buffer.from('iVBORw0KGgo=', 'base64');
  const out = await c.chat(
    [{ role: 'system', content: '设定' }, { role: 'user', content: '这图什么颜色' }],
    { images: [{ buffer: png, mime: 'image/png' }] },
  );
  assert.equal(out, '红色');
  const last = seen[0].messages[1];
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content[0].type, 'image_url');
  assert.match(last.content[0].image_url.url, /^data:image\/png;base64,/);
});

// ------------------------------------------------------------------ AmdBackend
test('createBackend / normalizeMainProvider：默认返回 AmdBackend（GLM-5.3-Flash），旧 hy4 别名同样走 AMD', () => {
  const b = createBackend({ amdApiKey: 'K', thinking: 'fast' }, () => {});
  assert.ok(b instanceof AmdBackend);
  assert.equal(b.provider, 'amd');
  assert.equal(b.model, 'GLM-5.3-Flash');
  assert.equal(b.capabilities.vision, true);
  assert.equal(b.capabilities.builtinNetworking, false);
  const legacy = createBackend({ mainProvider: 'hy4', amdApiKey: 'K', thinking: 'fast' }, () => {});
  assert.ok(legacy instanceof AmdBackend);
  assert.equal(legacy.provider, 'amd');
});

test('AmdBackend：首轮 system 设定 + 历史，第二轮带上一轮 user/assistant（多轮上下文），dialog 可落盘', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return okCompletion(`回复${bodies.length}`);
  };
  const backend = createBackend({
    amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    thinking: 'fast', fetchImpl,
  }, () => {});
  await backend.initialize('你是 XCAI 的完整设定');
  backend.setHistoryFromMessages([
    { sender_display_name: '小明', content: '早上好' },
    { sender_display_name: '小红', content: '吃了吗' },
  ]);
  const r1 = await backend.ask('#1 小明：在吗');
  assert.equal(r1, '回复1');
  assert.equal(bodies[0].url, 'https://amd.test/v1/chat/completions');
  const b1 = bodies[0].body;
  assert.equal(b1.model, 'DeepSeek-V4.1-Flash');
  assert.equal(b1.stream, false);
  assert.equal('reasoning_effort' in b1 || 'reasoning_effort' in bodies[0], false);
  assert.equal(b1.messages[0].role, 'system');
  assert.match(b1.messages[0].content, /你是 XCAI 的完整设定/);
  const u1 = b1.messages[1].content;
  assert.match(u1, /<群聊记录>/);
  assert.match(u1, /小明：早上好/);
  assert.match(u1, /<规则提醒>/);
  assert.match(u1, /<当前消息>/);
  assert.match(u1, /在吗/);
  assert.doesNotMatch(u1, /自带联网/, 'AMD 无内置联网，规则里不能声称自带联网');

  const r2 = await backend.ask('#2 小明：今天星期几');
  assert.equal(r2, '回复2');
  const msgs2 = bodies[1].body.messages;
  assert.equal(msgs2.length, 4, 'system + (第一轮 user, assistant) + 第二轮 user');
  assert.equal(msgs2[1].role, 'user');
  assert.equal(msgs2[2].role, 'assistant');
  assert.equal(msgs2[2].content, '回复1');
  assert.match(msgs2[3].content, /今天星期几/);
  assert.doesNotMatch(msgs2[3].content, /<群聊记录>/, '历史只在首轮注入一次');

  const dialog = backend.exportDialog();
  assert.equal(dialog.length, 4);
  assert.ok(dialog.every((m) => typeof m.content === 'string'), '落盘 dialog 只存纯文本');
});

test('AmdBackend：deep 档位请求带 reasoning_effort=high；失败回滚首轮状态', async () => {
  let fail = true;
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (fail) return json({ detail: { error: { message: 'overloaded' } } }, 500);
    return okCompletion('恢复了');
  };
  const backend = createBackend({
    amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    thinking: 'deep', amdMaxRetries: 0, fetchImpl,
  }, () => {});
  await backend.initialize('设定');
  await assert.rejects(() => backend.ask('#1 小明：在吗'), /HTTP 500/);
  assert.equal(backend.firstTurn, true, '失败后首轮状态要回滚，下轮仍注入完整设定');
  assert.equal(backend.dialog.length, 0);
  fail = false;
  const out = await backend.ask('#1 小明：在吗');
  assert.equal(out, '恢复了');
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(bodies[1].reasoning_effort, 'high');
  assert.match(bodies[1].messages[1].content, /<规则提醒>/);
  assert.equal(backend.dialog.length, 2);
});

test('AmdBackend：视觉图片以 image_url data URL 内联，dialog 里只留纯文本', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return okCompletion('红色');
  };
  const backend = createBackend({
    amdApiKey: 'K', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    thinking: 'deep', fetchImpl,
  }, () => {});
  await backend.initialize('设定文本');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const out = await backend.ask('#1 小明：[图片: https://x/a.png] 这图什么颜色', { images: [{ buffer: png, mime: 'image/png', name: 'a.png' }] });
  assert.equal(out, '红色');
  const b = bodies[0].body;
  assert.equal(b.model, 'DeepSeek-V4.1-Flash');
  assert.equal(b.reasoning_effort, 'high');
  const last = b.messages[b.messages.length - 1];
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content[0].type, 'image_url');
  assert.match(last.content[0].image_url.url, /^data:image\/png;base64,/);
  assert.equal(last.content[1].type, 'text');
  assert.equal('thinking' in b, false, '不再发送旧版 thinking 参数');
  assert.equal('reasoning_effort' in b, true);
  const dialog = backend.exportDialog();
  assert.equal(dialog.length, 2);
  assert.equal(typeof dialog[0].content, 'string');
  assert.ok(!dialog[0].content.includes('base64'));
});

// ------------------------------------------------------------------ 配置
test('配置：XCAI_AMD_* 进入 config，默认 GLM-5.3-Flash + 降级链 DeepSeek-V4.1-Flash → Hy4.1-flash + thinking=fast', async () => {
  const { loadConfig } = await import('../src/config.js');
  const saved = {};
  const keys = ['XCAI_AMD_API_KEY', 'XCAI_AMD_BASE', 'XCAI_MODEL', 'XCAI_MAIN_PROVIDER', 'XCAI_THINKING', 'XCAI_AMD_FALLBACK_MODELS', 'XCAI_AMD_CONCURRENCY', 'XCAI_AMD_MIN_INTERVAL_MS', 'XCAI_AMD_MAX_RETRIES', 'XCAI_AMD_TIMEOUT', 'HY4_API_KEY', 'XCAI_HY4_BASE'];
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    const c = loadConfig();
    assert.equal(c.mainProvider, 'amd');
    assert.equal(c.model, 'GLM-5.3-Flash');
    assert.equal(c.thinking, 'fast');
    assert.deepEqual(c.amdFallbackModels, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
    assert.equal(c.amdBase, 'https://developer.amd.com.cn/radeon/api/v1');
    assert.equal(c.amdConcurrency, 1);
    assert.equal(c.amdMinIntervalMs, 800);
    assert.equal(c.amdMaxRetries, 2);
    assert.equal(c.amdTimeout, 120000);
    assert.equal(c.chatglmNetworking, true);
    assert.equal(c.isNetworking, true);
    // 旧变量 HY4_API_KEY / XCAI_HY4_BASE 仍只读兼容
    process.env.HY4_API_KEY = 'LEGACY-KEY';
    process.env.XCAI_HY4_BASE = 'https://legacy.amd.test/v1';
    const legacy = loadConfig();
    assert.equal(legacy.amdApiKey, 'LEGACY-KEY');
    assert.equal(legacy.amdBase, 'https://legacy.amd.test/v1');
    delete process.env.HY4_API_KEY; delete process.env.XCAI_HY4_BASE;
    // XCAI_AMD_* 优先
    process.env.XCAI_AMD_API_KEY = 'AMD-KEY';
    process.env.XCAI_AMD_FALLBACK_MODELS = 'GLM-5.3-Flash, DeepSeek-V4.1-Flash';
    process.env.XCAI_THINKING = 'deep';
    const c2 = loadConfig();
    assert.equal(c2.amdApiKey, 'AMD-KEY');
    assert.deepEqual(c2.amdFallbackModels, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash']);
    assert.equal(c2.thinking, 'deep');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});

// ------------------------------------------------------------------ 群聊模型来回切换
test('群聊模型来回切换：千问 ↔ AMD 两个模型，各平台会话上下文都能正确续接，不新开会话', async () => {
  const dir = `test/.state/switch-amd-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const amdBodies = [];
  const qianwenBodies = [];
  const amdFetch = async (_url, init = {}) => {
    amdBodies.push(JSON.parse(init.body));
    return okCompletion(`AMD答${amdBodies.length}`);
  };
  const qianwenFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    qianwenBodies.push({ url, body });
    const frames = [
      `data: ${JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/text', content: `千问答${qianwenBodies.length}` }] } })}`,
      'data: [DONE]',
    ].join('\n') + '\n';
    return new Response(frames, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    thinking: 'fast', amdConcurrency: 1, amdMinIntervalMs: 0,
    persistCredentials: false, storageDir: 'test/.state', stateFile, logLevel: 'quiet', batchMs: 0,
    qianwenCookie: 'c=1', qianwenUserId: 'u1', qianwenDeviceId: 'd1',
  });
  bot.driver = new FakeDriver();
  await bot.attachDriver(bot.driver);
  bot.qianwenClient._fetch = qianwenFetch; bot.qianwenClient.fetchImpl = qianwenFetch;
  const ask = async (cid, message) => {
    const s = bot.getSession(cid);
    if (s.backend.provider === 'amd') s.backend.client._fetch = amdFetch;
    if (!s.initialized) await s._ensureInitialized();
    return s.backend.ask(message);
  };
  // 1) 默认 AMD DeepSeek
  let r = await ask('gSwitch', '第一句');
  assert.equal(r, 'AMD答1');
  assert.equal(amdBodies[0].model, 'DeepSeek-V4.1-Flash');
  await bot.saveState();
  // 2) 切到千问
  await bot.setGroupSettings('gSwitch', { provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model' });
  assert.equal(bot.resolveGroupConfig('gSwitch').provider, 'qianwen-web');
  r = await ask('gSwitch', '第二句');
  assert.equal(r, '千问答1');
  assert.equal(qianwenBodies[0].body.scene_param, 'first_turn');
  const qwenSession = qianwenBodies[0].body.session_id;
  await bot.saveState();
  // 3) 切到 AMD GLM-5.3-Flash（同一提供方不同模型 → 独立槽位）
  await bot.setGroupSettings('gSwitch', { provider: 'amd', model: 'GLM-5.3-Flash' });
  r = await ask('gSwitch', '第三句');
  assert.equal(r, 'AMD答2');
  assert.equal(amdBodies[1].model, 'GLM-5.3-Flash');
  assert.equal(amdBodies[1].messages.length, 2, '新模型槽位首次对话：system + 当前 user');
  await bot.saveState();
  // 4) 切回 DeepSeek：应恢复 AMD 的 dialog（含第一轮问答）
  await bot.setGroupSettings('gSwitch', { provider: 'amd', model: 'DeepSeek-V4.1-Flash' });
  const sDs = bot.getSession('gSwitch');
  assert.equal(sDs.backend.provider, 'amd');
  assert.equal(sDs.backend.model, 'DeepSeek-V4.1-Flash');
  assert.equal(sDs.backend.dialog.length, 2, '切回 DeepSeek 由 state.platformSessions 恢复 1 对问答');
  sDs.backend.client._fetch = amdFetch;
  if (!sDs.initialized) await sDs._ensureInitialized();
  r = await sDs.backend.ask('第四句');
  assert.equal(r, 'AMD答3');
  assert.equal(amdBodies[2].messages.length, 4, '续接请求应带上一轮 user+assistant');
  assert.match(amdBodies[2].messages[1].content, /第一句/);
  assert.equal(amdBodies[2].messages[2].content, 'AMD答1');
  await bot.saveState();
  // 5) 切回千问：应续接原 qianwen session_id，而不是新建
  await bot.setGroupSettings('gSwitch', { provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model' });
  const sQ = bot.getSession('gSwitch');
  assert.equal(sQ.backend.provider, 'qianwen-web');
  assert.equal(sQ.backend.qianwenSessionId, qwenSession, '切回千问应复用之前的 session_id');
  sQ.backend.qianwenClient.fetchImpl = qianwenFetch;
  if (!sQ.initialized) await sQ._ensureInitialized();
  r = await sQ.backend.ask('第五句');
  assert.equal(r, '千问答2');
  assert.equal(qianwenBodies[1].body.session_id, qwenSession, '千问续问沿用同一 session_id');
  assert.equal(qianwenBodies[1].body.scene_param, 'continue_chat');
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ Bot 主通道 AMD 端到端
test('Bot 主通道 AMD：默认 DeepSeek 回复、用量与观测数据入库、state 为 schemaVersion 2', async () => {
  const dir = `test/.state/amd-main-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const calls = [];
  const amdFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (calls.length === 1) return okCompletion('在的，怎么了');
    return okCompletion('【SILENCE】');
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    amdFallbackModels: ['GLM-5.3-Flash'], thinking: 'fast', amdConcurrency: 1, amdMinIntervalMs: 800,
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: amdFetch,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  assert.equal(bot.mainProvider, 'amd');
  assert.ok(bot.fallback, '配了 AMD Key 自动构建降级通道');
  assert.deepEqual(bot.fallback.models, ['GLM-5.3-Flash', 'Hy4.1-flash']);
  assert.notEqual(bot.fallback.limiter, null);
  assert.equal(bot.fallback.limiter, bot.amdLimiter, '主模型与降级共享同一限流器');

  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gAmd', sender_id: 5, sender_display_name: '小明', content: '@XCAI 在吗' });
  assert.ok(calls.length >= 1, '主轮至少一次请求（回声轮会再请求一次）');
  assert.equal(calls[0].url, 'https://amd.test/v1/chat/completions');
  assert.equal(calls[0].body.model, 'DeepSeek-V4.1-Flash');
  assert.equal('reasoning_effort' in calls[0].body, false);
  assert.ok(driver.sent.some((x) => x.content.includes('在的，怎么了')));
  const s = bot.sessions.get('gAmd');
  assert.equal(s.lastProvider, 'amd');
  assert.equal(s.lastModelUsed, 'DeepSeek-V4.1-Flash');
  assert.ok(s.tokens.total >= 15, 'token 用量累加');
  const stats = bot.getModelStats()['amd|DeepSeek-V4.1-Flash'];
  assert.ok(stats && stats.ok >= 1 && stats.avgLatencyMs >= 0);
  assert.ok(stats.totalTokens >= 15);
  assert.ok(bot.getEvents().some((e) => e.type === 'model.ok'));
  const rt = bot.getSessionRuntime(s);
  assert.equal(rt.lastProvider, 'amd');
  assert.ok(rt.tokens.total >= 15);
  assert.equal(rt.lastFallback, false);
  // 群资料（真实群名/头像）被缓存
  assert.equal(bot.groups.get('gAmd').title, '测试群');
  assert.equal(bot.groups.get('gAmd').avatarUrl, 'https://img.test/group.png');

  await bot.saveState();
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.sessions.gAmd.aiProvider, 'amd');
  assert.equal(saved.sessions.gAmd.aiModel, 'DeepSeek-V4.1-Flash');
  assert.ok(Array.isArray(saved.sessions.gAmd.platformSessions['amd|DeepSeek-V4.1-Flash'].dialog));
  await rm(dir, { recursive: true, force: true });
});

test('Bot 主通道 AMD 限流 429 → 用同一 Key 的 GLM-5.3-Flash 自动降级顶一轮（图片也带上）', async () => {
  const dir = `test/.state/amd-fb-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const calls = [];
  const amdFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (body.model === 'DeepSeek-V4.1-Flash') {
      return json({ detail: { error: { message: 'Too many requests, retry in 0 seconds' } } }, 429);
    }
    return okCompletion('（降级）看到了，是红色的');
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    amdFallbackModels: ['GLM-5.3-Flash'], thinking: 'fast',
    amdConcurrency: 1, amdMinIntervalMs: 0, amdMaxRetries: 0,
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: amdFetch,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
  const driver = new FakeDriver();
  await bot.attachDriver(driver);
  assert.ok(bot.fallback, '应有 AMD 降级通道');
  assert.deepEqual(bot.fallback.models, ['GLM-5.3-Flash', 'Hy4.1-flash']);
  bot.fallback._fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, fallback: true });
    return okCompletion('（降级）在呢');
  };
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gFb', sender_display_name: '小明', content: '@XCAI 你在吗' });
  const fbCall = calls.find((c) => c.fallback);
  assert.ok(fbCall, '应触发降级调用');
  assert.equal(fbCall.body.model, 'GLM-5.3-Flash');
  assert.equal(fbCall.body.reasoning_effort, 'low');
  assert.ok(driver.sent.some((x) => x.content === '（降级）在呢'), '降级回复应发出');
  const s = bot.sessions.get('gFb');
  assert.equal(s.lastFallback, true);
  assert.ok(s.fallbackCount >= 1, '主轮 + 回声轮都可能触发降级');
  assert.equal(bot._fallbackCount, s.fallbackCount);
  assert.ok((bot._fallbackReplies.get('gFb') || []).length >= 1);
  assert.ok(bot.getModelStats()['amd|GLM-5.3-Flash']?.fallbacks >= 1);
  await rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 控制台：AMD 模型目录 / 按群切换
test('控制台：模型目录含 AMD 三模型（GLM 默认 / DS→Hy4.1-flash 自动降级）与网页通道（仅手动），可手动切换并落盘', async () => {
  const dir = `test/.state/amd-console-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const glmFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      return json({ status: 0, message: 'success', result: { user_id: 'u1', access_token: 'A1', refresh_token: 'R2', is_guest: false } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const enc = new TextEncoder();
      const reply = '被叫到了';
      const frames = [
        { status: 'init', conversation_id: 'g-c1', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: 'g-c1', parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const s = new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n')); c.close(); } });
      return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ status: 0 });
  };
  const driver = new FakeDriver();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1',
    model: 'GLM-5.3-Flash', amdFallbackModels: ['DeepSeek-V4.1-Flash', 'Hy4.1-flash'], thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: glmFetch,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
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
    // 首页与静态资源可访问（新前端）
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(html, /app\.js/);
    assert.equal((await fetch(base + '/app.css')).status, 200);
    assert.equal((await fetch(base + '/app.js')).status, 200);

    await call('/api/login', { method: 'POST', body: { password: 'pw' } });
    const st = await call('/api/status');
    assert.equal(st.data.schema, 2);
    assert.equal(st.data.provider, 'amd');
    assert.equal(st.data.model, 'GLM-5.3-Flash');
    assert.equal(st.data.overview.main.model, 'GLM-5.3-Flash');
    assert.ok(st.data.overview.limiter, '状态里带限流器快照');
    assert.ok(st.data.overview.amd.ready);
    assert.deepEqual(st.data.overview.amd.fallbackModels, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
    assert.ok(st.data.fallback.enabled && st.data.fallback.available);
    // 模型目录：AMD 三模型 + 网页通道仅手动
    const models = st.data.models;
    assert.ok(models.some((m) => m.key === 'auto|'));
    const ds = models.find((m) => m.key === 'amd|DeepSeek-V4.1-Flash');
    const glm = models.find((m) => m.key === 'amd|GLM-5.3-Flash');
    const hy = models.find((m) => m.key === 'amd|Hy4.1-flash');
    assert.ok(ds && glm && hy, 'AMD 目录应含 GLM-5.3-Flash / DeepSeek-V4.1-Flash / Hy4.1-flash');
    assert.equal(models.filter((m) => m.provider === 'amd').length, 3);
    assert.ok(glm.tags.includes('默认'));
    assert.ok(ds.tags.includes('自动降级'));
    assert.ok(hy.tags.includes('自动降级'));
    assert.ok(!models.some((m) => m.provider === 'zai' || m.provider === 'hy4'), '旧提供方不再出现');
    const web = models.filter((m) => m.group === 'web');
    assert.ok(web.length >= 3);
    assert.ok(web.every((m) => m.role === 'manual' && m.autoFallback === false && m.tags.includes('仅手动')));
    assert.ok(web.find((m) => m.provider === 'chatglm').ready, '已配 GLM 凭证');
    assert.ok(web.find((m) => m.provider === 'qianwen-web').disabled, '未配千问 → 禁用并给原因');
    assert.match(web.find((m) => m.provider === 'qianwen-web').disabledReason, /qianwen:login/);
    // /api/models 与状态目录一致
    const mr = await call('/api/models');
    assert.equal(mr.status, 200);
    assert.equal(mr.data.models.length, models.length);

    // 按群切到 DeepSeek-V4.1-Flash（默认主模型是 GLM-5.3-Flash，切走再验证生效）
    const patch = await call('/api/sessions/gAmdC/settings', { method: 'PATCH', body: { provider: 'amd', model: 'DeepSeek-V4.1-Flash', thinking: 'deep' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.data.effective.provider, 'amd');
    assert.equal(patch.data.effective.model, 'DeepSeek-V4.1-Flash');
    assert.equal(patch.data.effective.thinking, 'deep');
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(saved.groupSettings.gAmdC.provider, 'amd');
    assert.equal(saved.groupSettings.gAmdC.model, 'DeepSeek-V4.1-Flash');
    const s = bot.getSession('gAmdC');
    assert.equal(s.backend.provider, 'amd');
    assert.equal(s.backend.model, 'DeepSeek-V4.1-Flash');
    // 群信息/成员接口 + 群资料缓存
    const info = await call('/api/sessions/gAmdC/info');
    assert.equal(info.status, 200);
    assert.equal(info.data.title, '测试群');
    assert.equal(info.data.avatarUrl, 'https://img.test/group.png');
    assert.ok(Array.isArray(info.data.members));
    assert.ok(info.data.runtime);
    assert.equal(info.data.session.provider, 'amd');
    // 事件接口
    const evs = await call('/api/events');
    assert.equal(evs.status, 200);
    assert.ok(Array.isArray(evs.data.events));
    // 提供方测试：网页通道只检查凭证、绝不泄露密钥；未知提供方 400
    const tGlm = await call('/api/providers/chatglm/test', { method: 'POST', body: {} });
    assert.equal(tGlm.status, 200);
    assert.equal(tGlm.data.ok, true);
    assert.equal(tGlm.data.kind, 'web');
    assert.ok(!JSON.stringify(tGlm.data).includes('REFRESH-1'), '不得回传明文凭证');
    const tQw = await call('/api/providers/qianwen-web/test', { method: 'POST', body: {} });
    assert.equal(tQw.data.ok, false);
    assert.equal(tQw.data.ready, false);
    assert.equal((await call('/api/providers/nope/test', { method: 'POST', body: {} })).status, 400);
    // 模拟系统事件（戳一戳）
    const poke = await call('/api/sessions/gAmdC/inject', { method: 'POST', body: { kind: 'poke', name: '小明' } });
    assert.equal(poke.status, 200);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('控制台：AMD 模型连通性测试走 OpenAI 兼容接口并返回延迟', async () => {
  const dir = `test/.state/amd-test-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const calls = [];
  const amdFetch = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return okCompletion('正常');
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: amdFetch,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '', amdMinIntervalMs: 0,
  });
  await bot.attachDriver(new FakeDriver());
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
    const r = await call('/api/providers/amd/test', { method: 'POST', body: { model: 'GLM-5.3-Flash' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.model, 'GLM-5.3-Flash');
    assert.equal(calls[0].body.model, 'GLM-5.3-Flash');
    assert.equal(calls[0].body.max_tokens, 48);
    assert.ok(r.data.latencyMs >= 0);
    // 未知模型名由用户传入也要能测（AMD 自定义模型）
    const r2 = await call('/api/providers/amd/test', { method: 'POST', body: { model: 'DeepSeek-V4.1-Flash' } });
    assert.equal(r2.data.ok, true);
    assert.equal(calls.length, 2);
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ capacity 429（模型满载）与粘性降级窗口
test('OpenAICompatClient：429 "at capacity" 归为 capacity（不重试、不暂停限流器），候选链立刻换下一个模型', async () => {
  const limiter = new ApiLimiter({ key: 'amd', minIntervalMs: 0, maxRetries: 2 });
  let sleeps = 0;
  let calls = 0;
  const c = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL], limiter, maxRetries: 3, maxRateLimitWaitMs: 5000,
    sleep: async () => { sleeps += 1; },
    fetchImpl: async () => {
      calls += 1;
      return json({ detail: { error: { message: `Model '${AMD_DEFAULT_MODEL}' is at capacity; you can also use another model` } } }, 429);
    },
  });
  await assert.rejects(() => c.chat([{ role: 'user', content: 'hi' }]), (e) => {
    assert.equal(e.code, 'capacity');
    assert.equal(e.status, 429);
    assert.match(e.message, /at capacity/);
    return true;
  });
  assert.equal(calls, 1, 'capacity 不应重试同一模型');
  assert.equal(c.lastAttempts, 1);
  assert.equal(sleeps, 0, 'capacity 不应睡退避');
  assert.equal(limiter.pauseRemainingMs(), 0, 'capacity 是模型满载不是限流，不暂停共享限流器');
  // 普通限流仍走 rate_limit（保留原有退避语义）
  const cRate = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL], maxRetries: 0,
    fetchImpl: async () => json({ detail: { error: { message: 'Too many requests, retry in 10 seconds' } } }, 429),
  });
  await assert.rejects(() => cRate.chat([{ role: 'user', content: 'hi' }]), (e) => e.code === 'rate_limit' && e.retryAfterMs === 10000);

  // 多候选模型（降级客户端）：第一个容量满载 → 立刻换下一个候选，不重试、不等待
  const seen = [];
  const c2 = new OpenAICompatClient({
    apiKey: 'K', base: 'https://amd.test/v1', models: [AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL], maxRetries: 2,
    sleep: async () => { throw new Error('不该睡退避'); },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body.model);
      if (body.model === AMD_DEFAULT_MODEL) {
        return json({ detail: { error: { message: `Model '${body.model}' is at capacity; you can also use another model` } } }, 429);
      }
      return okCompletion('换到 GLM 了');
    },
  });
  assert.equal(await c2.chat([{ role: 'user', content: 'hi' }]), '换到 GLM 了');
  assert.deepEqual(seen, [AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL]);
  assert.equal(c2.lastModelUsed, AMD_FALLBACK_MODEL);
});

test('Bot 降级粘性窗口：主模型 at capacity 立刻降级；窗口内后续轮直接走降级不撞主模型；到期后回到主模型', async () => {
  const dir = `test/.state/amd-sticky-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  let mainCalls = 0;
  let fbCalls = 0;
  let mainHealthy = false;
  const amdFetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    if (body.model === AMD_DEFAULT_MODEL) {
      mainCalls += 1;
      if (!mainHealthy) {
        return json({ detail: { error: { message: `Model '${AMD_DEFAULT_MODEL}' is at capacity; you can also use another model` } } }, 429);
      }
      return okCompletion('主模型答复');
    }
    fbCalls += 1;
    return okCompletion('降级答复');
  };
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: AMD_DEFAULT_MODEL,
    amdFallbackModels: [AMD_FALLBACK_MODEL], thinking: 'fast',
    amdConcurrency: 1, amdMinIntervalMs: 0, amdMaxRetries: 2, amdFallbackStickyMs: 80,
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl: amdFetch,
    logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
  const driver = new FakeDriver();
  await bot.attachDriver(driver);

  // 第 1 条消息：主模型 at capacity → 不重试、不睡退避 → 立刻降级 GLM
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gSticky', sender_id: 5, sender_display_name: '小明', content: '@XCAI 在吗' });
  const s = bot.sessions.get('gSticky');
  assert.equal(s.lastFallback, true);
  assert.equal(s.lastModelUsed, AMD_FALLBACK_MODEL);
  assert.equal(mainCalls, 1, 'capacity 只撞主模型 1 次（不重试）');
  assert.ok(fbCalls >= 1);
  assert.ok(driver.sent.some((x) => x.content === '降级答复'));
  assert.ok(s._preferFallbackUntil > Date.now(), '降级成功后应打开粘性窗口');

  // 第 2 条消息（窗口内）：直接走降级，主模型调用数不再增加
  const [mainBefore, fbBefore] = [mainCalls, fbCalls];
  await bot.handleEvent('message.created', { id: '2', conversation_id: 'gSticky', sender_id: 5, sender_display_name: '小明', content: '@XCAI 再问一句' });
  assert.equal(mainCalls, mainBefore, '粘性窗口内不再请求主模型');
  assert.ok(fbCalls > fbBefore, '窗口内继续由降级模型回复');

  // 窗口到期 + 主模型恢复 → 重新优先主模型，成功后关闭粘性窗口
  mainHealthy = true;
  await sleep(120);
  await bot.handleEvent('message.created', { id: '3', conversation_id: 'gSticky', sender_id: 5, sender_display_name: '小明', content: '@XCAI 现在呢' });
  assert.ok(mainCalls > mainBefore, '窗口到期后重新尝试主模型');
  assert.ok(driver.sent.some((x) => x.content === '主模型答复'));
  assert.equal(s.lastFallback, false);
  assert.equal(s._preferFallbackUntil, 0, '主模型恢复后关闭粘性窗口');
  await rm(dir, { recursive: true, force: true });
});

test('noteFallbackExchange：降级回复是工具调用/沉默时不记进补记（不污染主模型上下文）', async () => {
  const b = new AmdBackend({ name: 'XCAI', amdApiKey: 'K', model: AMD_DEFAULT_MODEL, persistCredentials: false }, () => {});
  b.noteFallbackExchange('群友说：看看组队', ':[>search组队美术');
  b.noteFallbackExchange('群友说：你好', '【SILENCE】');
  b.noteFallbackExchange('群友说：你好', '   ');
  assert.equal(b.fallbackLog.length, 0, '工具调用/沉默/空回复不算降级回答');
  b.noteFallbackExchange('群友说：你好', ' 在的 ');
  assert.equal(b.fallbackLog.length, 1);
  assert.equal(b.fallbackLog[0].reply, '在的');
});
