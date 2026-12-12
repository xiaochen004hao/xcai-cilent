#!/usr/bin/env node
/**
 * 抓取一次真实的 GLM 流式帧结构（不打印 token）。
 *
 *   $env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
 *   node tools/capture-stream.mjs                # 默认提问
 *   node tools/capture-stream.mjs "自定义提问"    # 自定义提问
 *
 * 每帧打印：帧序号 / 顶层 status / 每个 part 的 id、status、各类 content 的文本长度与片段。
 * 末尾打印聚合结果。用于排查「回复重复」「思考段丢失」等流式聚合问题。
 * 会真实消耗一次模型调用。
 */
import { ChatGLMClient } from '../src/chatglm/client.js';

const token = process.env.CHATGLM_REFRESH_TOKEN;
if (!token) {
  console.error('请先设置 CHATGLM_REFRESH_TOKEN');
  process.exit(1);
}

const question = process.argv[2] || '用一句话说明你是什么模型，不超过 20 字。';
const client = new ChatGLMClient({
  refreshToken: token,
  model: 'glm-5.4',
  thinking: 'fast',
  persistCredentials: false,
  storageDir: '.state',
});
await client.init();
const conversation = client.createConversation({ model: 'glm-5.4', thinking: 'fast' });

let index = 0;
const result = await conversation.send(question, {
  onFrame(frame) {
    index += 1;
    const parts = Array.isArray(frame?.parts) ? frame.parts : [];
    const desc = parts.map((p) => {
      const contents = (Array.isArray(p.content) ? p.content : []).map((c) => {
        const text = c?.text || c?.content || '';
        return `${c?.type || 'text'}:${text.length}:${JSON.stringify(text.slice(0, 24))}`;
      });
      return `part(${p.id ?? '?'},${p.status ?? '?'})[${contents.join(' ')}]`;
    });
    console.log(
      `#${String(index).padStart(2, '0')} status=${frame?.status ?? '-'} conv=${frame?.conversation_id ?? '-'} ${desc.join(' ')}`
    );
  },
});

console.log('\n=== 聚合结果 ===');
console.log(JSON.stringify(
  {
    text: result.text,
    textLength: result.text.length,
    reasoningLength: result.reasoning.length,
    conversationId: result.conversationId,
    historyId: result.historyId,
    parts: (result.parts || []).map((p) => ({
      id: p.id,
      status: p.status,
      textLen: (p.text || '').length,
      reasoningLen: (p.reasoning || '').length,
      head: (p.text || '').slice(0, 40),
    })),
  },
  null,
  2
));
