// 提供方注册表 / 限流器 / 状态迁移 / 配置 schema / 群资料缓存 单元测试
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  PROVIDERS, PROVIDER_IDS, AMD_CATALOG, AMD_DEFAULT_MODEL, AMD_FALLBACK_MODEL, AMD_DEFAULT_BASE,
  normalizeProviderId, providerDescriptor, providerLabel, isAutoFallbackProvider,
  providerSupportsVision, providerHasBuiltinNetworking, isWebProvider,
  normalizeThinkingLevel, normalizeThinkingLevelOr, reasoningParamsForModel,
} from '../src/providers.js';
import { ApiLimiter, parseRetryAfterMs } from '../src/api-limiter.js';
import { migrateState, SCHEMA_VERSION } from '../src/state-migrate.js';
import { mergeStates } from '../src/statesync.js';
import {
  EDITABLE_FIELDS, READONLY_FIELDS, SCHEMA_SECTIONS, publicConfigSchema,
  buildConfigView, validateEditablePatch, maskSecret,
} from '../src/config-schema.js';
import { GroupProfiles } from '../src/group-profiles.js';

// ------------------------------------------------------------------ providers
test('providers：规范提供方只有 amd / chatglm / qianwen-web / yuanbao-web；AMD 目录为 GLM + DS + Hy4.1-flash', () => {
  assert.deepEqual(PROVIDER_IDS, ['amd', 'chatglm', 'qianwen-web', 'yuanbao-web']);
  assert.deepEqual(AMD_CATALOG, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.equal(AMD_DEFAULT_MODEL, 'GLM-5.3-Flash');
  assert.equal(AMD_FALLBACK_MODEL, 'DeepSeek-V4.1-Flash');
  assert.equal(AMD_DEFAULT_BASE, 'https://developer.amd.com.cn/radeon/api/v1');
  assert.equal(PROVIDERS.amd.defaultModel, 'GLM-5.3-Flash');
  assert.deepEqual(PROVIDERS.amd.fallbackModels, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
  assert.equal(PROVIDERS.amd.autoFallback, true);
  assert.equal(PROVIDERS.amd.vision, true);
  assert.equal(PROVIDERS.amd.builtinNetworking, false);
  for (const id of ['chatglm', 'qianwen-web', 'yuanbao-web']) {
    assert.equal(PROVIDERS[id].autoFallback, false, `${id} 不参与自动降级`);
    assert.equal(PROVIDERS[id].manualOnly, true, `${id} 仅手动`);
    assert.equal(isWebProvider(id), true);
    assert.equal(PROVIDERS[id].kind, 'web');
  }
  assert.equal(isWebProvider('amd'), false);
});

test('providers：别名归一（含旧版迁移别名）与未知值回退', () => {
  for (const x of ['amd', 'AMD', 'amd-cloud', 'radeon', 'hy4', 'HY4', 'Hy4-flash', 'hy4_web', 'zai', 'Z.AI', 'z-ai', 'zai-api', 'zai_web']) {
    assert.equal(normalizeProviderId(x), 'amd', `${x} → amd`);
    assert.equal(providerDescriptor(x).id, 'amd');
  }
  for (const x of ['glm', 'glm-web', 'CHATGLM']) assert.equal(normalizeProviderId(x), 'chatglm');
  for (const x of ['qianwen', 'qwen', 'qwen-web', 'tongyi', 'qianwen_web']) assert.equal(normalizeProviderId(x), 'qianwen-web');
  for (const x of ['yuanbao', 'yb', 'yuanbao_web', 'yb-web']) assert.equal(normalizeProviderId(x), 'yuanbao-web');
  assert.equal(normalizeProviderId('nope'), 'amd', '未知值默认 amd');
  assert.equal(normalizeProviderId(''), 'amd');
  assert.equal(normalizeProviderId('', { allowAuto: true }), 'auto');
  assert.equal(normalizeProviderId('auto', { allowAuto: true }), 'auto');
  assert.equal(normalizeProviderId('inherit', { allowAuto: true }), 'auto');
  assert.equal(normalizeProviderId('nope', { allowAuto: true, fallback: 'auto' }), 'auto');
  assert.equal(normalizeProviderId('nope', { fallback: '' }), '');
  assert.equal(providerLabel('amd'), 'AMD');
  assert.equal(providerLabel('amd', true), 'AMD GPU Cloud');
  assert.equal(providerLabel('chatglm'), 'GLM');
  assert.equal(providerLabel('qianwen-web'), '千问');
  assert.equal(providerLabel('yuanbao-web'), '元宝');
  assert.equal(isAutoFallbackProvider('amd'), true);
  assert.equal(isAutoFallbackProvider('glm'), false);
  assert.equal(providerSupportsVision('amd'), true);
  assert.equal(providerHasBuiltinNetworking('chatglm'), true);
  assert.equal(providerHasBuiltinNetworking('amd'), false);
});

test('providers：思考档位别名归一（fast 为最低档默认）+ 按模型映射 reasoning_effort', () => {
  assert.equal(normalizeThinkingLevel('fast'), 'fast');
  assert.equal(normalizeThinkingLevel('快'), 'fast');
  assert.equal(normalizeThinkingLevel('low'), 'fast');
  assert.equal(normalizeThinkingLevel('普通'), 'fast');
  assert.equal(normalizeThinkingLevel('deep'), 'deep');
  assert.equal(normalizeThinkingLevel('认真'), 'deep');
  assert.equal(normalizeThinkingLevel('max'), 'max');
  assert.equal(normalizeThinkingLevel('最高档'), 'max');
  assert.equal(normalizeThinkingLevel('max已切到最深档'), 'max', '最长前缀匹配');
  assert.equal(normalizeThinkingLevel('仔细想想'), 'deep', '最长前缀匹配（仔细）');
  assert.equal(normalizeThinkingLevel('bogus'), '');
  assert.equal(normalizeThinkingLevelOr('bogus', 'fast'), 'fast');
  assert.equal(normalizeThinkingLevelOr('bogus'), 'fast');

  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'fast'), {});
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'deep'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsForModel('DeepSeek-V4.1-Flash', 'max'), { reasoning_effort: 'max' });
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'fast'), { reasoning_effort: 'low' });
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'deep'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParamsForModel('GLM-5.3-Flash', 'max'), { reasoning_effort: 'max' });
  assert.deepEqual(reasoningParamsForModel('other', 'fast'), {});
  assert.deepEqual(reasoningParamsForModel('other', 'deep'), { reasoning_effort: 'high' });
});

