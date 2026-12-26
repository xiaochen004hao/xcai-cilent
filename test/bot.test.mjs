// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { splitByToolMarker } from '../src/bot.js';
import { createToolRunner } from '../src/tools.js';
import { XCAIBot } from '../src/bot.js';
import { DemoDriver } from '../src/drivers.js';
import { GLMBackend } from '../src/ai.js';

test('splitByToolMarker 复刻 strmani.split', () => {
  assert.deepEqual(splitByToolMarker('你好'), ['你好']);
  assert.deepEqual(splitByToolMarker('前段:[>getTime后段:[>getOnlineUsers尾'), ['前段', 'getTime后段', 'getOnlineUsers尾']);
});

test('工具：getTime / getOnlineUsers / runPython（Pyodide）', async () => {
  const runner = createToolRunner({ getOnlineUsers: async () => '[{"nickname":"小明"}]' });
  assert.match(await runner.run(':[>getTime'), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await runner.run(':[>getOnlineUsers'), '当前在线 1 人: [{"nickname":"小明"}]');
  assert.equal(await runner.run(':[>runPythonprint(1+1)'), '2');
  assert.equal(await runner.run(':[>unknown'), '<未定义的工具“:[>unknown”>');
});

/** 假 GLM fetch：模拟 refresh + SSE stream，记录每次 stream 的请求体 */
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
      const reply = streams.length === 1 ? '你好，我是 XCAI' : '【SILENCE】';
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
    if (u.pathname.includes('/conversation/messages')) {
      return res({ status: 0, result: { messages: [] } });
    }
    return res({ status: 0, result: {} });
  };
  return { fetchImpl, streams, state };
}

test('GLM 后端：GLM-5.4 快速思考 + 首轮注入系统提示词与历史 + 后续不重复', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const config = {
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    historyLimit: 50, persistCredentials: false, storageDir: 'test/.state',
    fetchImpl,
  };
  const backend = new GLMBackend(config, () => {});
  await backend.initialize('你是 XCAI。[工具说明]');
  backend.setHistoryFromMessages([
    { sender_display_name: '小明', content: '你们好', role: 'user' },
  ]);

  await backend.ask('小明：@XCAI 在吗');
  assert.equal(streams.length, 1);
  assert.equal(streams[0].meta_data.selected_model, 'glm-5.4');
  assert.equal(streams[0].meta_data.reasoning_effort, 'high'); // 恒为 high（2026-12-12 三档抓包）
  assert.equal(streams[0].meta_data.chat_mode, ''); // fast = 空串
  // 深度/极致的差异在 chat_mode：thinking / deep_thinking
  assert.equal(streams[0].conversation_id, ''); // 新会话
  // 提示词内联在用户消息里（chatglm 的 assistant 接口会静默忽略 system 角色）
  assert.equal(streams[0].messages.length, 1);
  const firstUser = streams[0].messages[0];
  assert.equal(firstUser.role, 'user');
  assert.match(firstUser.content[0].text, /<设定>/);
  assert.match(firstUser.content[0].text, /你是 XCAI/);    // 系统提示词
  assert.match(firstUser.content[0].text, /小明：你们好/);  // 历史
  assert.match(firstUser.content[0].text, /<当前消息>/);    // 当前消息

  await backend.ask('小明：第二句');
  assert.equal(streams.length, 2);
  assert.equal(streams[1].conversation_id, 'glm-conv-1'); // 复用 GLM 会话
  // 后续轮：只发一条用户消息，内联精简规则（不依赖可能被忽略的 system 角色）
  assert.equal(streams[1].messages.length, 1);
  const second = streams[1].messages[0];
  assert.equal(second.role, 'user');
  assert.match(second.content[0].text, /规则提醒/);   // 关键规则内联
  assert.match(second.content[0].text, /XCAI/);
  assert.doesNotMatch(second.content[0].text, /工具说明/); // 不再重发完整提示词
  assert.doesNotMatch(second.content[0].text, /你们好/);   // 不再重复历史
});

