#!/usr/bin/env node
/**
 * 导出千问国内版（www.qianwen.com）登录凭证到 .state/qianwen-session.json。
 *
 * 靠真实 Edge 的远程调试端口（edge://inspect/#remote-debugging 开启 → ws://localhost:9222）：
 *   - Cookie：tongyi_sso_ticket 等（有效期以月计）
 *   - XSRF-TOKEN：chat2-api.qianwen.com 的 XSRF
 *   - 用户 id：页面 localStorage 里的 modelSelectionUserId
 *   - 设备 id：www.qianwen.com 的 b-user-id Cookie
 *
 * 用法：npm run qianwen:login
 * 环境变量：XCAI_QIANWEN_EDGE_CDP（默认 ws://localhost:9222/devtools/browser）
 *          XCAI_QIANWEN_SESSION_FILE（默认 .state/qianwen-session.json）
 */
import { mkdir, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

function say(msg) { if (!args.has('--quiet')) console.log(msg); }

async function main() {
  const cdpUrl = process.env.XCAI_QIANWEN_EDGE_CDP || 'ws://localhost:9222/devtools/browser';
  const outFile = process.env.XCAI_QIANWEN_SESSION_FILE
    ? (path.isAbsolute(process.env.XCAI_QIANWEN_SESSION_FILE) ? process.env.XCAI_QIANWEN_SESSION_FILE : path.resolve(ROOT, process.env.XCAI_QIANWEN_SESSION_FILE))
    : path.join(ROOT, '.state', 'qianwen-session.json');

  const ws = new WebSocket(cdpUrl, { handshakeTimeout: 15000 });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.terminate(); } catch {} reject(new Error('连接 Edge 调试端口超时（确认 edge://inspect/#remote-debugging 已开启）')); }, 16000);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('error', (e) => { clearTimeout(timer); reject(new Error(`连不上 Edge 调试端口 ${cdpUrl}：${e.message}`)); });
  });

  let nextId = 0;
  const pending = new Map();
  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg.id || !pending.has(msg.id)) return;
    const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error))); else p.resolve(msg.result);
  });
  const send = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  try {
    const { targetInfos = [] } = await send('Target.getTargets');
    const isQianwen = (u) => { try { return /(^|\.)qianwen\.com$/.test(new URL(u).hostname); } catch { return false; } };
    const page = targetInfos.find((t) => t.type === 'page' && isQianwen(t.url || ''));
    if (!page) throw new Error('Edge 里没有打开 https://www.qianwen.com 标签页（打开并保持登录后重试）');
    const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });

    const { cookies = [] } = await send('Network.getAllCookies', {}, sessionId);
    const qc = cookies.filter((c) => /(^|\.)qianwen\.com$/.test(c.domain));
    const xsrf = qc.find((c) => c.name === 'XSRF-TOKEN' && c.domain === 'chat2-api.qianwen.com')?.value
      || qc.find((c) => c.name === 'XSRF-TOKEN')?.value || '';
    const deviceId = qc.find((c) => c.name === 'b-user-id' && c.domain === 'www.qianwen.com')?.value || '';
    // Cookie 头：保留业务 Cookie；XSRF-TOKEN 只留 chat2-api 的；去除 name+value 重复项
    const seen = new Set();
    const pairs = [];
    for (const c of qc) {
      if (!c.name || !c.value) continue;
      if (c.name === 'XSRF-TOKEN' && c.domain !== 'chat2-api.qianwen.com') continue;
      const key = `${c.name}=${c.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(key);
    }
    const cookie = pairs.join('; ');

    const evalRes = await send('Runtime.evaluate', {
      expression: `(() => {
        try {
          for (let i = 0; i < localStorage.length; i += 1) {
            const v = String(localStorage.getItem(localStorage.key(i)) || '');
            const m = v.match(/"modelSelectionUserId"\\s*:\\s*"?(\\d{6,})"?/);
            if (m) return m[1];
          }
          for (let i = 0; i < localStorage.length; i += 1) {
            const v = String(localStorage.getItem(localStorage.key(i)) || '');
            const m = v.match(/\\b(17\\d{17})\\b/);
            if (m) return m[1];
          }
        } catch {}
        return '';
      })()`,
      returnByValue: true,
    }, sessionId);
    const userId = String(evalRes?.result?.value || '').trim();

    if (!cookie || !xsrf || !deviceId || !userId) {
      throw new Error(`导出不完整：cookie=${cookie.length}字 xsrf=${Boolean(xsrf)} deviceId=${Boolean(deviceId)} userId=${Boolean(userId)}（确认已登录 www.qianwen.com 并刷新页面）`);
    }
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, JSON.stringify({ cookie, xsrfToken: xsrf, userId, deviceId, savedAt: new Date().toISOString() }, null, 2), 'utf8');
    try { await chmod(outFile, 0o600); } catch { /* ignore */ }
    say(`✅ 已导出千问国内版会话 → ${outFile}`);
    say(`   Cookie ${cookie.length} 字符（${pairs.length} 项） · XSRF ${xsrf.slice(0, 8)}… · 用户 ${userId.slice(0, 5)}…${userId.slice(-3)} · 设备 ${deviceId.slice(0, 8)}…`);
  } finally {
    try { ws.close(); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  process.exit(1);
});
