#!/usr/bin/env node
/**
 * 验证 chatglm 的图片上传接口（网页发图的第一步）：
 *   POST /chatglm/productivity-api/file/chat_upload   (multipart)
 * 网页端 bundle 里是 form.append("file", f) + from=claw + assistant_id。
 * 这里只上传、不发送消息，打印响应结构（不含 token）。
 *
 * 用法：node tools/probe-chat-upload.mjs [本地图片路径]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ChatGLMClient } from '../src/chatglm/client.js';
import { ASSISTANT_MAIN } from '../src/chatglm/constants.js';
import { loadConfig } from '../src/config.js';

const IMAGE = process.argv[2]
  || 'C:/Users/asus/.workbuddy/clipboard-images/clipboard-2026-12-12T10-28-37-330Z-128c0903.png';

const cfg = loadConfig();
const client = new ChatGLMClient({ refreshToken: cfg.chatglmRefreshToken, autoSave: false, storageDir: cfg.storageDir });
await client.init();

const buf = await readFile(IMAGE);
console.log(`图片: ${path.basename(IMAGE)} ${(buf.length / 1024).toFixed(0)} KB`);

async function tryUpload(label, buildForm) {
  const form = new FormData();
  buildForm(form);
  const url = 'https://chatglm.cn/chatglm/productivity-api/file/chat_upload';
  // 复用手写签名头（uploadFile 走 multipart，不能让 fetch 设 Content-Type）
  const headers = client.http._buildHeaders({ body: undefined, extra: {} });
  delete headers['Content-Type'];
  try {
    const res = await client.http._fetch(url, { method: 'POST', headers, body: form });
    const text = await res.text();
    console.log(`\n=== ${label} ===`);
    console.log('HTTP', res.status);
    console.log(text.slice(0, 900));
    return { status: res.status, text };
  } catch (e) {
    console.log(`\n=== ${label} ===`);
    console.log('失败:', e.message);
    return null;
  }
}

const blob = () => new Blob([buf]);
const name = path.basename(IMAGE);

// A: bundle 里的写法（file + from + assistant_id）
await tryUpload('A: file + from=claw + assistant_id', (f) => {
  f.append('file', blob(), name);
  f.append('from', 'claw');
  f.append('assistant_id', ASSISTANT_MAIN);
});

// B: 只给 file
await tryUpload('B: 仅 file', (f) => {
  f.append('file', blob(), name);
});