// ------------------------------------------------------------------ api-limiter
test('parseRetryAfterMs：Retry-After 头 / AMD 报错文本 / retry_after 字段', () => {
  assert.equal(parseRetryAfterMs({ retryAfterHeader: '12' }), 12000);
  assert.equal(parseRetryAfterMs({ bodyText: '{"detail":{"error":{"message":"Rate limit exceeded, retry in 20 seconds"}}}' }), 20000);
  assert.equal(parseRetryAfterMs({ bodyText: 'retry in 1500ms' }), 1500);
  assert.equal(parseRetryAfterMs({ bodyText: '{"retry_after": 7}' }), 7000);
  assert.equal(parseRetryAfterMs({ bodyText: 'nope' }), 0);
  const at = Date.parse('2026-12-25T00:00:10Z');
  assert.equal(parseRetryAfterMs({ retryAfterHeader: 'Fri, 25 Dec 2026 00:00:10 GMT', now: at - 5000 }), 5000);
});

test('ApiLimiter：FIFO 串行（maxConcurrent=1）+ 最小间隔 + 429 暂停整条通道', async () => {
  let now = 1000;
  const sleeps = [];
  const limiter = new ApiLimiter({
    key: 'amd', maxConcurrent: 1, minIntervalMs: 800,
    now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; },
  });
  const order = [];
  let active = 0; let maxActive = 0;
  const job = (name) => async () => {
    active += 1; maxActive = Math.max(maxActive, active);
    order.push(name);
    now += 50; // 模拟请求耗时
    active -= 1;
    return name;
  };
  const results = await Promise.all([limiter.run(job('a')), limiter.run(job('b')), limiter.run(job('c'))]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.equal(maxActive, 1, '同一时刻只跑一个请求');
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.ok(sleeps.some((ms) => ms === 750 || ms === 800), '相邻请求之间等了最小间隔');
  const snap = limiter.snapshot();
  assert.equal(snap.totalRequests, 3);
  assert.equal(snap.queued, 0);
  assert.equal(snap.active, 0);
});