test('个人会话只发宣传信息（一条），不创建 GLM 会话', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const { rm } = await import('node:fs/promises');
  const stateFile = 'test/.state/bot-private.json';
  await rm(stateFile, { force: true });
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile, fetchImpl, logLevel: 'quiet',
  });
  // 个人会话：getGroupTitle 返回空
  const driver = new DemoDriver();
  driver.getGroupTitle = async () => '';
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', {
    id: '1', conversation_id: 'private-1', sender_display_name: '陌生人', content: '你好',
  });
  assert.equal(sent.length, 2);          // 宣传 + 测试群邀请卡片（Gandi3 原版节奏）
  assert.match(sent[0], /XCAI/);         // 第 1 条：宣传文案
  assert.doesNotMatch(sent[0], /^\[机器人\]/);
  assert.match(sent[1], /测试群/);        // 第 2 条：测试群邀请收尾
  assert.equal(bot.sessions.size, 0);    // 没有创建 Session / GLM 会话
  assert.equal(streams.length, 0);       // 没有调用 GLM
  await rm(stateFile, { force: true });
});

test('群聊会话：建 GLM 会话并发送回复', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', {
    id: '2', conversation_id: 'group-1', sender_display_name: '小明', content: '@XCAI 在吗',
  });
  assert.equal(bot.sessions.size, 1);
  // 每次发言都会回灌一次，让模型自己决定要不要继续；fake 第二次返回 SILENCE，所以只发一条
  assert.equal(streams.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], '你好，我是 XCAI');
  const echoText = streams[1].messages.find((m) => m.role === 'user').content[0].text;
  assert.match(echoText, /XCAI：你好，我是 XCAI/); // 自己的话以 XCAI： 形式回灌
});

test('getTime 返回本地时区时间（不是 UTC）', async () => {
  const runner = createToolRunner({ timezone: 'Asia/Shanghai' });
  const out = await runner.run(':[>getTime');
  const now = new Date();
  const expectedDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  assert.ok(out.startsWith(expectedDate), `期望本地日期 ${expectedDate}，实际 ${out}`);
  assert.match(out, /Asia\/Shanghai/);
});

test('saveState 自动创建缺失的状态目录', async () => {
  const dir = 'test/.state-tmp-' + Date.now();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'x', persistCredentials: false, logLevel: 'quiet',
    storageDir: dir, stateFile: dir + '/state.json',
  });
  await bot.saveState();
  const { readFile, rm } = await import('node:fs/promises');
  const text = await readFile(dir + '/state.json', 'utf8');
  assert.ok(JSON.parse(text).updatedAt);
  await rm(dir, { recursive: true, force: true });
});

test('重启后复用同一个 GLM 会话（状态里存 glmConversationId）', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  driver.sendMessage = async () => {};
  await bot.attachDriver(driver);
  // attachDriver 会读盘覆盖 state，所以在这之后注入"上次运行留下的"会话 id
  bot.state = { lastIds: {}, sessions: { 'group-9': { glmConversationId: 'glm-conv-old', promptHash: bot.promptHash } } };

  await bot.handleEvent('message.created', {
    id: '9', conversation_id: 'group-9', sender_display_name: '小明', content: '@XCAI 在吗',
  });
  assert.ok(streams.length >= 1);
  for (const body of streams) {
    assert.equal(body.conversation_id, 'glm-conv-old'); // 全部请求都用旧会话，没新开
  }
});

test('入群事件：把事实交给模型，由提示词决定怎么招呼', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('bot.installed', { conversation_id: 'group-new' });
  assert.equal(streams.length, 1);
  const userText = streams[0].messages.find((m) => m.role === 'user').content[0].text;
  assert.match(userText, /<系统事件>/);
  assert.match(userText, /被拉进了群聊/);
  assert.equal(sent.length, 1); // 模型回复已发出
});

test('复读检测：归一化后比较（忽略空白/标点）', async () => {
  const { normalizeForCompare } = await import('../src/bot.js');
  assert.equal(normalizeForCompare('床前明月光，'), normalizeForCompare(' 床前明月光 '));
  assert.notEqual(normalizeForCompare('床前明月光，'), normalizeForCompare('疑是地上霜。'));
});

