#!/usr/bin/env node
/**
 * GLM refresh_token 诊断工具（不打印 token 内容，只打印状态码与 message）
 *
 * 用法（PowerShell）：
 *   $env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
 *   node tools/diagnose-glm.mjs
 *
 * 重点对比：裸时间戳 vs 带校验位时间戳（前端 bG() 算法）——
 * 后者才是 chatglm.cn 前端真实发送的，缺了会导致签名失败（status 40012）。
 */
import { randomBytes } from 'node:crypto';
import { signHeaders, computeSign, nowMs } from '../src/chatglm/utils.js';
import { APP_HEADERS } from '../src/chatglm/constants.js';

const token = process.env.CHATGLM_REFRESH_TOKEN || '';
if (!token) {
  console.error('请设置 CHATGLM_REFRESH_TOKEN 环境变量');
  process.exit(1);
}
console.log(`token 长度: ${token.length}，前缀: ${token.slice(0, 12)}…（内容不会被打印）`);

function payload(t) {
  try {
    const p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(p, 'base64').toString('utf8'));
  } catch { return {}; }
}
const pl = payload(token);
console.log(`JWT: type=${pl.type || '?'} uid=${pl.uid || '?'} device_id=${pl.device_id || '(无)'}\n`);

const cookie = `chatglm_refresh_token=${token}; chatglm_user_id=${pl.uid || ''}; chatglm_token=`;

function headers({ checkDigit, withCookie, deviceId }) {
  const ts = checkDigit ? nowMs() : String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const h = {
    ...APP_HEADERS,
    'X-Timestamp': ts,
    'X-Nonce': nonce,
    'X-Sign': computeSign(ts, nonce),
    'X-Request-Id': randomBytes(16).toString('hex'),
    'Content-Type': 'application/json;charset=UTF-8',
    Authorization: `Bearer ${token}`,
  };
  if (withCookie) h.Cookie = cookie;
  if (deviceId !== undefined) h['X-Device-Id'] = deviceId;
  return h;
}

// 关键对比组
const variants = [
  { name: '① 带校验位时间戳 + 完整 Cookie + device_id（修复后，应成功）', opts: { checkDigit: true, withCookie: true, deviceId: pl.device_id || '' } },
  { name: '② 带校验位时间戳 + Cookie + 空 device_id', opts: { checkDigit: true, withCookie: true, deviceId: '' } },
  { name: '③ 带校验位时间戳 + 仅 Bearer', opts: { checkDigit: true, withCookie: false } },
  { name: '④ 裸时间戳 + 完整（对照，应失败 40012/40001）', opts: { checkDigit: false, withCookie: true, deviceId: pl.device_id || '' } },
];

const url = 'https://chatglm.cn/chatglm/user-api/user/refresh';
for (const v of variants) {
  try {
    const res = await fetch(url, {
      method: 'POST', headers: headers(v.opts), body: '{}', signal: AbortSignal.timeout(12000),
    });
    const text = await res.text();
    let msg = text.slice(0, 120);
    try {
      const j = JSON.parse(text);
      msg = `status=${j.status} message=${j.message}`;
      if (j.status === 0 && j.result?.access_token) {
        msg += `  ✅ 成功！access 长度=${j.result.access_token.length}，refresh 轮换=${j.result.refresh_token ? '是' : '否'}`;
      }
    } catch {}
    console.log(`${v.name}\n   HTTP ${res.status}  ${msg}\n`);
  } catch (e) {
    console.log(`${v.name}\n   网络错误: ${e.message}\n`);
  }
}