test('ApiLimiter：noteRateLimited / pauseFor 暂停主备共享通道，pauseUntil 生效', async () => {
  let now = 10000;
  const limiter = new ApiLimiter({ key: 'amd', maxConcurrent: 1, minIntervalMs: 0, now: () => now, sleep: async (ms) => { now += ms; } });
  const started = [];
  await limiter.run(async () => { started.push('first'); });
  const p = limiter.run(async () => { started.push('second'); });
  // 模拟第一个在 429 后暂停整个通道 5 秒
  limiter.noteRateLimited(5000, 'HTTP 429');
  assert.equal(limiter.snapshot().totalRateLimited, 1);
  assert.equal(limiter.snapshot().pauseReason, 'HTTP 429');
  assert.ok(limiter.pauseRemainingMs() > 0, '暂停期间第二个任务等待');
  await p;
  assert.ok(now >= 15000, '第二个任务等到暂停结束后才执行');
  // 真实时钟：pauseFor / pauseUntil 都不缩短已有暂停
  const l2 = new ApiLimiter({ key: 'amd', minIntervalMs: 0 });
  l2.pauseFor(3000, 'shared');
  assert.ok(l2.pauseRemainingMs() > 2500 && l2.pauseRemainingMs() <= 3000);
  l2.pauseUntil(Date.now() + 500, 'shorter');
  assert.ok(l2.pauseRemainingMs() > 2500, 'pauseUntil 不会缩短已有暂停');
  assert.equal(l2.snapshot().pauseReason, 'shared');
});