test('自主续发：普通消息也会回灌自己的话，由模型决定是否继续', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet', throttleEnabled: false,
  });
  const driver = new DemoDriver();
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);

  await bot.handleEvent('message.created', {
    id: '5', conversation_id: 'group-5', sender_display_name: '小明', content: '你们好呀',
  });
  // 即使消息里没有"一句一句"这类关键词，也把发言回灌，让模型自己决定要不要继续说
  assert.ok(streams.length >= 2, `应回灌自己的话，实际调用 ${streams.length} 次`);
  const echoText = streams[1].messages.find((m) => m.role === 'user').content[0].text;
  assert.match(echoText, /XCAI：你好，我是 XCAI/);
});

test('工具调用清洗：去掉【SILENCE】/结果：/代码围栏', async () => {
  const { sanitizeToolCall } = await import('../src/bot.js');
  assert.equal(sanitizeToolCall('runPython\nprint("ok")\n\n【SILENCE】'), ':[>runPython\nprint("ok")');
  assert.equal(sanitizeToolCall('runPython\nprint(67**67)\n\n结果：17444982'), ':[>runPython\nprint(67**67)');
  assert.equal(sanitizeToolCall('getTime'), ':[>getTime');
});

test('系统提示消息识别（"添加了机器人"不走模型）', async () => {
  const { isSystemNotice } = await import('../src/bot.js');
  assert.equal(isSystemNotice('cin 添加了机器人 XCAI'), true);
  assert.equal(isSystemNotice('cin 移除了机器人 XCAI'), true);
  assert.equal(isSystemNotice('哈哈哈'), false);
  assert.equal(isSystemNotice('@XCAI 你在吗'), false);
});

test('Pyodide 报错压缩成最后一行', async () => {
  const { compactPyError } = await import('../src/pyrunner.js');
  const msg = 'Traceback (most recent call last):\n  File "<exec>", line 1\nSyntaxError: invalid syntax';
  assert.equal(compactPyError(msg), 'SyntaxError: invalid syntax');
});

test('首轮历史：过滤工具残留并按长度截断', async () => {
  const backend = new GLMBackend({
    chatglmRefreshToken: 'x', model: 'glm-5.4', thinking: 'fast',
    historyLimit: 50, historyChars: 120, persistCredentials: false, storageDir: 'test/.state',
  }, () => {});
  const msgs = [
    { sender_display_name: '小明', content: '你好' },
    { sender_display_name: 'XCAI', content: '工具：:[>getTime\n结果：12:00' },
    { sender_display_name: '张三', content: '这是很长的一句话'.repeat(20) },
    { sender_display_name: '李四', content: '最后一句' },
  ];
  const text = backend._formatHistory(msgs);
  assert.doesNotMatch(text, /:\[>/);        // 工具残留被过滤
  assert.match(text, /李四：最后一句/);
  assert.ok(text.length <= 140, `历史未截断: ${text.length}`);
});

/** 按脚本逐次返回回复的假 GLM（用于测试自主续发链路） */
function createScriptedGLMFetch(replies) {
  let i = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const res = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.includes('/user/refresh')) {
      return res({ status: 0, result: { access_token: 'A', refresh_token: 'R', user_id: 'u' } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const body = JSON.parse(init.body);
      const text = replies[Math.min(i, replies.length - 1)];
      i += 1;
      const convId = body.conversation_id || 'c-script';
      const enc = new TextEncoder();
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text }] }] },
      ];
      const stream = new ReadableStream({ start(c) {
        for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n'));
        c.close();
      } });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return res({ status: 0, result: { messages: [] } });
  };
  return { fetchImpl, calls: () => i };
}

async function runScripted(replies, extra = {}) {
  const { fetchImpl, calls } = createScriptedGLMFetch(replies);
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet', throttleEnabled: false, ...extra,
  });
  const driver = new DemoDriver();
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', {
    id: 't', conversation_id: 'group-t', sender_display_name: '小明', content: '一句一句背静夜思',
  });
  return { sent, calls };
}

test('自主续发：模型想继续就继续，说完了自己停（四句诗发四条）', async () => {
  const { sent, calls } = await runScripted(['床前明月光，', '疑是地上霜。', '举头望明月，', '低头思故乡。', '【SILENCE】']);
  assert.deepEqual(sent, ['床前明月光，', '疑是地上霜', '举头望明月，', '低头思故乡']);
  assert.equal(calls(), 5); // 4 段 + 1 次收尾判断
});

