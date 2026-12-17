import test from 'node:test';
import assert from 'node:assert/strict';
import { YuanbaoWebClient, parseYuanbaoSse } from '../src/yuanbao-web.js';
import { YuanbaoBackend, normalizeMainProvider, createBackend } from '../src/ai.js';

function sse(lines) {
  return lines.join('\n\n') + '\n\n';
}
function data(o) { return `data: ${JSON.stringify(o)}`; }

function mkClient(fetchImpl) {
  return new YuanbaoWebClient({
    cookie: 'hy_token=abc; hy_user=123',
    headers: { 'X-Uskey': 'SIG', 'X-Timestamp': '1797528932189', 'X-Bus-Params-Md5': 'md5', 'X-AgentID': 'naQivTmsDa/oldcid', Referer: 'https://yuanbao.tencent.com/chat/naQivTmsDa/oldcid' },
    agentId: 'naQivTmsDa',
    projectId: '14203b7b22a140109814d4b1cdeb4552',
    fetchImpl,
  });
}

test('normalizeMainProvider：yuanbao-web 及其别名归一', () => {
  for (const x of ['yuanbao-web', 'yuanbao', 'YB', 'yuanbao_web']) {
    assert.equal(normalizeMainProvider(x), 'yuanbao-web');
  }
  assert.equal(normalizeMainProvider('qianwen-web'), 'qianwen-web');
  assert.equal(normalizeMainProvider('chatglm'), 'chatglm');
  assert.equal(createBackend({ mainProvider: 'yuanbao-web', yuanbaoCookie: 'x', yuanbaoHeaders: { 'X-Uskey': 's' } }).provider, 'yuanbao-web');
});

test('parseYuanbaoSse：只累加正文 type=text 的 msg，忽略思考与其它噪声', () => {
  const raw = sse([
    data({ type: 'text' }),
    'event: speech_type\ndata: status',
    data({ type: 'think', msg: '内部思考1' }),
    data({ type: 'reasoning', msg: '内部推理' }),
    data({ type: 'text', msg: '你好，' }),
    data({ type: 'tips', status: 0, internetFlag: 0 }),
    'data: [plugin: ]',
    'data: [MSGINDEX:64]',
    data({ type: 'text', msg: '我是元宝。' }),
  ]);
  const out = parseYuanbaoSse(raw);
  assert.equal(out.text, '你好，我是元宝。');
  assert.equal(out.error, '');
  assert.equal(out.errorCode, 0);
});

test('parseYuanbaoSse：识别 401/23000 与 21007 风控码', () => {
  assert.deepEqual(parseYuanbaoSse('event: error\ndata: {"type":"error","msg":"回答拉取失败，正在重试","code":"21007","error":{}}'), {
    text: '', error: '回答拉取失败，正在重试', errorCode: 21007,
  });
});

test('YuanbaoWebClient.chat：DeepSeek 思考模式请求体与会话替换', async () => {
  let url; let headers; let body;
  const fetchImpl = async (u, init) => {
    url = u; headers = init.headers; body = JSON.parse(init.body);
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, text: async () => sse([data({ type: 'text', msg: '收到' })]) };
  };
  const c = mkClient(fetchImpl);
  const res = await c.chat({ conversationId: 'cid123', prompt: '在吗' });
  assert.equal(res.text, '收到');
  assert.equal(res.conversationId, 'cid123');
  assert.match(url, /\/api\/chat\/cid123$/);
  assert.equal(body.model, 'gpt_175B_0404');
  assert.equal(body.chatModelId, 'deep_seek', '只用 DeepSeek 思考模式');
  assert.equal(body.prompt, '在吗');
  assert.equal(body.displayPrompt, '在吗');
  assert.equal(body.conversationId, 'cid123');
  assert.equal(body.agentId, 'naQivTmsDa');
  assert.equal(body.projectId, '14203b7b22a140109814d4b1cdeb4552');
  assert.equal(JSON.parse(body.chatModelExtInfo).agentModeModelSetting.modelId, 'deep_seek');
  assert.deepEqual(body.supportFunctions, ['openAutoSearchSwitch', 'autoInternetSearch', 'closeKnowledgeSearch']);
  assert.deepEqual(body.multimedia, []);
  assert.equal(headers['X-Uskey'], 'SIG');
  assert.equal(headers['X-AgentID'], 'naQivTmsDa/cid123', '会话头按本群替换');
  assert.match(headers.Referer, /\/cid123\?projectId=/);
});

test('YuanbaoWebClient.chat：图片公网直链进 multimedia，非公网被忽略', async () => {
  let body;
  const fetchImpl = async (u, init) => {
    body = JSON.parse(init.body);
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, text: async () => sse([data({ type: 'text', msg: '图里是蓝色' })]) };
  };
  const c = mkClient(fetchImpl);
  const res = await c.chat({
    conversationId: 'c1', prompt: '看图',
    images: [{ url: 'https://example.com/a.png', mime: 'image/png' }, { url: 'data:image/png;base64,AAAA' }],
  });
  assert.equal(res.text, '图里是蓝色');
  assert.equal(body.multimedia.length, 1);
  assert.equal(body.multimedia[0].url, 'https://example.com/a.png');
});

test('YuanbaoWebClient.chat：401/23000 与 21007 抛可读错误', async () => {
  const c401 = mkClient(async () => ({ ok: false, status: 401, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ error: { code: 23000, message: '登录已过期，请重新登录' } }) }));
  await assert.rejects(() => c401.chat({ prompt: 'x' }), /yuanbao:login/);
  const c21007 = mkClient(async () => ({ ok: true, status: 200, headers: { get: () => 'text/event-stream' }, text: async () => sse([data({ type: 'error', msg: '回答拉取失败，正在重试', code: '21007', error: {} })]) }));
  await assert.rejects(() => c21007.chat({ prompt: 'x' }), /21007/);
});

test('YuanbaoBackend：思考档位只记不入请求、失败回滚会话状态', async () => {
  const calls = [];
  const client = {
    available: true,
    chat: async (opts) => {
      calls.push(opts);
      if (calls.length === 2) throw new Error('风控');
      return { text: '答', conversationId: opts.conversationId };
    },
  };
  const b = new YuanbaoBackend({ yuanbaoClient: client, thinking: 'fast' }, () => {});
  await b.initialize('你是 XCAI');
  assert.equal(b.setThinking('max'), 'max');
  assert.equal(b.thinking, 'max');
  await b.ask('第一句');
  const firstCid = calls[0].conversationId;
  await assert.rejects(() => b.ask('第二句'), /风控/);
  assert.equal(b.conversationId, firstCid, '请求失败后回滚到上一次成功的会话 id');
  assert.match(calls[0].prompt, /思考强度 默认/);
  assert.equal(/思考强度\s*(fast|deep|max)/.test(calls[0].prompt), false, '思考档位不进元宝请求');
  assert.ok(firstCid, '首轮生成了会话 id');
});