// ------------------------------------------------------------------ state-migrate
test('migrateState：schema v2 迁移丢旧槽位、归一 aiProvider/aiModel/groupSettings，幂等', () => {
  const legacy = {
    schemaVersion: 1,
    lastIds: { g1: 10, g2: 5 },
    welcomed: { g1: '2026-01-01' },
    promptHash: 'p-old',
    sessions: {
      g1: {
        aiProvider: 'hy4', aiModel: 'Hy4-flash', messageCount: 3, thinking: 'deep', updatedAt: '2026-12-01T00:00:00Z',
        platformSessions: {
          'hy4|Hy4-flash': { provider: 'hy4', model: 'Hy4-flash', dialog: [{ role: 'user', content: 'hi' }] },
          'zai|glm-4.7-flash': { provider: 'zai', model: 'glm-4.7-flash', dialog: [{ role: 'user', content: 'old' }] },
          'chatglm|glm-5.4': { conversationId: 'GLM-1', updatedAt: '2026-12-01T00:00:00Z' },
        },
      },
      g2: {
        aiProvider: 'zai', aiModel: 'glm-4.7-flash',
        platformSessions: {
          'zai|glm-4.7-flash': { provider: 'zai', model: 'glm-4.7-flash', dialog: [] },
        },
      },
      g3: {
        aiProvider: 'amd', aiModel: 'DeepSeek-V4.1-Flash', thinking: 'fast',
        platformSessions: {
          'amd|DeepSeek-V4.1-Flash': { provider: 'amd', model: 'DeepSeek-V4.1-Flash', dialog: [{ role: 'user', content: '保留' }], updatedAt: '2026-12-02T00:00:00Z' },
          'amd|GLM-5.3-Flash': { provider: 'amd', model: 'GLM-5.3-Flash', dialog: [] },
        },
      },
      g4: {
        aiProvider: 'qianwen-web', aiModel: 'tongyi-qwen38-flash-model',
        platformSessions: { 'qianwen-web|tongyi-qwen38-flash-model': { sessionId: 'Q1', updatedAt: '2026-12-01T00:00:00Z' } },
      },
    },
    groupSettings: {
      g1: { enabled: true, provider: 'hy4', model: 'Hy4-flash', thinking: 'deep', updatedAt: '2026-12-01T00:00:00Z' },
      g2: { enabled: false, provider: 'zai', model: 'glm-4.7-flash', thinking: '', updatedAt: '2026-12-01T00:00:00Z' },
      g4: { enabled: true, provider: 'qianwen-web', model: 'tongyi-qwen38-flash-model', thinking: 'fast', updatedAt: '2026-12-01T00:00:00Z' },
    },
  };
  const out = migrateState(legacy);
  assert.equal(out.schemaVersion, SCHEMA_VERSION);
  assert.equal(out.schemaVersion, 2);
  // g1: 旧 hy4 槽位丢弃，aiProvider → amd，旧模型 → 默认 GLM-5.3-Flash；规范槽位保留
  assert.equal(out.sessions.g1.aiProvider, 'amd');
  assert.equal(out.sessions.g1.aiModel, 'GLM-5.3-Flash');
  assert.equal(out.sessions.g1.platformSessions['hy4|Hy4-flash'], undefined);
  assert.equal(out.sessions.g1.platformSessions['zai|glm-4.7-flash'], undefined);
  assert.equal(out.sessions.g1.platformSessions['chatglm|glm-5.4'].conversationId, 'GLM-1');
  assert.equal(out.sessions.g1.messageCount, 3);
  // g2: 只有旧槽位 → 清空
  assert.equal(out.sessions.g2.aiProvider, 'amd');
  assert.equal(out.sessions.g2.aiModel, 'GLM-5.3-Flash');
  assert.deepEqual(out.sessions.g2.platformSessions, {});
  // g3: 规范 AMD 槽位原样保留（含 dialog）
  assert.deepEqual(out.sessions.g3.platformSessions['amd|DeepSeek-V4.1-Flash'].dialog, [{ role: 'user', content: '保留' }]);
  assert.ok(out.sessions.g3.platformSessions['amd|GLM-5.3-Flash']);
  // g4: 网页通道槽位保留
  assert.equal(out.sessions.g4.aiProvider, 'qianwen-web');
  assert.equal(out.sessions.g4.platformSessions['qianwen-web|tongyi-qwen38-flash-model'].sessionId, 'Q1');
  // groupSettings：hy4/zai → amd + 默认模型
  assert.equal(out.groupSettings.g1.provider, 'amd');
  assert.equal(out.groupSettings.g1.model, 'GLM-5.3-Flash');
  assert.equal(out.groupSettings.g2.provider, 'amd');
  assert.equal(out.groupSettings.g2.model, 'GLM-5.3-Flash');
  assert.equal(out.groupSettings.g2.enabled, false);
  assert.equal(out.groupSettings.g4.provider, 'qianwen-web');
  // 手写/残缺的 groupSettings（缺 provider/model/thinking/enabled）补全为跟随全局、启用
  const messy = migrateState({
    groupSettings: { gx: { thinking: 'fast' }, gy: { provider: 'weird-provider', enabled: false } },
    sessions: { gs: { aiProvider: 'amd', aiModel: 'Hy4-flash', platformSessions: { 'amd|Hy4-flash': { dialog: [{ role: 'user', content: 'old' }] }, 'amd|DeepSeek-V4.1-Flash': { dialog: [] } } } },
  });
  assert.deepEqual(messy.groupSettings.gx, { thinking: 'fast', provider: 'auto', model: '', enabled: true });
  assert.equal(messy.groupSettings.gy.provider, 'auto');
  assert.equal(messy.groupSettings.gy.enabled, false);
  assert.equal(messy.groupSettings.gy.model, '');
  assert.equal(messy.sessions.gs.aiModel, 'GLM-5.3-Flash');
  assert.equal(messy.sessions.gs.platformSessions['amd|Hy4-flash'], undefined, '旧模型名挂在 amd| 下的槽位也清理');
  assert.ok(messy.sessions.gs.platformSessions['amd|DeepSeek-V4.1-Flash']);
  // 输入不被修改（纯函数）
  assert.equal(legacy.sessions.g1.aiProvider, 'hy4');
  // 幂等
  const again = migrateState(out);
  assert.deepEqual(again, out);
  // mergeStates 输出也带 schemaVersion 2，旧状态进入合并时同样被迁移
  const merged = mergeStates({ sessions: { gm: { aiProvider: 'zai', aiModel: 'glm-4.7-flash', platformSessions: { 'zai|glm-4.7-flash': { dialog: [] } } } } }, {});
  assert.equal(merged.schemaVersion, 2);
  assert.equal(merged.sessions.gm.aiProvider, 'amd');
  assert.equal(merged.sessions.gm.aiModel, 'GLM-5.3-Flash');
  assert.equal(merged.sessions.gm.platformSessions['zai|glm-4.7-flash'], undefined);
});

