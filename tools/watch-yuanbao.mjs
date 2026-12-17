#!/usr/bin/env node
/** 临时监听 Edge 中元宝标签页的网络请求（分析鉴权头与聊天请求体） */
import { appendFileSync } from 'node:fs';
import WebSocket from 'ws';
const cdpUrl = process.env.XCAI_EDGE_CDP || 'ws://localhost:9222/devtools/browser';
const logFile = process.env.WATCH_OUT || 'C:/Users/asus/AppData/Local/Temp/yb-watch.log';
const durMs = Number(process.env.WATCH_MS || 180000);
const log = (s) => { appendFileSync(logFile, `[${new Date().toISOString()}] ${s}\n`); };
const ws = new WebSocket(cdpUrl, { handshakeTimeout: 30000 });
let nextId = 0; const pending = new Map();
ws.on('message', (data) => {
  let msg; try { msg = JSON.parse(String(data)); } catch { return; }
  if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); p(msg.result); return; }
  if (msg.method === 'Network.requestWillBeSent') {
    const r = msg.params?.request || {}; const u = r.url || '';
    if (!/yuanbao\.tencent\.com/.test(u) || !/\/api\//.test(u)) return;
    if (/\.(png|jpg|svg|css|js)(\?|$)/.test(u)) return;
    let body = r.postData || '';
    if (body.length > 4000) body = body.slice(0, 1000) + `...(${body.length})...` + body.slice(-1000);
    log(`>>> ${r.method} ${u}\nHEADERS=${JSON.stringify(r.headers)}\nBODY=${body}`);
  } else if (msg.method === 'Network.responseReceived') {
    const r = msg.params?.response || {}; const u = r.url || '';
    if (!/yuanbao\.tencent\.com/.test(u) || !/\/api\//.test(u)) return;
    if (/\/api\/chat\//.test(u)) log(`<<< ${r.status} ${u}`);
  }
});
await new Promise((res, rej) => { ws.once('open', res); ws.once('error', (e) => rej(new Error('CDP: ' + e.message))); });
const send = (method, params = {}, sessionId) => new Promise((res) => { const id = ++nextId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const { targetInfos = [] } = await send('Target.getTargets');
const pages = targetInfos.filter((t) => t.type === 'page' && /yuanbao\.tencent\.com/.test(t.url || ''));
log('pages: ' + pages.map((p) => p.url).join(' | '));
for (const page of pages) {
  const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  await send('Network.enable', { maxPostDataSize: 0 }, sessionId);
  log('attached ' + page.url);
}
log(`watching ${Math.round(durMs / 1000)}s -> ${logFile}`);
setTimeout(() => { try { ws.close(); } catch {} process.exit(0); }, durMs);
