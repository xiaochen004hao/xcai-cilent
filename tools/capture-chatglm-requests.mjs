#!/usr/bin/env node
/**
 * 抓 chatglm.cn 网页端发消息时的真实请求（CDP 直连，只读不修改）。
 *
 * 适配 Edge/Chrome 新版「Allow remote debugging」模式：
 *   该模式禁用了 /json/list，只能连 ws://127.0.0.1:9222/devtools/browser，
 *   再用 Target.getTargets / attachToTarget(flatten) 拿会话。
 *
 * 用法：
 *   node tools/capture-chatglm-requests.mjs            # 默认监听 120 秒
 *   CAPTURE_MS=180000 node tools/capture-chatglm-requests.mjs
 * 运行后去网页里发一条消息即可。
 */
import { setTimeout as delay } from 'node:timers/promises';

const DURATION_MS = Number(process.env.CAPTURE_MS || 120000);
const PORT = Number(process.env.CDP_PORT || 9222);

function mask(v) {
  const s = String(v ?? '');
  if (!s) return s;
  if (s.length <= 28) return s;
  return `${s.slice(0, 14)}…${s.slice(-4)} (len=${s.length})`;
}

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/devtools/browser`);
// 连接 promise 必须在创建后立刻登记，否则 open 可能在 await 之前就触发而漏掉
const opened = new Promise((resolve, reject) => {
  ws.addEventListener('open', () => resolve(), { once: true });
  ws.addEventListener('error', () => reject(new Error('调试端口连接失败：请确认已勾选 Allow remote debugging')), { once: true });
  setTimeout(() => reject(new Error('连接超时')), 8000);
});

let nextId = 0;
const callbacks = new Map(); // id -> resolve
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++nextId;
  callbacks.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  setTimeout(() => {
    if (callbacks.has(id)) {
      callbacks.delete(id);
      reject(new Error(`${method} 超时`));
    }
  }, 8000);
});

const pending = new Map();
let count = 0;
let sessionId = '';

ws.addEventListener('message', (ev) => {
  let msg;
  try {
    msg = JSON.parse(String(ev.data));
  } catch {
    return;
  }

  if (msg.id && callbacks.has(msg.id)) {
    const { resolve, reject } = callbacks.get(msg.id);
    callbacks.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    return;
  }

  const { method, params } = msg;
  if (!method) return;

  if (method === 'Network.requestWillBeSent') {
    const url = params.request?.url || '';
    if (!/chatglm\.cn/.test(url)) return;
    if (!/XHR|Fetch/.test(params.type || '')) return;
    if (!/stream|conversation|message|chat|agent|assistant|upload|file/i.test(url)) return;

    const req = params.request;
    const headers = req.headers || {};
    const interesting = {};
    for (const k of ['authorization', 'content-type', 'x-sign', 'x-nonce', 'x-timestamp',
      'x-app-version', 'x-app-id', 'x-device-id', 'x-request-id', 'x-exp-groups',
      'x-client-version', 'cookie', 'origin', 'referer']) {
      const key = Object.keys(headers).find((h) => h.toLowerCase() === k);
      if (key) interesting[key] = mask(headers[key]);
    }

    count += 1;
    console.log(`\n#${count} ${req.method} ${url.split('?')[0]}`);
    const q = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    if (q) console.log('  query:', q.slice(0, 300));
    console.log('  headers:', JSON.stringify(interesting, null, 2));
    if (req.postData) {
      try {
        const obj = JSON.parse(req.postData);
        // messages 里的长文本截断，保留完整结构
        if (Array.isArray(obj.messages)) {
          obj.messages = obj.messages.map((m) => ({
            ...m,
            content: Array.isArray(m.content)
              ? m.content.map((c) => ({
                ...c,
                text: typeof c.text === 'string'
                  ? `${c.text.slice(0, 160)}${c.text.length > 160 ? `…(${c.text.length}字)` : ''}`
                  : c.text,
              }))
              : m.content,
          }));
        }
        console.log('  body:', JSON.stringify(obj, null, 2).slice(0, 3000));
      } catch {
        console.log('  body(raw):', req.postData.slice(0, 1500));
      }
    }
    pending.set(params.requestId, Date.now());
    return;
  }

  if (method === 'Network.responseReceived' && pending.has(params.requestId)) {
    const ms = Date.now() - pending.get(params.requestId);
    console.log(`  ← ${params.response.status} ${params.response.mimeType} ${ms}ms`);
    pending.delete(params.requestId);
  }
});

ws.addEventListener('error', () => {
  console.log('CDP 连接失败：请确认已勾选 Allow remote debugging');
  process.exit(1);
});

await opened;

const { targetInfos = [] } = await send('Target.getTargets');
const pages = targetInfos.filter((t) => t.type === 'page' && /chatglm\.cn/.test(t.url || ''));
if (!pages.length) {
  console.log('没找到 chatglm.cn 的标签页。当前页面：');
  for (const t of targetInfos.filter((x) => x.type === 'page')) console.log('  -', t.url);
  process.exit(2);
}

const page = pages[0];
console.log(`已连接 → ${page.url}`);
({ sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true }));
await send('Network.enable', { maxPostDataSize: 262144 }, sessionId);
await send('Page.enable', {}, sessionId);

console.log(`\n现在请在网页里发一条消息（建议：「今天有什么科技新闻」或带一张图），监听 ${Math.round(DURATION_MS / 1000)} 秒…`);

await delay(DURATION_MS);
try { ws.close(); } catch { /* ignore */ }

console.log(`\n抓包结束，共 ${count} 条相关请求。`);
if (!count) console.log('没有抓到。可能这次没发消息，或请求走的是 WebSocket/SSE 而不是 XHR。');