// ------------------------------------------------------------------ config-schema
test('config-schema：字段 specs 无旧 zai/hy4/fallback 字段，运行时覆盖会体现在视图里', () => {
  const keys = EDITABLE_FIELDS.map((f) => f.key);
  assert.ok(keys.includes('model'));
  assert.ok(keys.includes('thinking'));
  assert.ok(keys.includes('amdFallbackModels'));
  assert.ok(keys.includes('amdTimeout'));
  assert.ok(keys.includes('amdConcurrency'));
  assert.ok(keys.includes('amdMinIntervalMs'));
  assert.ok(keys.includes('amdMaxRetries'));
  assert.ok(keys.includes('chatglmNetworking'));
  const legacyKeys = ['fallbackBase', 'fallbackKey', 'fallbackModels', 'fallbackTimeout', 'fallbackProvider', 'isNetworking', 'zaiModel', 'hy4Model', 'zaiApiKey', 'hy4ApiKey'];
  assert.ok(!keys.some((k) => legacyKeys.includes(k) || /^(zai|hy4)/i.test(k)), '无旧字段');
  assert.ok(keys.includes('amdFallbackModels') && keys.includes('amdTimeout'));
  for (const f of EDITABLE_FIELDS) {
    assert.ok(SCHEMA_SECTIONS.some((s) => s.id === f.section), `${f.key} 分区有效`);
    assert.ok(f.label && f.help, `${f.key} 有 label/help`);
  }
  const pub = publicConfigSchema();
  assert.equal(pub.sections.length, SCHEMA_SECTIONS.length);
  assert.ok(pub.sections.every((s) => s.fields.length > 0));
  assert.ok(pub.thinkingOptions.some((o) => o.value === 'fast'));
  assert.ok(pub.readonly.some((f) => f.key === 'amdApiKey' && f.secret));

  const fakeBot = {
    mainProvider: 'amd',
    amdReady: true, chatglmReady: false, qianwenReady: false, yuanbaoReady: false,
    fallback: { models: ['GLM-5.3-Flash'], available: true },
    config: {
      name: 'XCAI', mainProvider: 'amd', amdApiKey: 'sk-secret-123456', amdBase: 'https://developer.amd.com.cn/radeon/api/v1',
      model: 'DeepSeek-V4.1-Flash', thinking: 'fast', amdFallbackModels: ['GLM-5.3-Flash'],
      chatglmModel: 'glm-5.4', chatglmNetworking: true, amdTimeout: 120000, amdConcurrency: 1, amdMinIntervalMs: 800, amdMaxRetries: 2,
      echoLimit: 6, echoWindowMs: 300000, batchMs: 400, multiMsgDelayMs: 300, guardCooldownMs: 30000,
      rateLimitCooldownMs: 60000, rateLimitMaxCooldownMs: 1800000,
      botKey: 'kuke-secret-abcdef', kukeApiBase: 'https://chat-api.kuke.ink/api/v1', stateFile: 'C:/x/.state/state.json',
      logLevel: 'info', consoleHost: '127.0.0.1', consolePort: 7788, stateSyncUrl: '',
    },
  };
  const view = buildConfigView(fakeBot, { generated: true });
  assert.equal(view.editable.model, 'DeepSeek-V4.1-Flash');
  assert.equal(view.editable.thinking, 'fast');
  assert.deepEqual(view.editable.amdFallbackModels, ['GLM-5.3-Flash']);
  assert.equal(view.readonly.mainProvider, 'amd');
  assert.equal(view.readonly.amdReady, true);
  assert.equal(view.readonly.consolePasswordSource, '随机生成（本次启动有效，日志里有）');
  const json = JSON.stringify(view);
  assert.ok(!json.includes('sk-secret-123456'), 'AMD Key 明文绝不下发');
  assert.ok(!json.includes('kuke-secret-abcdef'), '机器人 Key 明文绝不下发');
  assert.ok(json.includes('••••3456'), '只给 last4 脱敏提示');
  const envKey = view.env.find((e) => e.key === 'amdApiKey');
  assert.equal(envKey.set, true);
  assert.equal(envKey.secret, true);
  assert.equal(envKey.env, 'XCAI_AMD_API_KEY');
  assert.ok(!envKey.value.includes('secret'));
  assert.equal(maskSecret('abcdefgh1234'), '••••••••1234');
  assert.equal(maskSecret(''), '');
});

