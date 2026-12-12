import { createHash, randomBytes } from 'node:crypto';
import { SIGN_SECRET } from './constants.js';

/** 32 位小写 hex 随机串 */
export function hex16() {
  return randomBytes(16).toString('hex');
}

/**
 * 13 位毫秒时间戳字符串，带前端校验位（chatglm.cn 前端 bG() 函数）。
 *
 * 算法（从 chatglm.cn/assets/index-*.js 逆向）：
 *   digits = Date.now().toString().split('').map(Number)
 *   check  = (sum(digits) - digits[len-2]) % 10
 *   result = 原串.substring(0, len-2) + check + 原串.substring(len-1)
 * 即把倒数第二位替换为校验位。
 *
 * 注意：协议文档说"校验位对签名无影响"是错的——只对恰好校验位相同的样本成立
 * （如 1790732179905），大多数时间戳会变化，不实现会导致签名失败（status 40012）。
 */
export function nowMs() {
  const t = String(Date.now());
  const n = t.length;
  const digits = t.split('').map(Number);
  const check = (digits.reduce((a, b) => a + b, 0) - digits[n - 2]) % 10;
  return t.substring(0, n - 2) + check + t.substring(n - 1);
}

/**
 * 计算 X-Sign。
 * X-Sign = md5(X-Timestamp + "-" + X-Nonce + "-" + SIGN_SECRET) 小写 hex
 *
 * 实证向量（来自协议文档）：
 *   md5("1790732179905-75988225830f4d93b6702dcd0a2e9baf-8a1317a7468aa3ad86e997d08f3f31cb")
 *   = a32ee7a2876ad44e6658475f0a7c69eb
 */
export function computeSign(timestamp, nonce, secret = SIGN_SECRET) {
  return createHash('md5').update(`${timestamp}-${nonce}-${secret}`, 'utf8').digest('hex');
}

/** 生成一套签名头（X-Sign / X-Nonce / X-Timestamp） */
export function signHeaders(secret = SIGN_SECRET) {
  const timestamp = nowMs();
  const nonce = hex16();
  return {
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Sign': computeSign(timestamp, nonce, secret),
  };
}

/** 解析 JWT payload（base64url），失败返回 null，不校验签名 */
export function decodeJwtPayload(token) {
  try {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** 解析 Cookie 字符串为对象 */
export function parseCookieString(cookieString) {
  const out = {};
  if (!cookieString) return out;
  for (const part of String(cookieString).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

/** 把对象序列化为 Cookie 字符串 */
export function stringifyCookie(obj) {
  return Object.entries(obj || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/** 是否为空值 */
export function isBlank(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** 安全的 JSON 解析 */
export function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 生成 UUID v4（优先用 crypto.randomUUID） */
export function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
