#!/usr/bin/env node
/**
 * 探测 chatglm 的 assistant/stream 是否接受图片输入（多模态）。
 *
 * 如果接受，KukeChat 收到的 <img src> 就能直接喂给 GLM -> 机器人真的"看得见"图片；
 * 如果不接受，就只能告诉模型"对方发了图"（当前实现）。
 *
 * 用法：node tools/probe-vision.mjs
 */
import { ChatGLMClient } from '../src/chatglm/client.js';
import { ENDPOINTS, ASSISTANT_MAIN, DEFAULT_MODEL } from '../src/chatglm/constants.js';
import { consumeStream } from '../src/chatglm/sse.js';
import { loadConfig } from '../src/config.js';

const cfg = loadConfig();
const client = new ChatGLMClient({
  refreshToken: cfg.chatglmRefreshToken,
  storageDir: cfg.storageDir,
  autoSave: false,
  model: cfg.model,
});
await client.init();

// 公网可直接访问的小图（百度 logo），用来测"图片能不能被服务端取到并理解"
const IMAGE_URL = 'https://www.baidu.com/img/flexible/logo/pc/result.png';

async function trySend(content, label) {
  const body = {
    assistant_id: ASSISTANT_MAIN,
    conversation_id: '',
    project_id: '',
    chat_type: 'user_chat',
    meta_data: {
      cogview: { rm_label_watermark: false },
      is_test: false,
      input_question_type: 'xxxx',
      channel: '',
      draft_id: '',
      chat_mode: '',
      reasoning_effort: '',
      selected_model: DEFAULT_MODEL,
      is_networking: false,
      quote_log_id: '',
      platform: 'pc',
    },
    messages: [{ role: 'user', content }],
  };
  try {
    const res = await client.http.stream(ENDPOINTS.stream, body, {});
    const result = await consumeStream(res.body, {});
    console.log(`\n=== ${label} ===`);
    console.log('回复:', String(result.text || '').slice(0, 300) || '（空）');
    return result;
  } catch (e) {
    console.log(`\n=== ${label} ===`);
    console.log('失败:', e.message);
    return null;
  }
}

console.log(`探测 endpoint: ${ENDPOINTS.stream}`);
console.log(`测试图片: ${IMAGE_URL}`);

// A: 标准 OpenAI 风格 image_url
await trySend([
  { type: 'image_url', image_url: { url: IMAGE_URL } },
  { type: 'text', text: '这张图里是什么？一句话。' },
], 'A: image_url（OpenAI 风格）');

// B: 纯字符串 URL 的 image_url
await trySend([
  { type: 'image_url', image_url: IMAGE_URL },
  { type: 'text', text: '这张图里是什么？一句话。' },
], 'B: image_url 直接给字符串');

// C: chatglm 可能用的 image 类型
await trySend([
  { type: 'image', image_url: IMAGE_URL },
  { type: 'text', text: '这张图里是什么？一句话。' },
], 'C: type=image');