test('validateEditablePatch：类型/范围/可选项/标签校验与归一', () => {
  const ok = validateEditablePatch({ echoLimit: '9', thinking: 'max', chatglmNetworking: false, amdFallbackModels: 'GLM-5.3-Flash, DeepSeek-V4.1-Flash', amdTimeout: 60000, model: 'GLM-5.3-Flash' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.patch.echoLimit, 9);
  assert.equal(ok.patch.thinking, 'max');
  assert.equal(ok.patch.chatglmNetworking, false);
  assert.deepEqual(ok.patch.amdFallbackModels, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash']);
  assert.equal(ok.patch.amdTimeout, 60000);
  assert.equal(ok.patch.model, 'GLM-5.3-Flash');

  const bad = validateEditablePatch({ echoLimit: -1, thinking: 'nope', amdTimeout: 10, model: 'not-a-model', amdFallbackModels: [], unknownKey: 1, isNetworking: true, chatglmModel: 'bad model!' });
  assert.equal(bad.ok, false);
  for (const k of ['echoLimit', 'thinking', 'amdTimeout', 'model', 'amdFallbackModels', 'unknownKey', 'isNetworking', 'chatglmModel']) {
    assert.ok(bad.errors[k], `${k} 应报错`);
  }
  const edge = validateEditablePatch({ amdFallbackModels: ['bad model!'], chatglmModel: 'glm-custom_1' });
  assert.equal(edge.ok, false);
  assert.ok(edge.errors.amdFallbackModels);
  assert.equal(edge.errors.chatglmModel, undefined);
});

// ------------------------------------------------------------------ group-profiles
test('GroupProfiles：从 driver 拉取群名/头像/简介/人数并缓存，持久化与过期刷新', async () => {
  const dir = `test/.state/groups-${process.pid}-${Date.now()}`;
  let calls = 0;
  const driver = {
    async getConversationContext(id) { calls += 1; return { title: `群${id}`, memberCount: 5, avatar_url: 'https://img.test/g.png', description: '简介' }; },
  };
  const bot = { driver, config: { stateFile: path.join(dir, 'state.json') } };
  const gp = new GroupProfiles({ bot, persist: false });
  const p = await gp.refresh('101');
  assert.equal(p.title, '群101');
  assert.equal(p.avatarUrl, 'https://img.test/g.png');
  assert.equal(p.memberCount, 5);
  assert.equal(p.isGroup, true);
  assert.equal(calls, 1);
  // 未过期 → 再刷新不请求
  await gp.refresh('101');
  assert.equal(calls, 1);
  // 过期/强制刷新 → 再请求
  await gp.refresh('101', { force: true });
  assert.equal(calls, 2);
  // updateFromContext 同步更新缓存（Session 初始化时顺手写入）
  gp.updateFromContext('202', { title: '新群', avatarUrl: 'https://img.test/2.png' });
  assert.equal(gp.get('202').title, '新群');
  assert.equal(gp.get('202').avatarUrl, 'https://img.test/2.png');
  assert.equal(gp.get('999').title, '');
  assert.equal(typeof gp.get('999').known, 'boolean');
  // 持久化：写到 dir/groups.json，重新 load 能读回
  const gp2 = new GroupProfiles({ bot, persist: true });
  gp2.updateFromContext('303', { title: '持久群', avatarUrl: 'https://img.test/3.png' });
  await gp2.save();
  const gp3 = new GroupProfiles({ bot, persist: true });
  gp3.load();
  assert.equal(gp3.get('303').title, '持久群');
  assert.equal(gp3.get('303').avatarUrl, 'https://img.test/3.png');
  // driver 接口失败时保持旧缓存
  const bad = { driver: { async getConversationContext() { throw new Error('boom'); } }, config: { stateFile: path.join(dir, 'state.json') } };
  const gpBad = new GroupProfiles({ bot: bad, persist: false });
  gpBad.updateFromContext('404', { title: '旧名' });
  const r = await gpBad.refresh('404', { force: true });
  assert.equal(r.title, '旧名');
  await rm(dir, { recursive: true, force: true });
});