test('自主续发：复读自己立刻停（不会套娃）', async () => {
  const { sent, calls } = await runScripted(['在呢', '在呢', '在呢']);
  assert.deepEqual(sent, ['在呢']); // 第二次与第一次相同 → 停
  assert.ok(calls() <= 2);
});

test('自主续发：连续条数上限生效', async () => {
  const { sent } = await runScripted(['一', '二', '三', '四', '五', '六'], { echoLimit: 3 });
  assert.equal(sent.length, 3); // 上限 3 条后强制停
});

test('被平台安全策略拦成空回复时：先让模型自己重说，不装死', async () => {
  const { sent } = await runScripted(['', '这我整不了，换个话题吧']);
  assert.deepEqual(sent, ['这我整不了，换个话题吧']);
});

test('回复是"非常抱歉/无法提供"模板时：改写成本人口吻，不转发模板', async () => {
  const { sent } = await runScripted([
    '非常抱歉，我目前无法提供你需要的信息，如果你有其他的问题，我非常乐意帮助你。',
    '别闹，这个我不接',
  ]);
  assert.deepEqual(sent, ['别闹，这个我不接']);
  assert.doesNotMatch(sent[0], /非常抱歉|无法提供/);
});

test('改写也拿到模板时：用 assets/兜底回复.txt 里的话带过', async () => {
  const { sent } = await runScripted([
    '非常抱歉，我目前无法提供你需要的信息。',
    '非常抱歉，我无法回答这个问题。',
  ]);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /抱歉|无法提供/);
});

test('模型明确输出【SILENCE】时不兜底（正常沉默不该被打断）', async () => {
  const { sent, calls } = await runScripted(['【SILENCE】']);
  assert.deepEqual(sent, []);
  assert.equal(calls(), 1); // 只有一次调用，没有触发改写
});

test('回声轮的空回复不触发兜底（否则会自言自语）', async () => {
  const { sent, calls } = await runScripted(['在呢', '', '']);
  assert.deepEqual(sent, ['在呢']); // 只发第一句，后续空回复视为说完
  assert.equal(calls(), 2);
});

test('真人消息的空回复仍然兜底（两种情况不能混）', async () => {
  const { sent } = await runScripted(['', '这我整不了，换个话题吧']);
  assert.deepEqual(sent, ['这我整不了，换个话题吧']);
});

test('同一 message.created 重复投递只处理一次（防 WS 双连接/服务端重推）', async () => {
  const { fetchImpl, streams } = createFakeGLMFetch();
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  driver.sendMessage = async () => {};
  await bot.attachDriver(driver);
  const evt = { id: 'dup-1', conversation_id: 'group-dup', sender_display_name: '小明', content: '@XCAI 在吗' };
  await bot.handleEvent('message.created', evt);
  await bot.handleEvent('message.created', evt); // 60s 内重复投递
  assert.equal(streams.length, 2, '重复事件不触发新一轮提交（首条真人 1 + 回声 1）');
});

test('回声轮复读自己 → 拦住不发（真实事故：同句+同图刷两遍）', async () => {
  // 自定义 fake：第 1 轮（真人）和第 2 轮（回声）都返回同一句话
  const streams = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const res = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.includes('/user/refresh')) {
      return res({ status: 0, result: { user_id: 'u1', access_token: 'A', refresh_token: 'R', is_guest: false } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      streams.push(JSON.parse(init.body));
      const reply = '画师常画成蓝紫色长发，穿蓝白衣裙。';
      const convId = JSON.parse(init.body).conversation_id || 'conv-x';
      const enc = new TextEncoder();
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const bodyStream = new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n')); c.close(); } });
      return new Response(bodyStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return res({ status: 0, result: {} });
  };
  const bot = new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', fetchImpl, logLevel: 'quiet',
  });
  const driver = new DemoDriver();
  const sent = [];
  driver.sendMessage = async (cid, content) => { sent.push(content); };
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', {
    id: 'd1', conversation_id: 'group-dup2', sender_display_name: '小明', content: '@XCAI 介绍一下',
  });
  assert.equal(sent.filter((t) => t.includes('蓝紫色长发')).length, 1, '同一句话只能发出一次');
});
