/** 分级日志：带时间戳、级别、模块标签；支持颜色（TTY）与静音。 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, quiet: 100 };

const COLORS = {
  debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m',
  reset: '\x1b[0m', dim: '\x1b[2m', green: '\x1b[32m',
};

/** 最近日志环形缓冲 + 订阅者（给本地控制台的实时日志面板用） */
const RING_MAX = 400;
const ring = [];
const listeners = new Set();

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function plainTs() {
  return ts();
}

/**
 * @param {{level?: 'debug'|'info'|'warn'|'error'|'quiet', tag?: string, color?: boolean}} opts
 */
export function createLogger(opts = {}) {
  const min = LEVELS[opts.level || 'info'] ?? LEVELS.info;
  // 注意：这里存"裸标签"，缩进在拼 prefix 时加。以前把空格塞进 tag 里，
  // child() 再拼 `${tag}/${sub}` 就会变成"XCAI/Kuke 前面两个空格"。
  const rawTag = String(opts.tag || '').trim();
  const useColor = opts.color ?? (process.stdout.isTTY && !process.env.NO_COLOR);
  const c = useColor ? COLORS : { debug: '', info: '', warn: '', error: '', reset: '', dim: '', green: '' };

  const emit = (level, args) => {
    if (LEVELS[level] < min) return;
    const label = level.toUpperCase().padEnd(5);
    const prefix = `${c.dim}[${ts()}]${c.reset} ${c[level]}${label}${c.reset}${rawTag ? ` ${c.dim}${rawTag}${c.reset}` : ''}`;
    const stream = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    stream(prefix, ...args);
    // 控制台订阅：纯文本行（不带颜色），不参与终端输出
    try {
      const text = args.map((a) => (typeof a === 'string' ? a : (() => {
        try { return JSON.stringify(a); } catch { return String(a); }
      })())).join(' ');
      const entry = { ts: plainTs(), level, tag: rawTag, text };
      ring.push(entry);
      if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
      for (const fn of listeners) {
        try { fn(entry); } catch { /* 订阅者异常不影响主流程 */ }
      }
    } catch { /* 日志不能反过来拖垮主流程 */ }
  };

  return {
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    group(t) { emit('info', [`── ${t} ──`]); },
    groupEnd() {},
    child(subTag) {
      return createLogger({ ...opts, tag: rawTag ? `${rawTag}/${subTag}` : subTag });
    },
    level: min,
  };
}

/** 订阅新日志（返回取消函数）；用于控制台 SSE 日志流 */
export function subscribeLogs(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 最近 N 条日志（按时间正序） */
export function recentLogs(limit = 200) {
  const n = Math.max(1, Math.min(RING_MAX, Number(limit) || 200));
  return ring.slice(-n);
}

/** 日志里预览一段文本：压平换行、限长，避免一条日志刷屏 */
export function preview(text, max = 160) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 短 id：GLM 会话 id 很长，日志里只留前 8 位便于对照 */
export function shortId(id, n = 8) {
  const s = String(id || '');
  return s.length > n ? `${s.slice(0, n)}…` : s || '-';
}

/** 把密钥/token 脱敏显示（只留前 6 后 4） */
export function maskSecret(s) {
  if (!s) return '(空)';
  const v = String(s);
  if (v.length <= 12) return v.slice(0, 2) + '***';
  return `${v.slice(0, 6)}…${v.slice(-4)} (len=${v.length})`;
}
