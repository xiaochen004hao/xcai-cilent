// 配置 schema / 热更新 / 状态迁移补充测试（AMD 通道、降级链、网页通道开关、state 导入）
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { XCAIBot, loadRuntimeOverrides, runtimeConfigFile, RUNTIME_CONFIG_KEYS } from '../src/bot.js';
import { createConsoleServer } from '../src/console.js';
import { loadConfig } from '../src/config.js';
import { validateEditablePatch, buildConfigView, EDITABLE_FIELDS } from '../src/config-schema.js';
import { SCHEMA_VERSION, migrateState } from '../src/state-migrate.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});

class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.messages = [];
    this.members = [];
    this.handler = null;
    this.ws = { readyState: 1 };
  }
  onEvent(fn) { this.handler = fn; }
  async sendMessage(cid, content) { this.sent.push({ cid, content }); return { id: this.sent.length }; }
  async getMessages() { return this.messages; }
  async getMembers() { return this.members; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群', memberCount: 3 }; }
  async getOnlineUsers() { return '[]'; }
  reconnect() {}
}

async function startConsole(bot) {
  const config = { ...bot.config, consolePassword: 'pw', consoleHost: '127.0.0.1', consolePort: 0, stateSyncToken: 'ST' };
  const rc = createConsoleServer({ bot, config, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const { host, port } = await rc.listen();
  const base = `http://${host}:${port}`;
  let cookie = '';
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  await call('/api/login', { method: 'POST', body: { password: 'pw' } });
  return { rc, call, base };
}

test('配置热更新：AMD 参数 / 降级链 / GLM 网页开关 / 思考档位，落盘 runtime.json 并即时生效', async () => {
  const dir = `test/.state/cfg-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    amdFallbackModels: ['GLM-5.3-Flash'], thinking: 'fast', amdMinIntervalMs: 0,
    persistCredentials: false, storageDir: 'test/.state', stateFile, logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
  });
  await bot.attachDriver(new FakeDriver());
  const { rc, call } = await startConsole(bot);
  try {
    // 合法修改
    const cfg = await call('/api/config', { method: 'PATCH', body: {
      echoLimit: 9, thinking: 'max', chatglmNetworking: false, amdTimeout: 90000, amdConcurrency: 2, amdMinIntervalMs: 600, amdMaxRetries: 3,
      amdFallbackModels: ['GLM-5.3-Flash'], model: 'DeepSeek-V4.1-Flash', chatglmModel: 'glm-5.4',
    } });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.data.applied.echoLimit, 9);
    assert.equal(bot.config.echoLimit, 9);
    assert.equal(bot.config.thinking, 'max');
    assert.equal(bot.config.chatglmNetworking, false);
    assert.equal(bot.config.isNetworking, false, '旧别名同步');
    assert.equal(bot.config.amdTimeout, 90000);
    assert.equal(bot.amdLimiter.maxConcurrent, 2);
    assert.equal(bot.amdLimiter.minIntervalMs, 600);
    assert.equal(bot.amdLimiter.maxRetries, 3);
    assert.equal(bot.fallback.timeout, 90000);
    assert.equal(bot.fallback.maxRetries, 3);
    const rt = JSON.parse(await readFile(path.join(dir, 'runtime.json'), 'utf8'));
    assert.equal(rt.echoLimit, 9);
    assert.equal(rt.thinking, 'max');
    assert.equal(rt.chatglmNetworking, false);
    assert.equal(rt.amdTimeout, 90000);
    assert.equal(rt.amdConcurrency, 2);
    assert.equal(rt.amdMinIntervalMs, 600);
    assert.equal(rt.amdMaxRetries, 3);
    assert.deepEqual(rt.amdFallbackModels, ['GLM-5.3-Flash']);
    assert.equal(rt.isNetworking, undefined, '只落盘新字段名');
    // runtime.json 能被下次启动读回（临时关掉测试环境的 XCAI_IGNORE_RUNTIME）
    const prevIgnore = process.env.XCAI_IGNORE_RUNTIME;
    delete process.env.XCAI_IGNORE_RUNTIME;
    try {
      const overrides = loadRuntimeOverrides({ stateFile });
      assert.equal(overrides.echoLimit, 9);
      assert.equal(overrides.chatglmNetworking, false);
      // 旧 runtime.json 的 isNetworking 键兼容读回为 chatglmNetworking
      const dir2 = `test/.state/cfg2-${process.pid}-${Date.now()}`;
      await mkdir(dir2, { recursive: true });
      const sf2 = path.join(dir2, 'state.json');
      await writeFile(path.join(dir2, 'runtime.json'), JSON.stringify({ isNetworking: false, echoLimit: 7 }), 'utf8');
      const ov2 = loadRuntimeOverrides({ stateFile: sf2 });
      assert.equal(ov2.chatglmNetworking, false);
      assert.equal(ov2.isNetworking, undefined);
      assert.equal(ov2.echoLimit, 7);
      await rm(dir2, { recursive: true, force: true });
    } finally {
      if (prevIgnore !== undefined) process.env.XCAI_IGNORE_RUNTIME = prevIgnore;
    }

    // 非法值拒绝（400）
    assert.equal((await call('/api/config', { method: 'PATCH', body: { echoLimit: -1 } })).status, 400, '非法值拒绝');
    assert.equal((await call('/api/config', { method: 'PATCH', body: { thinking: 'nope' } })).status, 400);
    assert.equal((await call('/api/config', { method: 'PATCH', body: { amdTimeout: 100 } })).status, 400);
    assert.equal((await call('/api/config', { method: 'PATCH', body: { model: 'not a model' } })).status, 400);
    assert.equal((await call('/api/config', { method: 'PATCH', body: { amdFallbackModels: [] } })).status, 400);
    assert.equal((await call('/api/config', { method: 'PATCH', body: { isNetworking: false, unknownKey: 1 } })).status, 400, '未知字段被 schema 拒绝');
    // 旧字段 isNetworking 的 PATCH 仍可兼容（映射到 chatglmNetworking）
    const legacy = await call('/api/config', { method: 'PATCH', body: { isNetworking: true } });
    assert.equal(legacy.status, 200);
    assert.equal(bot.config.chatglmNetworking, true);
    // 配置视图：所有可编辑字段齐全、无旧字段、密钥脱敏
    const view = await call('/api/config');
    assert.equal(view.status, 200);
    for (const f of EDITABLE_FIELDS) assert.ok(f.key in view.data.editable, `${f.key} 在 editable 里`);
    assert.ok(!('fallbackBase' in view.data.editable));
    assert.ok(!('fallbackKey' in view.data.editable));
    assert.ok(Array.isArray(view.data.env) && view.data.env.some((e) => e.key === 'amdApiKey' && e.set));
    assert.ok(!JSON.stringify(view.data).includes('AK"'), 'AMD Key 明文不出现在配置视图');
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('配置 schema 校验：AMD 降级链仅允许 AMD 目录模型？— 至少非空、格式合法、最多 6 个', () => {
  assert.equal(validateEditablePatch({ amdFallbackModels: ['GLM-5.3-Flash'] }).ok, true);
  assert.equal(validateEditablePatch({ amdFallbackModels: ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash'] }).ok, true);
  assert.equal(validateEditablePatch({ amdFallbackModels: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }).ok, false, '最多 6 个');
  const ok = validateEditablePatch({ amdFallbackModels: 'GLM-5.3-Flash, DeepSeek-V4.1-Flash, GLM-5.3-Flash' });
  assert.deepEqual(ok.patch.amdFallbackModels, ['GLM-5.3-Flash', 'DeepSeek-V4.1-Flash'], '去重保序');
  assert.equal(validateEditablePatch({ chatglmNetworking: 'false' }).patch.chatglmNetworking, false);
  assert.equal(validateEditablePatch({ chatglmNetworking: 'true' }).patch.chatglmNetworking, true);
});

test('AST 守卫：运行期/前端代码不含旧提供方字样（迁移别名与注释除外）', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const files = [];
  const walk = async (d) => {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) await walk(p); else if (/\.(m?js|html|css)$/.test(ent.name)) files.push(p);
    }
  };
  await walk('src');
  await walk('console-web/src'); // 控制台扫源码（console-ui/index.html 是压缩后的构建产物）
  const allowed = new Set([
    path.normalize('src/providers.js'),
    path.normalize('src/state-migrate.js'),
    path.normalize('src/config.js'), // loadDotEnv 测试跳过正则 + 注释
    path.normalize('src/bot.js'), // 仅迁移注释 / 兼容别名
    path.normalize('src/ai.js'), // normalizeMainProvider 注释
    path.normalize('src/statesync.js'),
    path.normalize('src/console-ui/index.html'),
  ]);
  // 新 AMD 模型 Hy4.1-flash 名字里带 Hy4，检查旧提供方字样前先把它剔掉
  const stripNewModels = (t) => t.replace(/Hy4\.1-flash/gi, '');
  for (const f of files) {
    if (allowed.has(path.normalize(f))) continue;
    const text = stripNewModels(await readFile(f, 'utf8'));
    assert.doesNotMatch(text, /\b(zai|hy4|ZaiBackend|Hy4Backend|OpenAICompatBackend)\b/i, `${f} 不应残留旧提供方字样`);
  }
  // 控制台 UI 与 API 层尤其不能出现
  for (const f of ['src/console.js', 'console-web/src/App.tsx', 'console-web/src/lib/demo.ts', 'src/cli.js', 'src/config-schema.js', 'src/group-profiles.js', 'src/openai-compat.js', 'src/api-limiter.js']) {
    const text = stripNewModels(await readFile(f, 'utf8'));
    assert.doesNotMatch(text, /zai|hy4|Z\.AI/i, `${f} 不应出现旧提供方字样`);
  }
});

test('状态迁移：旧版 state 文件加载时自动转 schemaVersion 2；state 同步/导入同样迁移', async () => {
  const dir = `test/.state/mig-${process.pid}-${Date.now()}`;
  const stateFile = path.join(dir, 'state.json');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(stateFile, JSON.stringify({
    schemaVersion: 1,
    welcomed: { gOld: '2026-12-01T00:00:00Z' },
    lastIds: { gOld: 10 },
    sessions: {
      gOld: {
        aiProvider: 'hy4', aiModel: 'Hy4-flash', messageCount: 2, thinking: 'fast',
        platformSessions: {
          'hy4|Hy4-flash': { dialog: [{ role: 'user', content: 'old' }] },
          'chatglm|glm-5.4': { conversationId: 'G1' },
        },
      },
    },
    groupSettings: { gOld: { enabled: true, provider: 'hy4', model: 'Hy4-flash', thinking: 'deep' } },
  }), 'utf8');

  const bot = new XCAIBot({
    mainProvider: 'amd', amdApiKey: 'AK', amdBase: 'https://amd.test/v1', model: 'DeepSeek-V4.1-Flash',
    persistCredentials: false, storageDir: 'test/.state', stateFile, logLevel: 'quiet', batchMs: 0, stateSyncUrl: '',
    fetchImpl: async () => json({ choices: [{ message: { content: '【SILENCE】' } }] }),
  });
  await bot.attachDriver(new FakeDriver());
  assert.equal(bot.state.schemaVersion, 2);
  assert.equal(bot.state.sessions.gOld.aiProvider, 'amd');
  assert.equal(bot.state.sessions.gOld.aiModel, 'GLM-5.3-Flash');
  assert.equal(bot.state.sessions.gOld.platformSessions['hy4|Hy4-flash'], undefined);
  assert.equal(bot.state.sessions.gOld.platformSessions['chatglm|glm-5.4'].conversationId, 'G1');
  assert.equal(bot.getGroupSettings('gOld').provider, 'amd');
  assert.equal(bot.getGroupSettings('gOld').model, 'GLM-5.3-Flash');
  assert.equal(bot.getGroupSettings('gOld').thinking, 'deep', '思考档位保留');
  const eff = bot.resolveGroupConfig('gOld');
  assert.equal(eff.provider, 'amd');
  assert.equal(eff.model, 'GLM-5.3-Flash');
  assert.equal(eff.thinking, 'deep');
  await bot.saveState();
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.schemaVersion, SCHEMA_VERSION);
  assert.equal(saved.sessions.gOld.aiProvider, 'amd');
  assert.equal(saved.sessions.gOld.aiModel, 'GLM-5.3-Flash');

  // 控制台手动导入旧 state（merge / replace）同样迁移
  const { rc, call } = await startConsole(bot);
  try {
    const imp = await call('/api/state/import', { method: 'POST', body: { mode: 'merge', state: {
      sessions: { gImp: { aiProvider: 'zai', aiModel: 'glm-4.7-flash', platformSessions: { 'zai|glm-4.7-flash': { dialog: [] } } } },
      groupSettings: { gImp: { enabled: true, provider: 'zai', model: 'glm-4.7-flash', thinking: '' } },
    } } });
    assert.equal(imp.status, 200);
    assert.equal(imp.data.summary.schemaVersion, 2);
    assert.equal(bot.state.sessions.gImp.aiProvider, 'amd');
    assert.equal(bot.state.sessions.gImp.aiModel, 'GLM-5.3-Flash');
    assert.equal(bot.state.sessions.gImp.platformSessions['zai|glm-4.7-flash'], undefined);
    const rep = await call('/api/state/import', { method: 'POST', body: { mode: 'replace', state: {
      sessions: { gRep: { aiProvider: 'hy4', aiModel: 'Hy4-flash' } },
    } } });
    assert.equal(rep.status, 200);
    assert.equal(rep.data.state.schemaVersion, 2);
    assert.equal(bot.state.sessions.gRep.aiProvider, 'amd');
    assert.equal(bot.state.sessions.gRep.aiModel, 'GLM-5.3-Flash');
  } finally {
    await rc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('RUNTIME_CONFIG_KEYS 包含 AMD 配置与 chatglmNetworking，不包含旧字段', () => {
  for (const k of ['chatglmNetworking', 'thinking', 'model', 'chatglmModel', 'amdTimeout', 'amdConcurrency', 'amdMinIntervalMs', 'amdMaxRetries', 'amdFallbackModels', 'echoLimit']) {
    assert.ok(RUNTIME_CONFIG_KEYS.includes(k), `${k} 可持久化`);
  }
  for (const k of ['isNetworking', 'fallbackBase', 'fallbackKey', 'fallbackModels', 'fallbackTimeout']) {
    assert.ok(!RUNTIME_CONFIG_KEYS.includes(k), `${k} 不再持久化`);
  }
  assert.equal(runtimeConfigFile({ stateFile: 'C:/x/.state/state.json' }).endsWith('runtime.json'), true);
});

test('loadConfig 隔离：NODE_TEST_CONTEXT 下 .env 里的 AMD/模型/主提供方配置不会注入测试进程', async () => {
  // 子进程里模拟 node --test 环境加载 config.js，确认真实 .env 的 Key 不会泄漏进测试
  const { execFileSync } = await import('node:child_process');
  const code = `
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    delete process.env.XCAI_AMD_API_KEY; delete process.env.HY4_API_KEY; delete process.env.XCAI_HY4_API_KEY;
    delete process.env.XCAI_MAIN_PROVIDER; delete process.env.XCAI_MODEL; delete process.env.XCAI_THINKING;
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    const { loadConfig } = await import('./src/config.js');
    const c = loadConfig();
    console.log(JSON.stringify({ key: c.amdApiKey, main: c.mainProvider, model: c.model, thinking: c.thinking, fb: c.amdFallbackModels }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' }, encoding: 'utf8' });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(parsed.key, '', '.env 里的 XCAI_AMD_API_KEY 不应进入测试');
  assert.equal(parsed.main, 'amd');
  assert.equal(parsed.model, 'GLM-5.3-Flash');
  assert.equal(parsed.thinking, 'fast');
  assert.deepEqual(parsed.fb, ['DeepSeek-V4.1-Flash', 'Hy4.1-flash']);
});
