#!/usr/bin/env node
/**
 * 导出腾讯元宝（yuanbao.tencent.com）DeepSeek 思考模式的请求凭证到 .state/yuanbao-session.json。
 *
 * 元宝的鉴权除了登录 Cookie，还需要浏览器 qimei SDK 生成的 X-Uskey / X-Timestamp /
 * X-Bus-Params-Md5 等设备签名头（与设备指纹 _qimei_h38 绑定，Node 侧难以复现）。
 * 因此本工具通过真实 Edge 远程调试端口（edge://inspect/#remote-debugging → ws://localhost:9222），
 * **被动抓取一条浏览器自己发出的 /api/chat 请求头快照**（不会篡改设备指纹、不会调签名 SDK），
 * 之后机器人原样复用这组头（实测十几分钟内有效；失效后重新在浏览器验证并重跑本命令即可）。
 *
 * 默认会往输入框填一句短测试消息并点发送来触发一条新请求；若不想自动发送，加 --passive
 * 后手动在元宝页面发一句即可。
 *
 * 用法：npm run yuanbao:login [-- --passive]
 * 环境变量：XCAI_YUANBAO_EDGE_CDP（默认 ws://localhost:9222/devtools/browser）
 *          XCAI_YUANBAO_SESSION_FILE（默认 .state/yuanbao-session.json）
 */
import { mkdir, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const say = (m) => { if (!args.has('--quiet')) console.log(m); };

async function main() {
  const cdpUrl = process.env.XCAI_YUANBAO_EDGE_CDP || 'ws://localhost:9222/devtools/browser';
  const outFile = process.env.XCAI_YUANBAO_SESSION_FILE
    ? (path.isAbsolute(process.env.XCAI_YUANBAO_SESSION_FILE) ? process.env.XCAI_YUANBAO_SESSION_FILE : path.resolve(ROOT, process.env.XCAI_YUANBAO_SESSION_FILE))
    : path.join(ROOT, '.state', 'yuanbao-session.json');
  const waitMs = Number(process.env.YUANBAO_LOGIN_WAIT_MS || 45000);

  const ws = new WebSocket(cdpUrl, { handshakeTimeout: 15000 });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { ws.terminate(); } catch {} reject(new Error('连接 Edge 调试端口超时（确认 edge://inspect/#remote-debugging 已开启）')); }, 16000);
    ws.once('open', () => { clearTimeout(t); resolve(); });
    ws.once('error', (e) => { clearTimeout(t); reject(new Error(`连不上 Edge 调试端口 ${cdpUrl}：${e.message}`)); });
  });

  let nextId = 0;
  const pending = new Map();
  let captured = null;
  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error))); else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Network.requestWillBeSent') {
      const r = msg.params?.request || {};
      if (r.method === 'POST' && /yuanbao\.tencent\.com\/api\/chat\//.test(r.url || '')) {
        let body = {}; try { body = JSON.parse(r.postData || '{}'); } catch {}
        if (r.headers?.['X-Uskey']) captured = { url: r.url, headers: r.headers, body };
      }
    }
  });
  const send = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer: t });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  try {
    const { targetInfos = [] } = await send('Target.getTargets');
    const isYuanbao = (u) => { try { return /(^|\.)yuanbao\.tencent\.com$/.test(new URL(u).hostname); } catch { return false; } };
    const page = targetInfos.find((t) => t.type === 'page' && isYuanbao(t.url || '') && (t.url || '').includes('/chat/'));
    if (!page) throw new Error('Edge 里没有打开元宝聊天页（https://yuanbao.tencent.com/chat/…），打开并保持登录后重试；若跳到账号申诉页请先完成验证');
    const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await send('Network.enable', { maxPostDataSize: 0 }, sessionId);

    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
      return r?.result?.value;
    };
    // 完整 Cookie（含 hy_token / hy_user / _qimei_*）
    const { cookies = [] } = await send('Network.getCookies', { urls: ['https://yuanbao.tencent.com/'] }, sessionId);
    const seen = new Set();
    const pairs = [];
    for (const c of cookies) {
      if (!c.name) continue;
      const key = `${c.name}=${c.value ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(key);
    }
    const cookie = pairs.join('; ');

    if (!args.has('--passive')) {
      // 用页面自身输入框发一句短消息触发一次真实 /api/chat 请求（绝对不碰 qimei SDK 与指纹）
      const injected = await ev(`(() => {
        const el = document.querySelector('.ql-editor') || document.querySelector('[contenteditable="true"]');
        if (!el) return false;
        el.focus();
        document.execCommand('insertText', false, '测试：只回OK');
        el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        return true;
      })()`);
      if (injected) {
        await new Promise((r) => setTimeout(r, 400));
        await ev(`(() => { const b = document.querySelector('#yuanbao-send-btn') || document.querySelector('[class*="send-btn"]'); if (b) b.click(); return Boolean(b); })()`);
        say('已在元宝页面发送一条测试消息，等待抓取真实请求头…');
      } else {
        say('未能自动定位输入框，请在元宝页面手动发一句话…');
      }
    } else {
      say('被动模式：请在元宝页面手动发送一句话…');
    }

    const deadline = Date.now() + waitMs;
    while (!captured && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    if (!captured) throw new Error('没有抓到 /api/chat 请求：确认元宝页面已登录、不在账号申诉页，且发了一条消息（可加 --passive 手动发送）');

    const headers = { ...captured.headers };
    delete headers.cookie; // 用下面拼好的完整 cookie
    const body = captured.body || {};
    const save = {
      cookie,
      headers,
      agentId: body.agentId || 'naQivTmsDa',
      projectId: body.projectId || '',
      chatModelId: body.chatModelId || 'deep_seek',
      savedAt: new Date().toISOString(),
    };
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, JSON.stringify(save, null, 2), 'utf8');
    try { await chmod(outFile, 0o600); } catch { /* ignore */ }
    say(`✅ 已导出元宝请求凭证 → ${outFile}`);
    say(`   Cookie ${cookie.length} 字符（${pairs.length} 项） · 签名头 ${Object.keys(headers).length} 项 · X-Uskey ${String(headers['X-Uskey'] || '').length} 字符 · 模型 ${save.chatModelId}`);
    say('   提示：签名头与浏览器设备指纹绑定且有时效；失效（401/23000/风控）时重新在浏览器验证后重跑本命令。');
  } finally {
    try { ws.close(); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  process.exit(1);
});
