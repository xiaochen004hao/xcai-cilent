#!/usr/bin/env node
/** 临时监听 Edge 中 qianwen.com 标签页的网络请求（用于分析图片上传/聊天请求格式） */
import { appendFileSync } from 'node:fs';
import WebSocket from 'ws';

const cdpUrl = process.env.XCAI_QIANWEN_EDGE_CDP || 'ws://localhost:9222/devtools/browser';
const logFile = process.env.WATCH_OUT || 'C:/Users/asus/AppData/Local/Temp/qw-watch.log';
const durMs = Number(process.env.WATCH_MS || 240000);
const log = (s) => { const line = `[${new Date().toISOString()}] ${s}\n`; appendFileSync(logFile, line); console.log(line.trim()); };

const ws = new WebSocket(cdpUrl, { handshakeTimeout: 30000 });
let nextId = 0;
const pending = new Map();
ws.on('message', (data) => {
  let msg; try { msg = JSON.parse(String(data)); } catch { return; }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id); pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error))); else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'Network.requestWillBeSent') {
    const r = msg.params?.request || {};
    const u = r.url || '';
    if (!/qianwen\.com|quark\.cn/.test(u) || !/\/api\/|\/1\/|upload|oss/i.test(u)) return;
    let body = '';
    if (r.postData) {
      body = r.postData;
      if ((r.postData || '').length > 400000) body = r.postData.slice(0, 300) + `...(${r.postData.length} chars)...`;
      else if ((r.postData || '').length > 4000) body = r.postData.slice(0, 1500) + `...(${r.postData.length} chars)...` + r.postData.slice(-1500);
    }
    log(`>>> ${r.method} ${u}\n    REQID=${msg.params.requestId}\n    HEADERS=${JSON.stringify(r.headers)}\n    BODY=${body}`);
  } else if (msg.method === 'Network.responseReceived') {
    const r = msg.params?.response || {};
    const u = r.url || '';
    if (!/qianwen\.com/.test(u) || !/\/api\/|\/1\/|upload|oss/i.test(u)) return;
    log(`<<< ${r.status} ${u}\n    REQID=${msg.params.requestId}`);
  }
});
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', (e) => reject(new Error('CDP 连接失败: ' + e.message)));
});
const send = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
  const id = ++nextId;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' 超时')); }, timeoutMs);
  pending.set(id, { resolve, reject, timer });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const { targetInfos = [] } = await send('Target.getTargets');
const pages = targetInfos.filter((t) => t.type === 'page' && /qianwen\.com/.test(t.url || ''));
log(`目标标签页(${pages.length}): ${pages.map((p) => p.url).join(' | ')}`);
if (!pages.length) { log('没有 qianwen.com 标签页'); process.exit(1); }
for (const page of pages) {
  const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  await send('Network.enable', { maxPostDataSize: 0, maxResourceBufferSize: 50 * 1024 * 1024, maxTotalBufferSize: 100 * 1024 * 1024 }, sessionId);
  log(`已附加到页面 ${page.url} (session ${sessionId})，等待请求…`);
}
log(`监听中，${Math.round(durMs / 1000)} 秒… → ${logFile}`);
setTimeout(() => { try { ws.close(); } catch {} process.exit(0); }, durMs);
