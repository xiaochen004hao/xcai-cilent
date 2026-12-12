#!/usr/bin/env node
/**
 * 抓 chatglm.cn 网页端"发一条消息"时的真实请求：
 * 用 CDP 在页面上真的发一条（默认「测试一下」），同时监听网络。
 *
 * 只读用途：不修改页面代码，只模拟一次输入+发送。
 * 用法：node tools/capture-and-send.mjs ["自定义文本"] [监听秒数]
 */
import { setTimeout as delay } from 'node:timers/promises';

const TEXT = process.argv[2] || '测试一下';
const DURATION_MS = Number(process.argv[3] || 60) * 1000;

const CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';

/** Edge 的调试端点只允许单连接，上一个连接刚关闭时要等一会儿才能再连 → 重试 */
let ws;
for (let attempt = 1; attempt <= 5; attempt += 1) {
  ws = new WebSocket(CDP_URL);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('连接被拒（确认已勾选 Allow remote debugging）')), { once: true });
      setTimeout(() => reject(new Error('连接超时')), 5000);
    });
    break;
  } catch (e) {
    console.log(`CDP 第 ${attempt} 次连接失败：${e.message}`);
    try { ws.close(); } catch { /* ignore */ }
    if (attempt === 5) throw new Error('连不上浏览器调试端口');
    await delay(2500);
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

let count = 0;
let sessionId = '';

ws.addEventListener('message', (ev) => {
  let msg;
  try { msg = JSON.parse(String(ev.data)); } catch { return; }
  if (msg.id && cbs.has(msg.id)) {
    const { resolve, reject } = cbs.get(msg.id);
    cbs.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    return;
  }
  if (msg.method !== 'Network.requestWillBeSent') return;
  const url = msg.params.request?.url || '';
  if (!/chatglm\.cn/.test(url) || /\/frontend\//.test(url)) return;   // 跳过埋点
  if (!/stream|agent|assistant|chat|conversation/i.test(url)) return;

  const req = msg.params.request;
  const h = req.headers || {};
  const pick = {};
  for (const k of ['authorization', 'content-type', 'x-sign', 'x-nonce', 'x-timestamp',
    'x-app-version', 'x-device-id', 'x-request-id', 'x-exp-groups', 'cookie']) {
    const key = Object.keys(h).find((x) => x.toLowerCase() === k);
    if (key) {
      const v = String(h[key]);
      pick[key] = v.length > 40 ? `${v.slice(0, 14)}…${v.slice(-4)}(len=${v.length})` : v;
    }
  }
  count += 1;
  console.log(`\n#${count} ${req.method} ${url.split('?')[0]}`);
  if (url.includes('?')) console.log('  query:', url.slice(url.indexOf('?') + 1).slice(0, 240));
  console.log('  headers:', JSON.stringify(pick, null, 2));
  if (req.postData) {
    try {
      const obj = JSON.parse(req.postData);
      if (Array.isArray(obj.messages)) {
        obj.messages = obj.messages.map((m) => ({
          ...m,
          content: Array.isArray(m.content)
            ? m.content.map((c) => ({ ...c, text: typeof c.text === 'string' ? `${c.text.slice(0, 200)}${c.text.length > 200 ? `…(${c.text.length}字)` : ''}` : c.text }))
            : m.content,
        }));
      }
      console.log('  body:', JSON.stringify(obj, null, 2).slice(0, 4000));
    } catch {
      console.log('  body(raw):', String(req.postData).slice(0, 1500));
    }
  }
});

const { targetInfos = [] } = await send('Target.getTargets');
const page = targetInfos.find((t) => t.type === 'page' && /chatglm\.cn\/chat/.test(t.url || ''));
if (!page) {
  console.log('没找到 chatglm.cn 的对话页');
  process.exit(2);
}
({ sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true }));
await send('Network.enable', { maxPostDataSize: 262144 }, sessionId);

// 输入并发送
const focused = await send('Runtime.evaluate', {
  expression: `(() => {
    const el = document.querySelector('[contenteditable="true"]') || document.querySelector('textarea');
    if (!el) return 'no-input';
    el.focus();
    return 'focused:' + el.tagName;
  })()`,
  returnByValue: true,
}, sessionId);
console.log('输入框:', focused.result.value);
if (String(focused.result.value).startsWith('no-input')) process.exit(3);

await send('Input.insertText', { text: TEXT }, sessionId);
await delay(400);

const clicked = await send('Runtime.evaluate', {
  expression: `(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find((x) => /发送|send/i.test((x.getAttribute('aria-label') || '') + ' ' + (x.className || '')) && !x.disabled);
    if (b) { b.click(); return 'clicked'; }
    return 'no-button';
  })()`,
  returnByValue: true,
}, sessionId);
console.log('发送按钮:', clicked.result.value);

// 按钮找不到就用回车
if (clicked.result.value === 'no-button') {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId);
  console.log('已用回车发送');
}

console.log(`\n已发送「${TEXT}」，监听 ${DURATION_MS / 1000} 秒…`);
await delay(DURATION_MS);
try { ws.close(); } catch { /* ignore */ }
console.log(`\n共抓到 ${count} 条业务请求。`);
