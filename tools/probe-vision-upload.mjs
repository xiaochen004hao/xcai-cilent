#!/usr/bin/env node
/**
 * 验证 GLM 多模态：上传一张本地图片 → 带图提问 → 看模型能否描述图片内容。
 *
 * 用法：node tools/probe-vision-upload.mjs [本地图片路径]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ChatGLMClient } from '../src/chatglm/client.js';
import { loadConfig } from '../src/config.js';

const IMAGE = process.argv[2]
  || 'C:/Users/asus/.workbuddy/clipboard-images/clipboard-2026-12-12T10-28-37-330Z-128c0903.png';

const cfg = loadConfig();
const client = new ChatGLMClient({
  refreshToken: cfg.chatglmRefreshToken,
  storageDir: cfg.storageDir,
  autoSave: false,
  model: cfg.model,
});
await client.init();

const buf = await readFile(IMAGE);
console.log(`图片: ${path.basename(IMAGE)} ${(buf.length / 1024).toFixed(0)}KB`);

const up = await client.uploadFile(buf, path.basename(IMAGE));
console.log('上传成功 file_id:', up.file_id, '| type:', up.file_type, '| size:', up.file_size);

const conv = client.createConversation({ model: cfg.model, thinking: 'fast' });
const reply = await conv.send('这张图里是什么？用一句话描述你看到的画面内容。', { images: [up] });

console.log('\n=== 模型回复 ===');
console.log(String(reply.text || '（空）').slice(0, 600));
console.log('\n结论:', /(图|画面|截图|文字|界面|人物|颜色|显示)/.test(reply.text || '')
  ? '✅ 看起来模型确实读到了图片'
  : '❓ 回复里没有明显的"看图"痕迹，需要人工确认');
