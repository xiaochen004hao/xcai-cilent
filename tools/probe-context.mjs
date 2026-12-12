#!/usr/bin/env node
/**
 * 多轮上下文探针：判断 GLM 网页接口是否真的按 conversation_id 维持上下文。
 *
 *   $env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
 *   node tools/probe-context.mjs
 *
 * 三个变体，每个都先"记住数字 42"再问"刚才我说的数字是多少"：
 *   A 只发新消息 + conversation_id（当前实现）
 *   B conversation_id + messages 里附带上一轮 user/assistant（本地历史兜底）
 *   C 与 A 相同，但两轮之间等 2 秒（排查是否创建后上下文还没落库）
 *
 * 只有 6 次模型调用。结论会直接告诉你该用哪种方式。
 * 不打印 token。
 */
import { ChatGLMClient } from '../src/chatglm/client.js';

const token = process.env.CHATGLM_REFRESH_TOKEN;
if (!token) {
  console.error('请先设置 CHATGLM_REFRESH_TOKEN');
  process.exit(1);
}

const client = new ChatGLMClient({
  refreshToken: token,
  model: 'glm-5.4',
  thinking: 'fast',
  persistCredentials: false,
  storageDir: '.state',
});

// 拦截请求体，确认实际发出的 conversation_id / messages 条数
const origFetch = client.http._fetch.bind(client.http);
client.http._fetch = async (url, init = {}) => {
  if (String(url).includes('/assistant/stream') && init.body) {
    try {
      const body = JSON.parse(init.body);
      console.log(
        `     请求 cid=${JSON.stringify(body.conversation_id)} asid=${JSON.stringify(body.assistant_id)} messages=${body.messages?.length} 末条长度=${
          body.messages?.slice(-1)[0]?.content?.[0]?.text?.length
        }`
      );
    } catch {}
  }
  return origFetch(url, init);
};

await client.init();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(variant) {
  const conv = client.createConversation({ model: 'glm-5.4', thinking: 'fast' });
  console.log(`\n=== 变体 ${variant} ===`);
  const r1 = await conv.send('请记住这个数字：42。只回复"收到"。');
  console.log('   第1轮 cid:', conv.id || '(空)', '回复:', JSON.stringify(r1.text.slice(0, 40)));

  if (variant === 'C') await sleep(2000);

  const opts = { thinking: 'fast', model: 'glm-5.4' };
  if (variant === 'B') {
    opts.history = [
      { role: 'user', text: '请记住这个数字：42。只回复"收到"。' },
      { role: 'assistant', text: r1.text },
    ];
  }
  const r2 = await conv.send('我刚才让你记住的数字是多少？只回数字。', opts);
  const ok = /42/.test(r2.text);
  console.log('   第2轮 cid:', conv.id || '(空)', '回复:', JSON.stringify(r2.text.slice(0, 60)));
  console.log(`   → ${ok ? '✅ 记得（42）' : '❌ 没有上下文'}`);
  return ok;
}

const a = await run('A');
const b = await run('B');
const c = await run('C');

console.log('\n=== 结论 ===');
console.log(`A 只靠 conversation_id：${a ? '✅ 可用' : '❌ 不可用'}`);
console.log(`B 携带历史消息：${b ? '✅ 可用' : '❌ 不可用'}`);
console.log(`C 延迟 2 秒再问：${c ? '✅ 可用（疑似创建后上下文未及时落库）' : '❌ 不可用'}`);
console.log(
  a
    ? '\n用默认实现即可（无需携带历史）。'
    : b
    ? '\n需要让后端把历史轮次随请求发送（GLMBackend 需要保存 transcript）。'
    : '\n两种都不行：可能需要改用 /chatglm/agent-api/stream 端点或调整请求体字段。'
);
