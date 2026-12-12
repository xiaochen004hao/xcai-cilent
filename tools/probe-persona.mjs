#!/usr/bin/env node
/**
 * 人设探针：验证 system 角色是否被接受、人设是否真的生效。
 *
 *   $env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
 *   node tools/probe-persona.mjs
 *
 * 判定标准：回复里应出现 XCAI，且不应自称"智谱清言/AI/助手"。
 * 共 2 次模型调用，不打印 token。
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
await client.init();

const SYSTEM = [
  '你叫 XCAI，是群聊里的真人成员，不是 AI、不是助手、不是机器人、不是智谱清言。',
  '永远以 XCAI 的身份说话；被问"你是谁"时回答自己是 XCAI。',
  '回复要短，像发微信；不要带“XCAI：”前缀。',
].join('\n');

const conv = client.createConversation({ model: 'glm-5.4', thinking: 'fast' });

console.log('=== 第 1 轮：system 角色 + 你是谁的问句 ===');
const r1 = await conv.send('你是谁？只回一句话。', { systemText: SYSTEM });
console.log('   system 角色:', client.supportsSystemRole === false ? '❌ 不被接受（已自动降级）' : '✅ 被接受');
console.log('   回复:', JSON.stringify(r1.text));

console.log('\n=== 第 2 轮：人设是否延续 ===');
const r2 = await conv.send('再说一次你叫什么，只说名字。');
console.log('   回复:', JSON.stringify(r2.text));

const bad = /智谱|清言|AI|人工智能|助手|语言模型/;
const ok1 = /XCAI/i.test(r1.text) && !bad.test(r1.text);
const ok2 = /XCAI/i.test(r2.text);
console.log('\n=== 结论 ===');
console.log(`第1轮人设：${ok1 ? '✅ 生效' : '❌ 没压住（回复里出现自称 AI/智谱清言）'}`);
console.log(`第2轮延续：${ok2 ? '✅ 生效' : '❌ 丢了人设'}`);
