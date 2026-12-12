#!/usr/bin/env node
/**
 * 从本地浏览器（已登录 chatglm.cn）读取最新的 refresh_token，写入项目 .env。
 *
 * 为什么需要：chatglm 每次刷新都会轮换 refresh_token，旧的随即作废。
 * 浏览器里那份是当前有效的，省得你手动复制（也不经过剪贴板/对话）。
 *
 * 安全：只写入本机 .env（已 gitignore），**不打印 token 内容**，只打印长度与前后各 4 位。
 *
 * 用法：node tools/import-token-from-browser.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { ROOT } from '../src/config.js';

const CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';

let ws;
for (let attempt = 1; attempt <= 5; attempt += 1) {
  ws = new WebSocket(CDP_URL);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('连接被拒')), { once: true });
      setTimeout(() => reject(new Error('超时')), 5000);
    });
    break;
  } catch (e) {
    try { ws.close(); } catch { /* ignore */ }
    if (attempt === 5) {
      console.error('连不上浏览器调试端口。请在 Edge 打开 edge://inspect/#remote-debugging 并勾选 Allow remote debugging');
      process.exit(1);
    }
    await delay(2000);
  }
}

let nextId = 0;
const cbs = new Map();
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++nextId;
  cbs.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  setTimeout(() => { if (cbs.has(id)) { cbs.delete(id); reject(new Error(`${method} 超时`)); } }, 10000);
});
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (!msg.id || !cbs.has(msg.id)) return;
  const { resolve, reject } = cbs.get(msg.id);
  cbs.delete(msg.id);
  msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
});

const { targetInfos = [] } = await send('Target.getTargets');
const page = targetInfos.find((t) => t.type === 'page' && /chatglm\.cn/.test(t.url || ''));
if (!page) {
  console.error('没找到 chatglm.cn 的标签页，请先在浏览器打开并登录 https://chatglm.cn');
  process.exit(2);
}
const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
await send('Network.enable', {}, sessionId);
const { cookies = [] } = await send('Network.getAllCookies', {}, sessionId);

const cookieMap = Object.fromEntries(cookies.map((c) => [c.name, c.value]));
const refresh = cookieMap.chatglm_refresh_token || '';
const userId = cookieMap.chatglm_user_id || '';
const deviceId = cookieMap.chatglm_device_id || cookieMap.chatglm_deid || '';

if (!refresh) {
  console.error('浏览器里没有 chatglm_refresh_token，请确认这个 Edge 已登录 chatglm.cn');
  process.exit(3);
}

// 校验一下 JWT 类型与有效期（不打印内容）
try {
  const payload = JSON.parse(Buffer.from(refresh.split('.')[1], 'base64url').toString('utf8'));
  const exp = payload.exp ? new Date(payload.exp * 1000) : null;
  console.log(`浏览器里的 refresh_token: type=${payload.type} 长度=${refresh.length} 尾4=${refresh.slice(-4)}`);
  if (exp) console.log(`有效期至 ${exp.toISOString()}${Date.now() > exp.getTime() ? '（已过期）' : ''}`);
} catch {
  console.log(`refresh_token 长度=${refresh.length}（非 JWT 或格式异常）`);
}

const envPath = path.join(ROOT, '.env');
let env = '';
try {
  env = await readFile(envPath, 'utf8');
} catch {
  env = '';
}

const setKey = (text, key, value) => {
  if (!value) return text;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, `${key}=${value}`);
  return `${text.trimEnd()}\n${key}=${value}\n`;
};

env = setKey(env, 'CHATGLM_REFRESH_TOKEN', refresh);
if (!/XCAI_PERSIST_CREDENTIALS=/.test(env)) env = setKey(env, 'XCAI_PERSIST_CREDENTIALS', 'true');

await writeFile(envPath, env, 'utf8');
console.log(`\n已写入 ${envPath}（CHATGLM_REFRESH_TOKEN，未打印内容）`);
console.log('下一步：node src/cli.js');
ws.close();
