// ============================================================================
// XCAI Console · 前端应用（零依赖 ES Module）
// 视图：overview 概览 / chats 群聊 / config 配置 / logs 日志
// ============================================================================

// ---------------------------------------------------------------------------
// 常量 & 工具
// ---------------------------------------------------------------------------
const MODELS_FALLBACK = [
  { key: 'auto|', provider: 'auto', model: '', label: '跟随全局', group: 'auto', groupLabel: '全局默认', tags: ['默认'], ready: true, disabled: false, role: 'default' },
];
const STATE_META = {
  idle: { label: '空闲', cls: 'ok' },
  thinking: { label: '思考中', cls: 'thinking' },
  queued: { label: '排队中', cls: 'queued' },
  'rate-limited': { label: '限流冷却', cls: 'rate-limited' },
  fallback: { label: '降级中', cls: 'fallback' },
  error: { label: '异常', cls: 'error' },
  paused: { label: '已暂停', cls: 'paused' },
  unavailable: { label: '不可用', cls: 'error' },
  offline: { label: '未加载', cls: 'offline' },
};
const THINKING_LABEL = { fast: 'Fast', deep: 'Deep', max: 'Max' };
const THINKING_FULL = { fast: 'Fast · 最低思考', deep: 'Deep · 深度思考', max: 'Max · 最强推理' };

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtInt(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US');
}
function fmtCompact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  return fmtInt(v);
}
function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时 ${m % 60} 分`;
  const d = Math.floor(h / 24);
  return `${d} 天 ${h % 24} 小时`;
}
function fmtMs(ms) {
  const v = Math.round(Number(ms) || 0);
  if (!v) return '—';
  if (v < 1000) return `${v}ms`;
  return `${(v / 1000).toFixed(1)}s`;
}
function fmtTime(ts) {
  if (!ts) return '—';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function relTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '—';
  const diff = Date.now() - n;
  if (diff < 0) {
    const s = Math.ceil(-diff / 1000);
    return s >= 60 ? `${Math.ceil(s / 60)} 分钟后` : `${s} 秒后`;
  }
  if (diff < 10000) return '刚刚';
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return fmtDateTime(n);
}
function countdownText(until) {
  const ms = Math.max(0, (Number(until) || 0) - Date.now());
  const s = Math.ceil(ms / 1000);
  return `${s}s`;
}
function timeAgoLabel(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const p = (n) => String(n).padStart(2, '0');
  if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
function dayLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return '今天';
  const y = new Date(now.getTime() - 86400000);
  if (same(d, y)) return '昨天';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}
function linkify(text) {
  return esc(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}
function hashHue(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}
function avatarColors(seed) {
  const h = hashHue(seed);
  return { c1: `hsl(${h} 62% 52%)`, c2: `hsl(${(h + 52) % 360} 64% 42%)` };
}
function initialOf(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  const m = s.match(/[A-Za-z0-9]/);
  if (m) return m[0].toUpperCase();
  return s.slice(0, 1).toUpperCase();
}
function debounce(fn, ms = 220) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function clip(s, n = 60) {
  const v = String(s ?? '').replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n)}…` : v;
}

// ---------------------------------------------------------------------------
// API 封装
// ---------------------------------------------------------------------------
async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('网络连接失败');
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (res.status === 401) {
    showLogin();
    throw new Error(data.error || '未登录');
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Toast / Modal / Confirm
// ---------------------------------------------------------------------------
function toast(msg, type = 'info', title = '') {
  const root = $('#toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const ico = { ok: '✓', err: '!', warn: '!', info: 'i' }[type] || 'i';
  const defaultTitle = { ok: '操作成功', err: '操作失败', warn: '注意', info: '提示' }[type] || '';
  el.innerHTML = `<span class="t-ico">${ico}</span><div><strong>${esc(title || defaultTitle)}</strong><span>${esc(msg)}</span></div>`;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, type === 'err' ? 4200 : 2600);
}

function openModal({ title, bodyHtml, bodyNode, footHtml = '', wide = false, onClose = null }) {
  const root = $('#modal-root');
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${esc(title)}</h3><button class="btn ghost icon sm" data-close aria-label="关闭">✕</button></div>
      <div class="modal-body"></div>
      <div class="modal-foot">${footHtml}</div>
    </div>`;
  const bodyEl = $('.modal-body', mask);
  if (bodyNode) bodyEl.appendChild(bodyNode); else bodyEl.innerHTML = bodyHtml;
  const close = () => {
    mask.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
  $('[data-close]', mask).onclick = close;
  root.appendChild(mask);
  return { el: mask, body: bodyEl, close, foot: $('.modal-foot', mask) };
}

function confirmDialog({ title = '确认操作', message = '', okText = '确认', cancelText = '取消', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(v); };
    const modal = openModal({
      title,
      bodyHtml: `<p class="confirm-text">${message}</p>`,
      footHtml: `<button class="btn ghost" data-cancel>${esc(cancelText)}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(okText)}</button>`,
      onClose: () => finish(false),
    });
    $('[data-cancel]', modal.foot).onclick = () => { finish(false); modal.close(); };
    $('[data-ok]', modal.foot).onclick = () => { finish(true); modal.el.remove(); };
    setTimeout(() => $('[data-ok]', modal.foot)?.focus(), 30);
  });
}

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------
const S = {
  view: 'overview',
  status: null,
  models: [],
  modelsFetchedAt: 0,
  selectedSession: null,
  sessionMessages: [],
  sessionPending: [],
  sessionInfo: null,
  sessionInfoLoading: false,
  sessionFilter: 'all',
  sessionSearch: '',
  drawerOpen: false,
  messageSearch: '',
  messageKey: '',
  composerMode: 'simulate',
  logFilterLevel: 'all',
  logSearch: '',
  logs: [],
  logStream: null,
  eventStream: null,
  pollTimer: null,
  tickTimer: null,
  config: null,
  configDraft: null,
  configDirtyKeys: new Set(),
  configTab: 'model',
  configErrors: {},
  loading: {
    overview: true, chats: true, config: true, logs: true,
  },
  testingModel: '',
  testResults: {},
  sseConnected: false,
  eventConnected: false,
};

// ---------------------------------------------------------------------------
// SSE 连接（带退避重连）
// ---------------------------------------------------------------------------
function connectEventStream() {
  if (S.eventStream) { try { S.eventStream.close(); } catch { /* 忽略 */ } }
  let retry = 1000;
  const connect = () => {
    if (!isAuthedView()) return;
    let es;
    try { es = new EventSource('/api/events/stream'); } catch { return; }
    S.eventStream = es;
    es.onopen = () => { retry = 1000; S.eventConnected = true; };
    es.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      handleBotEvent(ev);
    };
    es.onerror = () => {
      S.eventConnected = false;
      try { es.close(); } catch { /* 忽略 */ }
      if (S.eventStream === es) S.eventStream = null;
      if (!isAuthedView()) return;
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30000);
    };
  };
  connect();
}

function handleBotEvent(ev) {
  if (!ev || !ev.type) return;
  if (S.status) {
    S.status.events = [...(S.status.events || []), ev].slice(-60);
    if (ev.type === 'model.ok' || ev.type === 'model.error' || ev.type === 'fallback' || ev.type === 'fallback.error') {
      scheduleRefresh(600);
    }
    if (S.view === 'overview' && S.status.overview) renderOverviewRealtime();
  }
}

function connectLogStream() {
  if (S.logStream) { try { S.logStream.close(); } catch { /* 忽略 */ } }
  let retry = 1000;
  const connect = () => {
    if (!isAuthedView()) return;
    let es;
    try { es = new EventSource('/api/logs/stream'); } catch { return; }
    S.logStream = es;
    es.onopen = () => { retry = 1000; S.sseConnected = true; };
    es.onmessage = (e) => {
      let entry;
      try { entry = JSON.parse(e.data); } catch { return; }
      addLogEntry(entry);
    };
    es.onerror = () => {
      S.sseConnected = false;
      try { es.close(); } catch { /* 忽略 */ }
      if (S.logStream === es) S.logStream = null;
      if (!isAuthedView()) return;
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30000);
    };
  };
  connect();
}

function addLogEntry(entry) {
  if (!entry) return;
  const key = `${entry.ts}|${entry.level}|${entry.tag}|${entry.text}`;
  if (S.logs.length && S.logs[S.logs.length - 1]._k === key) return;
  const last = S.logs[S.logs.length - 1];
  if (last && last.ts === entry.ts && last.level === entry.level && last.tag === entry.tag && last.text === entry.text) return;
  S.logs.push({ ...entry, _k: key });
  if (S.logs.length > 600) S.logs.splice(0, S.logs.length - 600);
  if (S.view === 'logs') appendLogRowToDom(entry);
  updateLogBadge();
}

// ---------------------------------------------------------------------------
// 登录 & 启动
// ---------------------------------------------------------------------------
function isAuthedView() { return !$('#app').classList.contains('hidden'); }

function showLogin() {
  stopPolling();
  closeStreams();
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  setTimeout(() => $('#login-password')?.focus(), 30);
}

function closeStreams() {
  if (S.eventStream) { try { S.eventStream.close(); } catch { /* 忽略 */ } S.eventStream = null; }
  if (S.logStream) { try { S.logStream.close(); } catch { /* 忽略 */ } S.logStream = null; }
  S.eventConnected = false;
  S.sseConnected = false;
}

async function boot() {
  S.loading = { overview: true, chats: true, config: true, logs: true };
  renderCurrentView();
  try {
    const [status, cfg] = await Promise.all([api('/api/status'), api('/api/config')]);
    S.status = status;
    S.models = status.models || [];
    S.modelsFetchedAt = Date.now();
    S.config = cfg;
    S.configDraft = cloneEditable(cfg);
    S.configDirtyKeys.clear();
    S.configErrors = {};
    S.loading.overview = false;
    S.loading.config = false;
    S.loading.chats = false;
    renderChrome();
    renderCurrentView();
    startPolling();
    connectEventStream();
    connectLogStream();
    loadLogs();
  } catch (e) {
    if (!isAuthedView()) return;
    toast(e.message, 'err');
  }
}

function cloneEditable(cfg) {
  const src = cfg?.editable || {};
  const out = {};
  for (const [k, v] of Object.entries(src)) out[k] = Array.isArray(v) ? [...v] : v;
  return out;
}

function startPolling() {
  stopPolling();
  // 只在页面可见时轮询；切到后台自动停，回来立即刷新
  S.pollTimer = setInterval(() => { if (!document.hidden && isAuthedView()) refreshStatus(); }, 4000);
  S.tickTimer = setInterval(() => { if (!document.hidden && isAuthedView()) tickCountdowns(); }, 1000);
}

function stopPolling() {
  if (S.pollTimer) clearInterval(S.pollTimer);
  if (S.tickTimer) clearInterval(S.tickTimer);
  S.pollTimer = null;
  S.tickTimer = null;
}

let refreshTimer = null;
function scheduleRefresh(delay = 500) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { if (!document.hidden && isAuthedView()) refreshStatus(); }, delay);
}

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    S.status = status;
    S.models = status.models || S.models;
    S.loading.overview = false;
    S.loading.chats = false;
    renderChrome();
    if (S.view === 'overview') renderOverviewLive();
    else if (S.view === 'chats') {
      renderChatList();
      renderChatHeader();
      renderChatStrip();
      if (S.selectedSession && !isSessionUnavailable(currentSessionSummary())) {
        loadMessages(S.selectedSession, true);
      }
      if (S.selectedSession && S.drawerOpen) loadSessionInfo(S.selectedSession, { silent: true });
    }
    tickCountdowns();
    updateLiveIndicator();
  } catch (e) {
    if (!isAuthedView()) return;
    updateLiveIndicator(true);
  }
}

async function loadLogs() {
  try {
    const res = await api('/api/logs?limit=300');
    S.logs = (res.logs || []).map((e) => ({ ...e }));
    S.loading.logs = false;
    if (S.view === 'logs') renderLogsList();
  } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// 顶栏 / 导航
// ---------------------------------------------------------------------------
const VIEW_META = {
  overview: { title: '概览', sub: '运行状态、模型健康与实时事件' },
  chats: { title: '群聊', sub: '查看消息、接管会话、按群切换模型与思考档位' },
  config: { title: '配置', sub: '热更新运行参数，环境与凭证只读展示' },
  logs: { title: '日志', sub: '实时日志流与关键字过滤' },
};

function renderChrome() {
  const st = S.status;
  if (st) {
    $('#brand-name').textContent = st.name || 'XCAI';
    const dot = $('#live-dot');
    const liveLabel = $('#live-label');
    const liveSub = $('#live-sub');
    const driver = st.driver || {};
    const online = driver.wsOpen === true || driver.type === 'DemoDriver';
    dot.className = `pulse-dot ${online ? 'ok' : (driver.halted ? 'err' : 'warn')}`;
    liveLabel.textContent = driver.type === 'DemoDriver' ? '本地演示' : online ? '在线运行' : driver.halted ? '已熔断' : '连接中';
    liveSub.textContent = `运行 ${fmtDur(st.overview?.uptimeSec ?? st.uptime)}`;
    $('#page-title').textContent = VIEW_META[S.view]?.title || '概览';
    $('#page-sub').textContent = VIEW_META[S.view]?.sub || '';
    renderTopbarRight();
    const busy = (st.sessions || []).filter((s) => ['thinking', 'queued', 'fallback', 'rate-limited'].includes(s.state)).length;
    const badge = $('#nav-chats-badge');
    if (busy > 0) { badge.textContent = String(busy); badge.classList.remove('hidden'); } else badge.classList.add('hidden');
  }
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
}

function renderTopbarRight() {
  const box = $('#topbar-right');
  const st = S.status;
  if (!st) { box.innerHTML = ''; return; }
  const o = st.overview || {};
  const main = o.main || { provider: st.provider, model: st.model };
  const lim = o.limiter || st.limiter;
  const chips = [];
  chips.push(`<span class="tag accent">${esc(main.providerLabel || main.provider || '')} · ${esc(main.model || '')}</span>`);
  chips.push(`<span class="tag">思考 ${esc(THINKING_LABEL[main.thinking] || main.thinking || 'fast')}</span>`);
  if (st.fallback?.enabled) {
    chips.push(`<span class="tag violet">降级 ${esc((st.fallback.models || []).join(' → ') || 'GLM-5.3-Flash')}</span>`);
  } else {
    chips.push(`<span class="tag">降级未启用</span>`);
  }
  if (lim?.pauseRemainingMs > 0) {
    chips.push(`<span class="tag amber" data-countdown="${lim.pausedUntil}">通道冷却 ${Math.ceil(lim.pauseRemainingMs / 1000)}s</span>`);
  }
  box.innerHTML = chips.join('');
}

function updateLiveIndicator(error = false) {
  if (error) {
    const dot = $('#live-dot');
    if (dot) dot.className = 'pulse-dot err';
    const liveLabel = $('#live-label');
    if (liveLabel) liveLabel.textContent = '连接中断';
  }
}

function tickCountdowns() {
  $$('[data-countdown]').forEach((el) => {
    const until = Number(el.dataset.countdown) || 0;
    const left = until - Date.now();
    if (left <= 0) {
      if (el.dataset.countdownExpired) return;
      el.dataset.countdownExpired = '1';
      if (el.dataset.countdownRender) {
        el.innerHTML = el.dataset.countdownRender;
      } else {
        el.textContent = el.dataset.countdownDone || '已恢复';
      }
      return;
    }
    const s = Math.ceil(left / 1000);
    if (el.dataset.countdownRender) el.innerHTML = el.dataset.countdownRender.replace('{s}', String(s));
    else el.textContent = `${el.dataset.countdownLabel || '冷却中'} ${s}s`;
  });
}

function switchView(view) {
  if (!VIEW_META[view]) return;
  S.view = view;
  $('#page-title').textContent = VIEW_META[view].title;
  $('#page-sub').textContent = VIEW_META[view].sub;
  renderChrome();
  renderCurrentView();
  if (view === 'logs') { renderLogsList(); updateLogBadge(true); }
  if (view === 'chats' && S.selectedSession) loadMessages(S.selectedSession, true);
}

function renderCurrentView() {
  const content = $('#content');
  content.classList.toggle('flush', S.view === 'chats' || S.view === 'logs');
  if (S.view === 'overview') renderOverview();
  else if (S.view === 'chats') renderChats();
  else if (S.view === 'config') renderConfig();
  else if (S.view === 'logs') renderLogs();
}

function updateLogBadge(reset = false) {
  if (reset) { S._logUnread = 0; renderChromeBadges(); return; }
  if (S.view !== 'logs') {
    S._logUnread = (S._logUnread || 0) + 1;
    renderChromeBadges();
  }
}
function renderChromeBadges() {
  const el = $('#nav-logs-badge');
  if (!el) return;
  if (S._logUnread > 0) { el.textContent = S._logUnread > 99 ? '99+' : String(S._logUnread); el.classList.remove('hidden'); }
  else el.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// 通用渲染组件
// ---------------------------------------------------------------------------
function avatarHtml({ name = '', url = '', size = 'md', bot = false, seed = '', extraClass = '' } = {}) {
  const label = String(name || '?').trim() || '?';
  const { c1, c2 } = avatarColors(seed || name || '?');
  const cls = `avatar ${size}${bot ? ' bot' : ''} ${extraClass}`.trim();
  if (url) {
    return `<span class="${cls}" style="--c1:${c1};--c2:${c2}"><img src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()"><span class="av-init">${esc(initialOf(label))}</span></span>`;
  }
  return `<span class="${cls}" style="--c1:${c1};--c2:${c2}"><span class="av-init">${esc(initialOf(label))}</span></span>`;
}

function statusBadgeHtml(state) {
  const meta = STATE_META[state] || STATE_META.idle;
  return `<span class="status-badge ${meta.cls}"><i></i>${esc(meta.label)}</span>`;
}

function iconSvg(name, size = 16) {
  const paths = {
    refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    gauge: '<path d="M12 14l4-4"/><path d="M3.5 18a9 9 0 1 1 17 0"/>',
    message: '<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4 8.9 8.9 0 0 1-3.8-.8L3 21l1.9-5.3A8.3 8.3 0 0 1 4 11.5 8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z"/>',
    zap: '<path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12z"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><polyline points="9 12 11 14 15 10"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9.5" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    reset: '<path d="M3 12a9 9 0 1 0 3-6.7"/><polyline points="3 3 3 9 9 9"/>',
    unlimit: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
    info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><circle cx="12" cy="8" r=".6" fill="currentColor"/>',
    chevron: '<polyline points="6 9 12 15 18 9"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    x: '<line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    filter: '<polygon points="22 3 2 3 10 12.5 10 19 14 21 14 12.5 22 3"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>',
    wifi: '<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1" fill="currentColor"/>',
  };
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
}

function fmtModelShort(provider, model) {
  if (provider === 'amd') return `AMD · ${model}`;
  if (provider === 'chatglm') return `GLM 网页版 · ${model || 'glm-5.4'}`;
  if (provider === 'qianwen-web') return `千问 · ${model || 'Qwen3.8-Flash'}`;
  if (provider === 'yuanbao-web') return `元宝 · DeepSeek`;
  return model || provider || '';
}

function modelFor(provider, model) {
  const list = S.models.length ? S.models : MODELS_FALLBACK;
  return list.find((m) => m.provider === provider && m.model === model)
    || list.find((m) => m.provider === provider && provider !== 'amd')
    || list.find((m) => m.provider === provider)
    || null;
}

// ---------------------------------------------------------------------------
// 概览
// ---------------------------------------------------------------------------
function renderOverview() {
  const content = $('#content');
  if (!S.status) {
    content.innerHTML = `<div class="ov-grid">
      <div class="kpi-row">${'<div class="skeleton sk-card"></div>'.repeat(4)}</div>
      <div class="ov-cols"><div class="card pad"><div class="skeleton sk-line w40"></div><div class="skeleton sk-line w80"></div><div class="skeleton sk-line w60"></div></div><div class="card pad"><div class="skeleton sk-line w40"></div><div class="skeleton sk-line w80"></div></div></div>
    </div>`;
    return;
  }
  const st = S.status;
  const o = st.overview || {};
  const main = o.main || { provider: st.provider, model: st.model, thinking: st.thinking };
  const fb = st.fallback || o.fallback || {};
  const calls = o.calls || {};
  const lim = st.limiter || o.limiter || null;
  const sessions = o.sessions || { total: (st.sessions || []).length, loaded: 0, busy: 0, paused: 0 };

  const kpis = [
    {
      cls: 'model-kpi', ico: 'cpu', label: '主模型',
      val: `<span class="sm">${esc(main.providerLabel || main.provider || '')}</span>`,
      sub: `<span class="ellipsis" title="${esc(main.model || '')}">${esc(main.model || '—')}</span><span class="tag accent">思考 ${esc(THINKING_LABEL[main.thinking] || main.thinking || 'fast')}</span>`,
    },
    {
      cls: 'fb-kpi', ico: 'shield', label: '自动降级通道',
      val: fb.enabled
        ? `<span class="sm">${esc((fb.models || []).join(' → ') || 'GLM-5.3-Flash')}</span>`
        : `<span class="sm">${st.overview?.amd?.ready ? '未启用' : '未配置 Key'}</span>`,
      sub: fb.enabled
        ? `<span class="tag violet">已触发 ${fmtInt(fb.count || 0)} 次</span><span class="ellipsis">${fb.lastFallback ? `最近：${esc(clip(fb.lastFallback.reason || '', 26))}` : '仅 AMD API 模型'}</span>`
        : `<span class="ellipsis">${st.overview?.amd?.ready ? '降级链与主模型重复' : '设置 XCAI_AMD_API_KEY 启用'}</span>`,
    },
    {
      cls: 'call-kpi', ico: 'activity', label: '模型调用',
      val: `${fmtInt(calls.calls || 0)} <small>次</small>`,
      sub: `<span class="tag green">成功率 ${calls.successRate == null ? '—' : `${calls.successRate}%`}</span><span class="ellipsis">均延迟 ${fmtMs(calls.avgLatencyMs)} · 429 ${fmtInt(calls.rateLimits || 0)} 次</span>`,
    },
    {
      cls: 'sess-kpi', ico: 'users', label: '群会话',
      val: `${fmtInt(sessions.total || 0)} <small>个</small>`,
      sub: `<span class="tag cyan">活跃 ${fmtInt(sessions.busy || 0)}</span>${sessions.paused ? `<span class="tag">暂停 ${fmtInt(sessions.paused)}</span>` : ''}<span class="ellipsis">Token ${fmtCompact(o.tokens?.total || 0)}</span>`,
    },
  ];

  const eventsHtml = (st.events || []).slice().reverse().map(renderEventItem).join('')
    || `<div class="empty"><div class="e-ico">${iconSvg('activity', 20)}</div><strong>暂无运行事件</strong>模型成功/失败、自动降级会实时出现在这里</div>`;

  content.innerHTML = `<div class="ov-grid">
    <div class="kpi-row">${kpis.map((k) => `
      <div class="card kpi ${k.cls}">
        <div class="k-top"><span class="k-ico">${iconSvg(k.ico, 15)}</span>${esc(k.label)}</div>
        <div class="k-val">${k.val}</div>
        <div class="k-sub">${k.sub}</div>
      </div>`).join('')}
    </div>
    <div class="ov-cols">
      <div class="card pad">
        <div class="card-head">
          <div><h3 class="card-title">${iconSvg('cpu', 17)} AMD 模型健康</h3><p class="card-sub">主模型与自动降级共用同一 Key 与限流队列（${esc(st.overview?.amd?.base || 'AMD GPU Cloud')}）</p></div>
          <button class="btn subtle sm" data-action="refresh-models">${iconSvg('refresh', 14)} 刷新</button>
        </div>
        <div class="model-stack" id="model-cards">${renderModelCards()}</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:16px;min-width:0">
        <div class="card rate-card" id="rate-card">${renderLimiterCard(lim, fb)}</div>
        <div class="card pad">
          <div class="card-head">
            <div><h3 class="card-title">${iconSvg('zap', 16)} 实时事件</h3><p class="card-sub">模型调用 / 限流 / 降级事件流（SSE）</p></div>
            <span class="tag ${S.eventConnected ? 'green' : ''}">${S.eventConnected ? '实时' : '轮询'}</span>
          </div>
          <div class="ev-list" id="ev-list">${eventsHtml}</div>
        </div>
      </div>
    </div>
  </div>`;

  bindOverviewActions();
  tickCountdowns();
}

function renderEventItem(ev) {
  if (!ev) return '';
  let ico = 'ok'; let glyph = '✓'; let title = ''; let desc = '';
  const d = ev.data || {};
  if (ev.type === 'model.ok') {
    ico = 'ok'; glyph = '✓'; title = `${d.providerLabel || providerShort(d.provider)} ${d.model || ''} 回复成功`;
    desc = `${fmtMs(d.latencyMs)}${d.tokens ? ` · ${fmtInt(d.tokens)} tokens` : ''}${d.sessionId ? ` · 群 ${d.sessionId}` : ''}`;
  } else if (ev.type === 'model.error') {
    ico = 'err'; glyph = '!'; title = `${providerShort(d.provider)} ${d.model || ''} 调用失败${d.rateLimited ? '（限流）' : ''}`;
    desc = `${d.error || ''}${d.sessionId ? ` · 群 ${d.sessionId}` : ''}`;
  } else if (ev.type === 'fallback') {
    ico = 'fb'; glyph = '↪'; title = `自动降级 → AMD ${String(d.to || '').replace(/^amd\|/, '')}`;
    desc = `${fmtMs(d.latencyMs)}${d.sessionId ? ` · 群 ${d.sessionId}` : ''}${d.reason ? ` · ${d.reason}` : ''}`;
  } else if (ev.type === 'fallback.error') {
    ico = 'fbe'; glyph = '!'; title = `降级模型 ${d.model || ''} 也失败`;
    desc = `${d.error || ''}${d.sessionId ? ` · 群 ${d.sessionId}` : ''}`;
  } else {
    title = ev.type; desc = JSON.stringify(d).slice(0, 100);
  }
  return `<div class="ev-item">
    <span class="ev-ico ${ico}">${glyph}</span>
    <div class="ev-main"><strong>${esc(title)}</strong><p title="${esc(desc)}">${esc(desc)}</p></div>
    <span class="ev-time">${esc(fmtTime(ev.ts || ev.at))}</span>
  </div>`;
}
function providerShort(p) {
  return { amd: 'AMD', chatglm: 'GLM', 'qianwen-web': '千问', 'yuanbao-web': '元宝' }[p] || p || '';
}

/** 模型卡片：DeepSeek-V4.1-Flash（默认）+ GLM-5.3-Flash（自动降级）+ 配置中的其它 AMD 模型 */
function renderModelCards() {
  const st = S.status;
  if (!st) return '';
  const c = st.overview?.amd || {};
  const mainModel = c.model || st.model || 'DeepSeek-V4.1-Flash';
  const fbModels = c.fallbackModels || st.overview?.fallback?.models || ['GLM-5.3-Flash'];
  const stats = st.modelStats || {};
  const lim = st.limiter || st.overview?.limiter || null;
  const modelList = [...new Set([mainModel, ...fbModels])];
  const cards = [];
  for (const model of modelList) {
    const isMain = model === mainModel;
    const isFb = fbModels.includes(model);
    const stStat = stats[`amd|${model}`] || {};
    const done = (stStat.ok || 0) + (stStat.errors || 0);
    const okPct = done ? Math.round(((stStat.ok || 0) / done) * 100) : 0;
    const errPct = done ? 100 - okPct : 0;
    const logoCls = /deepseek/i.test(model) ? 'ds' : /glm/i.test(model) ? 'glm' : 'other';
    const logoTxt = /deepseek/i.test(model) ? 'DS' : /glm/i.test(model) ? 'GLM' : 'AI';
    const desc = /deepseek/i.test(model) ? '默认主模型 · 响应快、综合最稳' : /glm/i.test(model) ? '同 Key 自动降级 · 速度优先' : 'AMD GPU Cloud 模型';
    const tags = [];
    if (isMain) tags.push('<span class="tag accent">默认主模型</span>');
    if (isFb && !isMain) tags.push('<span class="tag violet">自动降级</span>');
    if (isFb && isMain) tags.push('<span class="tag">主模型即降级模型</span>');
    tags.push('<span class="tag cyan">视觉</span>', '<span class="tag">思考</span>');
    if (!st.overview?.amd?.ready) tags.push('<span class="tag red">需配置 Key</span>');
    const pausedMs = lim?.pauseRemainingMs || 0;
    const testing = S.testingModel === `amd|${model}`;
    const testRes = S.testResults[`amd|${model}`];
    const lastErr = stStat.lastError || '';
    cards.push(`<div class="model-card card">
      <div class="m-head">
        <div class="m-logo ${logoCls}">${logoTxt}</div>
        <div style="flex:1;min-width:0">
          <div class="m-name">${esc(model)} ${tags.join('')}</div>
          <div class="m-desc">${esc(desc)} · ${esc(model)}</div>
        </div>
        <button class="btn sm ${testing ? '' : 'subtle'}" data-action="test-model" data-provider="amd" data-model="${esc(model)}" ${testing ? 'disabled' : ''}>
          ${testing ? '测试中…' : '测试连通'}
        </button>
      </div>
      <div class="m-metrics">
        <div class="m-metric"><span>平均延迟</span><strong>${fmtMs(stStat.avgLatencyMs)}</strong></div>
        <div class="m-metric"><span>最近延迟</span><strong>${fmtMs(stStat.lastLatencyMs)}</strong></div>
        <div class="m-metric"><span>成功率</span><strong>${stStat.successRate == null ? '—' : `${stStat.successRate}%`}</strong></div>
        <div class="m-metric"><span>调用 / 限流</span><strong>${fmtInt(stStat.calls || 0)} / ${fmtInt(stStat.rateLimits || 0)}</strong></div>
      </div>
      <div class="m-bar" title="成功 ${okPct}% · 失败 ${errPct}%">
        <i class="ok" style="width:${okPct}%"></i><i class="err" style="width:${errPct}%"></i>
      </div>
      <div class="m-foot">
        <div class="muted" style="font-size:11.5px">
          ${stStat.lastSuccessAt ? `最近成功 ${esc(relTime(stStat.lastSuccessAt))}` : '尚无调用记录'}
          ${stStat.totalTokens ? ` · 累计 ${fmtCompact(stStat.totalTokens)} tokens` : ''}
          ${stStat.fallbacks ? ` · 降级命中 ${fmtInt(stStat.fallbacks)} 次` : ''}
        </div>
        ${pausedMs > 0 ? `<span class="m-countdown" data-countdown="${lim.pausedUntil}" data-countdown-render="<span class=&quot;ring&quot;></span>通道冷却 {s}s">通道冷却 ${Math.ceil(pausedMs / 1000)}s</span>` : (lim && lim.queued > 1 ? `<span class="tag cyan">队列 ${lim.queued}</span>` : '')}
      </div>
      ${testRes ? `<div class="m-error" style="${testRes.ok ? 'background:rgba(52,211,153,.08);border-color:rgba(52,211,153,.24);color:#86efac' : ''}">${testRes.ok ? `测试成功：${esc(testRes.reply || '正常')} · ${fmtMs(testRes.latencyMs)}` : `测试失败：${esc(testRes.error || '未知错误')}`}</div>` : ''}
      ${lastErr && !testRes ? `<div class="m-error">最近错误：${esc(lastErr)}</div>` : ''}
    </div>`);
  }
  return cards.join('');
}

function renderLimiterCard(lim, fb) {
  if (!lim) return `<div class="card-head"><div><h3 class="card-title">${iconSvg('gauge', 17)} AMD 共享限流器</h3><p class="card-sub">未初始化</p></div></div><div class="empty">限流器尚未就绪</div>`;
  const total = Math.max(1, Number(lim.maxConcurrent) || 1);
  const active = Math.min(total, Number(lim.active) || 0);
  const pct = active / total;
  const R = 31; const C = 2 * Math.PI * R;
  const niceInterval = lim.minIntervalMs >= 1000 ? `${(lim.minIntervalMs / 1000).toFixed(1)}s` : `${lim.minIntervalMs || 0}ms`;
  const paused = lim.pauseRemainingMs > 0;
  const amdCfg = S.status?.overview?.amd || {};
  const retryCount = amdCfg.maxRetries ?? 2;
  return `<div class="card-head" style="margin-bottom:0">
      <div><h3 class="card-title">${iconSvg('gauge', 17)} AMD 共享限流器</h3><p class="card-sub">主模型与自动降级串行排队，429 时整条通道一起暂停</p></div>
      <span class="tag ${paused ? 'amber' : 'green'}">${paused ? '冷却中' : '正常'}</span>
    </div>
    <div class="ring-wrap">
      <div class="ring">
        <svg width="76" height="76" viewBox="0 0 76 76">
          <defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs>
          <circle class="bg" cx="38" cy="38" r="${R}"/>
          <circle class="fg" cx="38" cy="38" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct)}"/>
        </svg>
        <b>${active}/${total}</b>
      </div>
      <div class="queue-bars">
        <div class="q-row"><span>排队等待</span><strong>${fmtInt(lim.queued || 0)}</strong></div>
        <div class="q-row"><span>最小间隔 / 重试</span><strong>${niceInterval} · ${fmtInt(retryCount)} 次</strong></div>
        <div class="q-row"><span>累计请求 / 429</span><strong>${fmtInt(lim.totalRequests || 0)} / ${fmtInt(lim.totalRateLimited || 0)}</strong></div>
      </div>
    </div>
    ${paused ? `<div class="pause-banner">${iconSvg('clock', 14)} <span data-countdown="${lim.pausedUntil}" data-countdown-render="通道冷却中 · 约 {s}s 后恢复">通道冷却中 · 约 ${Math.ceil(lim.pauseRemainingMs / 1000)}s 后恢复</span>${lim.pauseReason ? `<span style="opacity:.75">（${esc(clip(lim.pauseReason, 36))}）</span>` : ''}</div>` : ''}`;
}

function bindOverviewActions() {
  $$('[data-action="test-model"]').forEach((btn) => {
    btn.onclick = () => testModel(btn.dataset.provider, btn.dataset.model);
  });
  $$('[data-action="refresh-models"]').forEach((btn) => {
    btn.onclick = async () => { await refreshStatus(); toast('已刷新模型状态', 'ok'); };
  });
}

async function testModel(provider, model) {
  const key = `${provider}|${model}`;
  if (S.testingModel) return;
  S.testingModel = key;
  const cardBox = $('#model-cards');
  if (cardBox) cardBox.innerHTML = renderModelCards();
  bindOverviewActions();
  try {
    const res = await api(`/api/providers/${encodeURIComponent(provider)}/test`, { method: 'POST', body: { model } });
    S.testResults[key] = res;
    if (res.ok) toast(`${model} 连通正常 · ${fmtMs(res.latencyMs)}`, 'ok', '模型测试通过');
    else toast(res.error || res.note || '测试失败', res.ready === false ? 'warn' : 'err', '模型测试');
  } catch (e) {
    S.testResults[key] = { ok: false, error: e.message };
    toast(e.message, 'err', '模型测试');
  } finally {
    S.testingModel = '';
    if (S.view === 'overview' && S.status) {
      const box = $('#model-cards');
      if (box) { box.innerHTML = renderModelCards(); bindOverviewActions(); }
    }
  }
}

function renderOverviewLive() {
  if (S.view !== 'overview') return;
  const st = S.status;
  if (!st) return;
  // 更新限流卡片 & 事件流，尽量不打断正在进行的操作
  const rate = $('#rate-card');
  if (rate) rate.innerHTML = renderLimiterCard(st.limiter || st.overview?.limiter || null, st.fallback);
  const ev = $('#ev-list');
  if (ev) {
    const html = (st.events || []).slice().reverse().map(renderEventItem).join('') || ev.innerHTML;
    ev.innerHTML = html;
  }
  const cards = $('#model-cards');
  if (cards && !S.testingModel) { cards.innerHTML = renderModelCards(); bindOverviewActions(); }
  // 更新 KPI 数值（整体重绘代价很小，但会丢失 hover；用局部替换）
  const kpis = $$('.kpi .k-val');
  if (kpis.length === 4) {
    const o = st.overview || {};
    const calls = o.calls || {};
    const sessions = o.sessions || {};
    kpis[2].innerHTML = `${fmtInt(calls.calls || 0)} <small>次</small>`;
    kpis[3].innerHTML = `${fmtInt(sessions.total || 0)} <small>个</small>`;
  }
  renderOverviewRealtime();
}

function renderOverviewRealtime() {
  // 事件流增量追加（SSE 触发）
  const ev = $('#ev-list');
  const st = S.status;
  if (!ev || !st) return;
  const list = st.events || [];
  const last = list[list.length - 1];
  if (last && ev.dataset.lastEv !== String(last.id)) {
    ev.dataset.lastEv = String(last.id);
    ev.innerHTML = list.slice().reverse().map(renderEventItem).join('');
  }
}

// ---------------------------------------------------------------------------
// 群聊
// ---------------------------------------------------------------------------
function currentSessions() {
  return S.status?.sessions || [];
}

function sessionTitle(s) {
  return s.title || (s.isGroup === false ? `私聊 ${s.id}` : `群聊 #${s.id}`);
}

function filterSessions() {
  const list = currentSessions();
  const q = S.sessionSearch.trim().toLowerCase();
  return list.filter((s) => {
    if (S.sessionFilter === 'enabled' && s.enabled === false) return false;
    if (S.sessionFilter === 'paused' && !(s.paused || s.state === 'paused')) return false;
    if (S.sessionFilter === 'active' && !['thinking', 'queued', 'fallback', 'rate-limited'].includes(s.state)) return false;
    if (S.sessionFilter === 'fallback' && !(s.fallbackReplyCount || (s.fallbackReplies || []).length || s.runtime?.fallbackCount)) return false;
    if (S.sessionFilter === 'disabled' && s.enabled !== false) return false;
    if (S.sessionFilter === 'unavailable' && !isSessionUnavailable(s)) return false;
    if (!q) return true;
    const hay = `${s.id} ${s.title || ''} ${s.model || ''} ${s.providerLabel || ''} ${s.provider || ''}`.toLowerCase();
    return hay.includes(q);
  });
}

/** 会话是否被标记不可用（机器人被移出群/群被解散/被禁用，Kuke 返回 404/403 后进入冷却） */
function isSessionUnavailable(s) {
  const l = s?.link;
  return Boolean(l && (l.status !== 'active' || (Number(l.failCount) || 0) > 0)) || s?.state === 'unavailable';
}

function sessionState(s) {
  // 未加载（还没新消息/刚切了模型）且未暂停的群仍是正常空闲状态，等新消息到来会自动建会话
  if (isSessionUnavailable(s)) return 'unavailable';
  return s.state || 'idle';
}

/** 不可用原因的简短说明（给列表/头部/抽屉用） */
function linkReasonShort(s) {
  const l = s?.link;
  if (!l) return '';
  const raw = String(l.lastError || '').replace(/^KukeChat API \S+ \S+ -> \d+\s*/, '');
  if (/not installed/i.test(raw)) return '机器人不在该会话（群已解散或被移出）';
  if (/Conversation not found/i.test(raw)) return '会话不存在';
  if (l.status === 'disabled' || /bot_enabled|禁用/.test(raw)) return '机器人已被群内禁用';
  return raw.slice(0, 60) || '会话不可用';
}

function unavailableCountdownText(l) {
  const left = Math.max(0, (Number(l?.nextCheckAt) || 0) - Date.now());
  if (!left) return '即将自动重试';
  const s = Math.ceil(left / 1000);
  if (s < 60) return `${s} 秒后自动重试`;
  return `${Math.ceil(s / 60)} 分钟后自动重试`;
}

function renderChats() {
  const content = $('#content');
  const hasSel = S.selectedSession && currentSessions().some((s) => s.id === S.selectedSession);
  content.innerHTML = `<div class="chats ${hasSel ? 'mobile-open' : ''}" id="chats-root">
    <aside class="chat-list-col">
      <div class="chat-list-head">
        <div class="search-box">
          ${iconSvg('search', 15)}
          <input id="session-search" type="search" placeholder="搜索群名、群号或模型…" value="${esc(S.sessionSearch)}" autocomplete="off">
        </div>
        <div class="filter-row" id="session-filters"></div>
      </div>
      <div class="chat-list" id="chat-list"></div>
    </aside>
    <section class="chat-main" id="chat-main"></section>
  </div>`;
  renderSessionFilters();
  renderChatList();
  renderChatMain();
  const input = $('#session-search');
  if (input) {
    input.oninput = () => {
      S.sessionSearch = input.value;
      renderChatList();
    };
  }
}

function renderSessionFilters() {
  const box = $('#session-filters');
  if (!box) return;
  const list = currentSessions();
  const count = {
    all: list.length,
    active: list.filter((s) => ['thinking', 'queued', 'fallback', 'rate-limited'].includes(s.state)).length,
    paused: list.filter((s) => s.paused || s.state === 'paused').length,
    fallback: list.filter((s) => (s.fallbackReplies || []).length || s.runtime?.fallbackCount).length,
    unavailable: list.filter(isSessionUnavailable).length,
    disabled: list.filter((s) => s.enabled === false).length,
  };
  const defs = [
    ['all', '全部'], ['active', '活跃'], ['paused', '暂停'], ['fallback', '有降级'],
    ...(count.unavailable ? [['unavailable', '不可用']] : []),
    ['disabled', '已禁用'],
  ];
  box.innerHTML = defs.map(([k, label]) => `<button class="chip ${S.sessionFilter === k ? 'active' : ''}" data-filter="${k}">${label}<em>${count[k]}</em></button>`).join('');
  $$('[data-filter]', box).forEach((b) => {
    b.onclick = () => { S.sessionFilter = b.dataset.filter; renderSessionFilters(); renderChatList(); };
  });
}

function renderChatList() {
  const box = $('#chat-list');
  if (!box) return;
  const list = filterSessions();
  // 更新过滤计数（会话状态会随轮询变化）
  renderSessionFilters();
  if (!list.length) {
    const total = currentSessions().length;
    box.innerHTML = `<div class="empty"><div class="e-ico">${iconSvg('message', 20)}</div><strong>${total ? '没有匹配的群聊' : '还没有群会话'}</strong>${total ? '换个关键字或筛选条件试试' : '收到群消息后，这里会出现真实的群名与头像'}</div>`;
    return;
  }
  // 当前选中项不在列表里时保持选中不变（仍可查看），只是列表不显示
  box.innerHTML = list.map((s) => {
    const st = sessionState(s);
    const meta = STATE_META[st] || STATE_META.idle;
    const active = s.id === S.selectedSession;
    const modelTxt = s.provider === 'amd' ? s.model : (s.provider === 'chatglm' ? `${s.model || 'glm-5.4'}` : s.providerLabel || '');
    const fbCount = s.fallbackReplies?.length || 0;
    const lastPending = s.pendingItems?.[s.pendingItems.length - 1];
    const unavailable = isSessionUnavailable(s);
    const previewText = unavailable
      ? `${linkReasonShort(s)} · 累计 ${fmtInt(s.link?.totalFailures || 1)} 次`
      : (lastPending ? `${lastPending.sender}：${lastPending.content}` : (s.messageCount ? `累计 ${s.messageCount} 条消息` : '暂无消息'));
    const timeTxt = unavailable ? '已停止' : (s.runtime?.lastSuccessAt ? relTime(s.runtime.lastSuccessAt) : '');
    return `<div class="sess-item ${active ? 'active' : ''} ${unavailable ? 'unavailable' : ''}" data-sid="${esc(s.id)}" role="button" tabindex="0">
      ${avatarHtml({ name: sessionTitle(s), url: s.avatarUrl, size: 'lg', seed: s.id })}
      <div class="sess-body">
        <div class="sess-line1">
          <span class="sess-title">${esc(sessionTitle(s))}</span>
          <span class="sess-time">${esc(timeTxt)}</span>
        </div>
        <div class="sess-line2">
          <span class="tag ${s.provider === 'amd' ? 'accent' : ''} outline" style="padding:0 5px;font-size:10px">${esc(modelTxt || s.providerLabel || '')}</span>
          <span class="dot-sep"></span>
          <span class="status-badge ${meta.cls}" style="padding:0 6px;font-size:10px;border:0;background:transparent"><i></i>${esc(meta.label)}${!unavailable && s.pending ? ` ${s.pending}` : ''}</span>
          ${unavailable && (s.link?.totalFailures || 0) > 1 ? `<span class="tag red" style="padding:0 5px;font-size:10px">${fmtInt(s.link.totalFailures)} 次</span>` : ''}
          ${fbCount && !unavailable ? `<span class="tag violet" style="padding:0 5px;font-size:10px">降级 ${fbCount}</span>` : ''}
          ${s.enabled === false ? '<span class="tag red" style="padding:0 5px;font-size:10px">禁用</span>' : ''}
        </div>
        <div class="sess-preview">${esc(previewText)}</div>
      </div>
    </div>`;
  }).join('');
  $$('.sess-item', box).forEach((el) => {
    const pick = () => selectSession(el.dataset.sid);
    el.onclick = pick;
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
  });
}

function selectSession(id) {
  if (S.selectedSession === id) {
    // 移动端再点一次进入聊天
    $('#chats-root')?.classList.add('mobile-open');
    return;
  }
  S.selectedSession = id;
  S.sessionMessages = [];
  S.sessionPending = [];
  S.sessionInfo = null;
  S.messageKey = '';
  S.drawerOpen = false;
  S.messageSearch = '';
  $('#chats-root')?.classList.add('mobile-open');
  renderChatList();
  renderChatMain();
  loadMessages(id);
  loadSessionInfo(id);
}

function currentSessionSummary() {
  return currentSessions().find((s) => s.id === S.selectedSession) || null;
}

function renderChatMain() {
  const box = $('#chat-main');
  if (!box) return;
  const s = S.selectedSession ? (currentSessionSummary() || null) : null;
  if (!S.selectedSession) {
    box.innerHTML = `<div class="chat-empty"><div class="ce">
      <div class="ce-ico">${iconSvg('message', 28)}</div>
      <h3>选择一个群聊开始</h3>
      <p>左侧是机器人已加载或已保存的群会话。选一个群可以查看消息、模拟群友发言、接管回复，或切换该群使用的模型。</p>
    </div></div>`;
    return;
  }
  const title = s ? sessionTitle(s) : `群聊 #${S.selectedSession}`;
  box.innerHTML = `<div class="chat-wrap">
    <div class="chat-main-wrap">
      <div class="chat-header" id="chat-header"></div>
      <div class="chat-strip" id="chat-strip"></div>
      <div class="pending-zone hidden" id="pending-zone"></div>
      <div class="chat-scroll" id="chat-scroll"></div>
      <div class="composer" id="composer"></div>
    </div>
    <aside class="drawer hidden" id="drawer"></aside>
  </div>`;
  const info = S.sessionInfo;
  renderChatHeader();
  renderChatStrip();
  renderMessagesDom(true);
  renderComposer();
  if (S.drawerOpen) renderDrawer();
  if (info && info.id === S.selectedSession && S.drawerOpen) renderDrawer();
}

function renderChatHeader() {
  const box = $('#chat-header');
  if (!box || !S.selectedSession) return;
  const s = currentSessionSummary();
  if (!s) {
    box.innerHTML = `<div class="ch-body"><div class="ch-title"><span class="t">群聊 #${esc(S.selectedSession)}</span></div><div class="ch-sub">该会话已不在列表中</div></div>`;
    return;
  }
  const st = sessionState(s);
  const modelEntry = modelFor(s.effective?.provider || s.provider, s.effective?.model || s.model);
  const modelLabel = modelEntry ? modelEntry.label : fmtModelShort(s.provider, s.model);
  const thinking = s.effective?.thinking || s.thinking || 'fast';
  const enabled = s.enabled !== false;
  box.innerHTML = `
    <button class="btn ghost icon sm" id="btn-back-list" title="返回列表" style="display:none">${iconSvg('search', 15)}</button>
    ${avatarHtml({ name: sessionTitle(s), url: s.avatarUrl, size: 'lg', seed: s.id })}
    <div class="ch-body">
      <div class="ch-title"><span class="t">${esc(sessionTitle(s))}</span>
        <span class="tag" style="font-family:var(--mono);font-size:10.5px">#${esc(s.id)}</span>
        ${statusBadgeHtml(st)}
        ${enabled ? '' : '<span class="tag red">已禁用</span>'}
        ${s.paused ? '<span class="tag amber">人工接管</span>' : ''}
      </div>
      <div class="ch-sub">
        <span>${esc(s.providerLabel || s.provider || '')}</span><span class="dot-sep"></span>
        <span>${esc(s.model || '')}</span><span class="dot-sep"></span>
        <span>思考 ${esc(THINKING_LABEL[thinking] || thinking)}</span>
        ${s.memberCount ? `<span class="dot-sep"></span><span>${s.memberCount} 人</span>` : ''}
      </div>
    </div>
    <div class="ch-actions">
      <button class="model-pill" id="btn-pick-model" title="切换本群模型">${iconSvg('cpu', 15)}<span class="mp-t">${esc(modelLabel)}</span>${iconSvg('chevron', 14)}</button>
      <div class="think-seg" id="think-seg" title="本群思考档位">
        ${['fast', 'deep', 'max'].map((lv) => `<button class="${thinking === lv ? 'active' : ''}" data-thinking="${lv}">${THINKING_LABEL[lv]}</button>`).join('')}
      </div>
      <button class="btn sm ${s.paused ? 'success' : ''}" id="btn-pause" title="${s.paused ? '恢复自动回复' : '暂停自动回复（人工接管）'}">${s.paused ? iconSvg('play', 14) + ' 恢复' : iconSvg('pause', 14) + ' 暂停'}</button>
      <button class="btn ghost icon sm ${S.drawerOpen ? 'active' : ''}" id="btn-drawer" title="群详情抽屉">${iconSvg('info', 17)}</button>
    </div>`;

  $('#btn-pick-model').onclick = () => openModelPicker(s);
  $('#btn-pause').onclick = () => togglePause(s);
  $('#btn-drawer').onclick = () => { S.drawerOpen = !S.drawerOpen; renderChatHeader(); renderDrawer(); };
  $$('#think-seg [data-thinking]').forEach((b) => {
    b.onclick = () => setGroupThinking(b.dataset.thinking);
  });
}

function renderChatStrip() {
  const box = $('#chat-strip');
  if (!box) return;
  const s = currentSessionSummary();
  const rt = s?.runtime || S.sessionInfo?.runtime || {};
  const lim = S.status?.limiter || null;
  const parts = [];
  if (s && isSessionUnavailable(s)) {
    const l = s.link || {};
    parts.push(`<span class="tag red">${esc(linkReasonShort(s))}</span>`);
    parts.push(`<span class="tag${l.unavailable ? ' amber' : ''}" data-countdown="${l.unavailable ? l.nextCheckAt : 0}" data-countdown-render="<span style='display:inline-flex;gap:4px;align-items:center'><i style='width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block'></i>约 {s}s 后自动重试</span>" ${l.unavailable ? '' : 'data-countdown-expired="1" data-countdown-done="即将自动重试"'}>${esc(unavailableCountdownText(l))}</span>`);
    parts.push(`<span class="tag">累计不可用 ${fmtInt(l.totalFailures || 1)} 次</span>`);
    parts.push(`<span class="tag">连续失败 ${fmtInt(l.failCount || 0)} 次</span>`);
    if (s.messageCount) parts.push(`<span class="tag">历史消息 ${fmtInt(s.messageCount)} 条</span>`);
    box.innerHTML = `${parts.join('')}<span class="sp"></span>
      <button class="btn xs" id="btn-recheck" title="清掉冷却并立刻重新检测该会话（机器人重新进群/重新启用后可用）">${iconSvg('refresh', 13)} 重新检测</button>
      <button class="btn xs ghost" id="btn-reset-memory" title="清空本群会话记忆（保留设置与待处理消息）">${iconSvg('reset', 13)} 清空记忆</button>`;
    $('#btn-recheck').onclick = () => recheckSession(s);
    $('#btn-reset-memory').onclick = () => resetMemory(s);
    return;
  }
  if (rt.lastLatencyMs) parts.push(`<span class="tag">最近响应 ${fmtMs(rt.lastLatencyMs)}</span>`);
  if (rt.lastSuccessAt) parts.push(`<span class="tag green">成功 ${esc(relTime(rt.lastSuccessAt))}</span>`);
  if (rt.fallbackCount) parts.push(`<span class="tag violet">降级 ${fmtInt(rt.fallbackCount)} 次</span>`);
  if (rt.rateLimitCount) parts.push(`<span class="tag amber">限流 ${fmtInt(rt.rateLimitCount)} 次</span>`);
  if (rt.rateLimitedUntil && rt.rateLimitedUntil > Date.now()) {
    parts.push(`<span class="tag amber" data-countdown="${rt.rateLimitedUntil}" data-countdown-label="冷却中">冷却中 ${Math.ceil((rt.rateLimitedUntil - Date.now()) / 1000)}s</span>`);
  }
  if (rt.tokens?.total) parts.push(`<span class="tag cyan">Token ${fmtCompact(rt.tokens.total)}</span>`);
  if (rt.lastError) parts.push(`<span class="tag red" title="${esc(rt.lastError)}">最近错误：${esc(clip(rt.lastError, 36))}</span>`);
  if (!s) { box.innerHTML = `<span class="muted">等待会话状态…</span>`; return; }
  if (s.state === 'rate-limited' && lim?.pauseRemainingMs > 0) {
    parts.unshift(`<span class="tag amber">AMD 通道冷却 ${Math.ceil(lim.pauseRemainingMs / 1000)}s</span>`);
  }
  box.innerHTML = `${parts.join('')}<span class="sp"></span>
    <button class="btn xs ghost" id="btn-reset-memory" title="清空本群会话记忆（保留设置与待处理消息）">${iconSvg('reset', 13)} 清空记忆</button>
    <button class="btn xs ghost" id="btn-unlimit" title="解除本群限流冷却并立即处理积压消息">${iconSvg('unlimit', 13)} 解除限流</button>`;
  $('#btn-reset-memory').onclick = () => resetMemory(s);
  $('#btn-unlimit').onclick = () => unlimitSession(s);
}

function renderMessagesDom(force = false) {
  const box = $('#chat-scroll');
  if (!box) return;
  const msgs = S.sessionMessages || [];
  const pending = S.sessionPending || [];
  const pz = $('#pending-zone');
  if (pz) {
    if (pending.length) {
      pz.classList.remove('hidden');
      pz.innerHTML = `<div class="pending-title">${iconSvg('clock', 13)} 待处理消息（${pending.length}）</div>` + pending.map((p) => `
        <div class="pending-item"><strong>${p.echo ? '回声' : p.system ? '系统' : esc(p.sender)}</strong><span>${esc(p.content)}</span></div>`).join('');
    } else {
      pz.classList.add('hidden');
      pz.innerHTML = '';
    }
  }
  if (!force && !S._messagesDirty && box.dataset.renderedKey === S.messageKey) return;
  S._messagesDirty = false;
  box.dataset.renderedKey = S.messageKey;
  const atBottom = force || box.scrollHeight - box.scrollTop - box.clientHeight < 90;
  if (!msgs.length) {
    box.innerHTML = `<div class="empty" style="margin:auto"><div class="e-ico">${iconSvg('message', 20)}</div><strong>暂无消息记录</strong>在下方模拟一条群友消息，或等待新消息进来</div>`;
    return;
  }
  const q = S.messageSearch.trim().toLowerCase();
  const html = [];
  let lastDay = '';
  let lastSender = '';
  let lastTime = 0;
  for (const m of msgs) {
    if (q && !String(m.content || '').toLowerCase().includes(q) && !String(m.sender || '').toLowerCase().includes(q)) continue;
    const day = dayLabel(m.created_at);
    if (day && day !== lastDay) { html.push(`<div class="msg-day">${esc(day)}</div>`); lastDay = day; lastSender = ''; }
    const t = m.created_at ? new Date(m.created_at).getTime() : 0;
    const s = currentSessionSummary();
    const me = Boolean(m.isMe);
    const senderName = me ? (S.status?.name || 'XCAI') : (m.sender || `用户${m.sender_id ?? '?'}`);
    const avatarUrl = me ? '' : (m.sender_avatar || '');
    const tm = t ? fmtDateTime(t).split(' ')[1] : '';
    const isFb = me && (m.fallback || (m.fallbackModel && s?.fallbackReplies?.length));
    const bubbleCls = `bubble${s?.recalled ? '' : ''}${m.recalled ? ' recalled' : ''}${isFb ? ' fallback' : ''}`;
    const fbBadge = isFb ? `<div class="fb-badge">${iconSvg('shield', 11)} 降级回答${m.fallbackModel ? ` · ${esc(m.fallbackModel)}` : ''}</div>` : '';
    let contentHtml;
    if (m.recalled) contentHtml = '（消息已撤回）';
    else if (m.type === 'image') {
      const raw = String(m.raw || m.content || '');
      const url = String(m.content || '').replace(/^\[图片[:\]]?\s*/, '').trim() || raw;
      contentHtml = /^https?:\/\//i.test(url)
        ? `<span class="tag cyan">图片</span><br><a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a><img src="${esc(url)}" alt="图片" loading="lazy" onerror="this.remove()">`
        : `<span class="tag cyan">图片</span> ${esc(m.content || '')}`;
    } else {
      let c = String(m.content || '');
      c = c.replace(/\[(图片|表情包|语音|文件)[:：]?\s*(https?:\/\/[^\]\s]+)\]/g, (_x, kind, url) => `[${kind}] ${url}`);
      contentHtml = linkify(c);
      contentHtml = contentHtml.replace(/\[(图片|表情包|语音|文件)\]\s*(https?:\/\/[^\s<]+)/g, '<span class="tag cyan" style="padding:0 6px;font-size:10.5px">$1</span> <a href="$2" target="_blank" rel="noopener">$2</a>');
      if (m.type === 'file') contentHtml = `<span class="tag">文件</span> ${contentHtml}`;
    }
    const reactions = (m.reactions || []).length ? `<div class="msg-reactions">${m.reactions.map((r) => `<span>${esc(r.emoji)} ${r.count > 1 ? r.count : ''}</span>`).join('')}</div>` : '';
    html.push(`<div class="msg ${me ? 'me' : ''}">
      ${avatarHtml({ name: senderName, url: avatarUrl, size: 'sm', bot: me, seed: me ? 'bot' : String(m.sender_id ?? senderName) })}
      <div class="msg-body">
        <div class="msg-meta">
          <strong>${esc(senderName)}</strong>
          ${m.sender_title ? `<span class="tag" style="padding:0 6px;font-size:10px">${esc(m.sender_title)}</span>` : ''}
          ${m.featured ? '<span class="tag amber" style="padding:0 6px;font-size:10px">精选</span>' : ''}
          <time>${esc(tm)}</time>
        </div>
        <div class="${bubbleCls}">${fbBadge}${contentHtml}</div>
        ${reactions}
      </div>
    </div>`);
    lastSender = senderName; lastTime = t;
  }
  box.innerHTML = html.length ? html.join('') : `<div class="empty" style="margin:auto"><div class="e-ico">${iconSvg('search', 20)}</div><strong>没有匹配「${esc(S.messageSearch)}」的消息</strong>换个关键字试试</div>`;
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const box = $('#composer');
  if (!box || !S.selectedSession) return;
  const mode = S.composerMode;
  const s = currentSessionSummary();
  if (s && isSessionUnavailable(s)) {
    box.innerHTML = `<div class="composer-hint" style="padding:6px 2px;color:var(--amber)">该会话已不可用（${esc(linkReasonShort(s))}），消息发送与模拟已被禁用；点上方「重新检测」或等待自动重试。</div>`;
    return;
  }
  const disabled = s?.enabled === false;
  box.innerHTML = `
    <div class="composer-tabs">
      <button class="ctab ${mode === 'simulate' ? 'active' : ''}" data-mode="simulate">${iconSvg('message', 13)} 模拟群友发言</button>
      <button class="ctab ${mode === 'manual' ? 'active' : ''}" data-mode="manual">${iconSvg('send', 13)} 以机器人身份发送</button>
      <div style="flex:1"></div>
      <div class="search-box" style="width:190px"><input id="msg-search" type="search" placeholder="搜索聊天记录…" value="${esc(S.messageSearch)}" style="padding:5px 10px 5px 30px;font-size:12px"></div>
    </div>
    ${mode === 'simulate' ? `
      <div class="composer-row">
        <input type="text" id="sim-name" placeholder="群友昵称" value="测试群友" style="width:110px;flex:none;height:42px">
        <textarea id="composer-text" placeholder="输入一条群友消息（如：@XCAI 你好），发送后走真实事件链路，让机器人回复${disabled ? '（当前群已禁用自动回复）' : ''}"></textarea>
        <button class="btn primary" id="composer-send">${iconSvg('send', 15)} 模拟发送</button>
      </div>
      <div class="composer-hint">模拟消息不会真的发到群里，只注入机器人事件处理链路；机器人的回复会记入真实会话并显示在上方。</div>` : `
      <div class="composer-row">
        <textarea id="composer-text" placeholder="以机器人身份直接向群里发送一条消息（不走模型）"></textarea>
        <button class="btn success" id="composer-send">${iconSvg('send', 15)} 直接发送</button>
      </div>
      <div class="composer-hint">只发消息，不触发 AI 回复；适合人工接管时需要冒泡的场合。</div>`}`;
  $$('.ctab', box).forEach((b) => {
    b.onclick = () => { S.composerMode = b.dataset.mode; renderComposer(); };
  });
  const ta = $('#composer-text');
  const send = async () => {
    const content = ta.value.trim();
    if (!content) { toast('请输入内容', 'warn'); return; }
    const btn = $('#composer-send');
    btn.disabled = true;
    try {
      if (S.composerMode === 'simulate') {
        const name = ($('#sim-name')?.value || '测试群友').trim() || '测试群友';
        await api(`/api/sessions/${encodeURIComponent(S.selectedSession)}/inject`, { method: 'POST', body: { kind: 'message', name, content } });
        ta.value = '';
        toast('已注入模拟消息，等待机器人处理', 'ok');
        setTimeout(() => loadMessages(S.selectedSession, true), 500);
        scheduleRefresh(400);
      } else {
        await api(`/api/sessions/${encodeURIComponent(S.selectedSession)}/send`, { method: 'POST', body: { content } });
        ta.value = '';
        toast('已以机器人身份发送', 'ok');
        setTimeout(() => loadMessages(S.selectedSession, true), 300);
      }
    } catch (e) {
      toast(e.message, 'err');
    } finally { btn.disabled = false; ta.focus(); }
  };
  $('#composer-send').onclick = send;
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (S.composerMode === 'manual' && !e.shiftKey))) {
      e.preventDefault(); send();
    }
  };
  const ms = $('#msg-search');
  if (ms) {
    ms.oninput = () => {
      S.messageSearch = ms.value;
      S._messagesDirty = true;
      renderMessagesDom(true);
    };
  }
}

async function loadMessages(cid, silent = false) {
  if (!cid) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(cid)}/messages?limit=80`);
    if (cid !== S.selectedSession) return;
    const msgs = data.messages || [];
    const pending = data.pending || [];
    const lastMsg = msgs[msgs.length - 1];
    const key = `${msgs.length}:${msgs[0]?.id ?? ''}:${lastMsg?.id ?? ''}:${lastMsg?.content?.length ?? 0}:${pending.length}:${pending.map((p) => (p.content || '').slice(0, 16)).join(',')}`;
    S.sessionPending = pending;
    if (data.session && S.status) {
      const idx = (S.status.sessions || []).findIndex((x) => x.id === cid);
      if (idx >= 0) S.status.sessions[idx] = data.session;
    }
    if (silent && key === S.messageKey) {
      // 仅 pending 变化也要刷新待处理区
      renderPendingOnly();
      return;
    }
    S.messageKey = key;
    S.sessionMessages = msgs;
    renderMessagesDom(true);
    if (!silent) {
      renderChatHeader();
      renderChatStrip();
      renderComposer();
    } else {
      renderChatHeader();
    }
  } catch (e) {
    if (cid === S.selectedSession && !silent) {
      const box = $('#chat-scroll');
      if (box) box.innerHTML = `<div class="empty" style="margin:auto"><div class="e-ico">${iconSvg('x', 20)}</div><strong>拉取消息失败</strong>${esc(e.message)}</div>`;
    }
  }
}

function renderPendingOnly() {
  const pz = $('#pending-zone');
  if (!pz) return;
  const pending = S.sessionPending || [];
  if (!pending.length) { pz.classList.add('hidden'); pz.innerHTML = ''; return; }
  pz.classList.remove('hidden');
  pz.innerHTML = `<div class="pending-title">${iconSvg('clock', 13)} 待处理消息（${pending.length}）</div>` + pending.map((p) => `
    <div class="pending-item"><strong>${p.echo ? '回声' : p.system ? '系统' : esc(p.sender)}</strong><span>${esc(p.content)}</span></div>`).join('');
}

async function loadSessionInfo(cid, { silent = false } = {}) {
  if (!cid) return;
  if (!silent) { S.sessionInfoLoading = true; if (S.drawerOpen) renderDrawer(); }
  try {
    const info = await api(`/api/sessions/${encodeURIComponent(cid)}/info`);
    if (cid !== S.selectedSession) return;
    S.sessionInfo = info;
    S.sessionInfoLoading = false;
    if (info.session && S.status) {
      const idx = (S.status.sessions || []).findIndex((x) => x.id === cid);
      if (idx >= 0) S.status.sessions[idx] = { ...S.status.sessions[idx], ...info.session };
    }
    if (S.drawerOpen) renderDrawer();
    if (!silent) renderChatHeader();
  } catch { S.sessionInfoLoading = false; }
}

function renderDrawer() {
  const box = $('#drawer');
  if (!box) return;
  if (!S.drawerOpen) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  const info = S.sessionInfo?.id === S.selectedSession ? S.sessionInfo : null;
  if (!info) {
    box.innerHTML = `<div class="drawer-head"><h3>群详情</h3><button class="btn ghost icon sm" id="drawer-close">✕</button></div>
      <div class="drawer-body"><div class="skeleton sk-line w60"></div><div class="skeleton sk-line w80"></div><div class="skeleton sk-line w40"></div><div class="skeleton" style="height:110px"></div></div>`;
    $('#drawer-close').onclick = () => { S.drawerOpen = false; renderChatHeader(); renderDrawer(); };
    return;
  }
  const s = info.session || currentSessionSummary() || {};
  const rt = info.runtime || s.runtime || {};
  const tokens = rt.tokens || {};
  const slots = Object.entries(info.platformSlots || {});
  const members = info.members || [];
  const profile = info;
  const title = profile.title || sessionTitle(s);
  const link = info.link || s.link || null;
  box.innerHTML = `<div class="drawer-head"><h3>群详情</h3><button class="btn ghost icon sm" id="drawer-close">✕</button></div>
    <div class="drawer-body">
      <div class="profile-box">
        ${avatarHtml({ name: title, url: profile.avatarUrl, size: 'xl', seed: info.id })}
        <h4>${esc(title)}</h4>
        <p>${esc(profile.description || (profile.isGroup === false ? '私聊会话' : `群号 #${info.id}`))}</p>
        <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:center">
          ${statusBadgeHtml(sessionState(s))}
          ${s.enabled === false ? '<span class="tag red">自动回复已禁用</span>' : ''}
          ${s.paused ? '<span class="tag amber">人工接管中</span>' : ''}
        </div>
      </div>

      ${link && (link.status !== 'active' || link.failCount || link.totalFailures) ? `
      <div class="d-section">
        <h5>${iconSvg('shield', 12)} 会话可用性</h5>
        <div class="d-kv">
          <div class="row"><span>当前状态</span><strong style="color:${link.unavailable ? 'var(--red)' : 'var(--amber)'}">${link.status === 'disabled' ? '机器人被禁用' : link.status === 'missing' ? '机器人不在该会话' : link.unavailable ? '不可用（冷却中）' : '检测中'}</strong></div>
          <div class="row"><span>原因</span><strong title="${esc(link.lastError || '')}">${esc(linkReasonShort(s))}</strong></div>
          <div class="row"><span>连续失败 / 累计</span><strong>${fmtInt(link.failCount || 0)} 次 / ${fmtInt(link.totalFailures || 1)} 次</strong></div>
          <div class="row"><span>最近检测</span><strong>${link.lastCheckedAt ? esc(relTime(link.lastCheckedAt)) : '—'}${link.lastStatus ? ` · HTTP ${link.lastStatus}` : ''}</strong></div>
          <div class="row"><span>下次自动重试</span><strong>${link.unavailable ? esc(unavailableCountdownText(link)) : '即将自动重试'}</strong></div>
        </div>
        <div class="m-error" style="background:rgba(251,191,36,.08);border-color:rgba(251,191,36,.24);color:#fde68a;margin-top:8px">
          该会话已停止主动请求（控制台轮询 / 模型工具都不会再打上游，不再刷告警）。群可能已解散、被移出机器人，或在群设置里关闭了机器人；机器人重新进群/重新启用后会自动恢复。也可以点下面按钮立刻重查一次。
        </div>
        <button class="btn sm subtle" id="drawer-recheck" style="margin-top:8px">${iconSvg('refresh', 13)} 重新检测</button>
      </div>` : ''}

      <div class="d-section">
        <h5>${iconSvg('cpu', 12)} 当前模型</h5>
        <div class="d-kv">
          <div class="row"><span>生效提供方</span><strong>${esc(s.providerLabel || s.provider || '—')}</strong></div>
          <div class="row"><span>生效模型</span><strong title="${esc(s.model || '')}">${esc(s.model || '—')}</strong></div>
          <div class="row"><span>思考档位</span><strong>${esc(THINKING_FULL[s.effective?.thinking || s.thinking] || s.effective?.thinking || '—')}</strong></div>
          <div class="row"><span>本群设置</span><strong>${esc(s.settings?.provider === 'auto' || !s.settings?.provider ? '跟随全局' : `${s.settings.provider}${s.settings.model ? ` · ${s.settings.model}` : ''}`)}</strong></div>
          <div class="row"><span>机器人角色</span><strong>${esc({ admin: '管理员', owner: '群主', member: '普通成员', unknown: '未知' }[s.role || 'unknown'] || s.role || '未知')}</strong></div>
          <div class="row"><span>生效渠道</span><strong>${s.effective?.provider === 'auto' ? '跟随全局' : esc(s.effective?.provider || '—')}</strong></div>
        </div>
      </div>

      <div class="d-section">
        <h5>${iconSvg('activity', 12)} 运行指标</h5>
        <div class="d-kv">
          <div class="row"><span>会话状态</span><strong>${esc((STATE_META[rt.state] || {}).label || rt.state || '—')}</strong></div>
          <div class="row"><span>最近响应</span><strong>${fmtMs(rt.lastLatencyMs)}</strong></div>
          <div class="row"><span>最近成功</span><strong>${esc(relTime(rt.lastSuccessAt))}</strong></div>
          <div class="row"><span>降级次数</span><strong>${fmtInt(rt.fallbackCount || 0)}</strong></div>
          <div class="row"><span>限流次数</span><strong>${fmtInt(rt.rateLimitCount || 0)}</strong></div>
          <div class="row"><span>Token 累计</span><strong>${fmtCompact(tokens.total || 0)} <span class="muted">(${fmtInt(tokens.prompt || 0)}↑ / ${fmtInt(tokens.completion || 0)}↓)</span></strong></div>
          <div class="row"><span>待处理 / 消息数</span><strong>${fmtInt(rt.pending || 0)} / ${fmtInt(s.messageCount || 0)}</strong></div>
        </div>
        ${rt.lastFallbackInfo ? `<div class="m-error" style="background:rgba(167,139,250,.1);border-color:rgba(167,139,250,.28);color:#ddd6fe;margin-top:8px">最近降级：${esc(rt.lastFallbackInfo.from || '')} → ${esc(rt.lastFallbackInfo.to || '')} · ${esc(relTime(rt.lastFallbackInfo.at))}${rt.lastFallbackInfo.reason ? `<br><span style="opacity:.8">原因：${esc(rt.lastFallbackInfo.reason)}</span>` : ''}</div>` : ''}
        ${rt.lastError ? `<div class="m-error" style="margin-top:8px">最近错误：${esc(rt.lastError)}</div>` : ''}
        ${(info.fallbackReplies || []).length ? `<div style="margin-top:8px"><div class="muted" style="font-size:11px;margin-bottom:5px">降级回答记录</div>${info.fallbackReplies.slice().reverse().map((x) => `<div class="slot-row"><span class="s-name">${esc(x.model || '')} · ${esc(relTime(x.at))}</span><span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px" title="${esc(x.text || '')}">${esc(clip(x.text || '', 18))}</span></div>`).join('')}</div>` : ''}
      </div>

      <div class="d-section">
        <h5>${iconSvg('link', 12)} 会话槽位（${slots.length}）</h5>
        ${slots.length ? slots.map(([key, slot]) => {
    const active = key === `${s.provider}|${s.model}`;
    return `<div class="slot-row ${active ? 'active' : ''}"><span class="s-name">${esc(key)}</span><span class="muted" style="flex:none;font-size:11px">${slot.dialogCount ? `${slot.dialogCount} 条对话` : '已保存'}${active ? ' · 当前' : ''}</span></div>`;
  }).join('') : '<div class="muted" style="font-size:12px">暂无已保存的会话槽位，发出第一条消息后生成</div>'}
      </div>

      <div class="d-section">
        <h5>${iconSvg('users', 12)} 群成员（${members.length || info.memberCount || 0}）</h5>
        ${members.length ? members.map((m) => `<div class="member-row">
          ${avatarHtml({ name: m.nickname, url: m.avatar, size: 'sm', bot: m.isBot, seed: String(m.id) })}
          <div class="m-info"><strong>${esc(m.nickname)} ${m.isMe ? '<span class="tag accent" style="padding:0 5px;font-size:10px">机器人</span>' : ''}</strong><span>${esc([m.role ? ({ owner: '群主', admin: '管理员', member: '成员' }[m.role] || m.role) : '', m.title].filter(Boolean).join(' · ') || `ID ${m.id ?? '—'}`)}</span></div>
          ${m.online === true ? '<span class="tag green" style="padding:0 6px;font-size:10px">在线</span>' : ''}
        </div>`).join('') : '<div class="muted" style="font-size:12px">暂无成员数据（私聊/演示会话可能没有）</div>'}
      </div>
    </div>`;
  $('#drawer-close').onclick = () => { S.drawerOpen = false; renderChatHeader(); renderDrawer(); };
  const recheckBtn = $('#drawer-recheck');
  if (recheckBtn) recheckBtn.onclick = () => recheckSession(s);
}

// ---- 群操作 ----
async function setGroupSettings(id, patch) {
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(id)}/settings`, { method: 'PATCH', body: patch });
    if (res.status) {
      const old = S.status;
      S.status = res.status;
      if (old && !res.status.models && old.models) res.status.models = old.models;
    }
    if (res.session && S.status) {
      const idx = (S.status.sessions || []).findIndex((x) => x.id === id);
      if (idx >= 0) S.status.sessions[idx] = res.session;
    }
    renderChatHeader();
    renderChatStrip();
    renderChatList();
    renderChrome();
    return res;
  } catch (e) {
    toast(e.message, 'err');
    throw e;
  }
}

async function setGroupThinking(level) {
  const id = S.selectedSession;
  if (!id) return;
  try {
    await setGroupSettings(id, { thinking: level });
    toast(`本群思考档位已切到 ${THINKING_LABEL[level] || level}`, 'ok');
    loadSessionInfo(id, { silent: true });
  } catch { /* toast 已弹 */ }
}

async function togglePause(s) {
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(s.id)}/pause`, { method: 'POST', body: { paused: !s.paused } });
    if (S.status) {
      const idx = (S.status.sessions || []).findIndex((x) => x.id === s.id);
      if (idx >= 0) {
        S.status.sessions[idx] = { ...S.status.sessions[idx], ...(res.session || {}), paused: res.paused };
      }
    }
    toast(res.paused ? '已暂停自动回复：新消息只进入待处理队列' : '已恢复自动回复，正在补处理积压消息', 'ok');
    renderChatHeader();
    renderChatList();
    loadMessages(s.id, true);
  } catch (e) { toast(e.message, 'err'); }
}

async function resetMemory(s) {
  const ok = await confirmDialog({
    title: '清空群会话记忆',
    message: `将丢弃群 <code>${esc(s ? sessionTitle(s) : S.selectedSession)}</code>（#${esc(s?.id || S.selectedSession)}）的模型上下文：<br><br>· 已保存的 LLM 会话 / 对话历史会被清除<br>· 待处理消息、每群设置（启用/模型/思考）保留<br>· 下一条消息会开启全新会话`,
    okText: '清空记忆', danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(S.selectedSession)}/reset`, { method: 'POST', body: {} });
    toast('已清空该群会话记忆', 'ok');
    loadMessages(S.selectedSession, true);
    loadSessionInfo(S.selectedSession, { silent: true });
    refreshStatus();
  } catch (e) { toast(e.message, 'err'); }
}

async function recheckSession(s) {
  const id = s?.id || S.selectedSession;
  if (!id) return;
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(id)}/recheck`, { method: 'POST', body: {} });
    if (res.session && S.status) {
      const idx = (S.status.sessions || []).findIndex((x) => x.id === id);
      if (idx >= 0) S.status.sessions[idx] = res.session;
      if (S.sessionInfo?.id === id) S.sessionInfo.session = res.session;
    }
    if (res.conversationUnavailable) {
      toast(`仍不可用：${linkReasonShort(res.session || s)}`, 'warn', '重新检测');
    } else {
      toast('会话已恢复可访问', 'ok', '重新检测');
    }
    renderChatList();
    renderChatHeader();
    renderChatStrip();
    if (S.drawerOpen) loadSessionInfo(id, { silent: true });
    loadMessages(id, true);
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function unlimitSession(s) {
  try {
    await api(`/api/sessions/${encodeURIComponent(s?.id || S.selectedSession)}/unlimit`, { method: 'POST', body: {} });
    toast('已解除该群限流冷却并触发待处理消息', 'ok');
    refreshStatus();
    loadMessages(S.selectedSession, true);
  } catch (e) { toast(e.message, 'err'); }
}

// ---- ModelPicker ----
function openModelPicker(s) {
  const curProv = s.effective?.provider || s.provider || 'auto';
  const curModel = s.effective?.model || s.model || '';
  const curSetting = s.settings || { provider: 'auto', model: '', thinking: '' };
  const curKey = s.settings?.provider === 'auto' || !s.settings?.provider ? 'auto|' : `${s.settings.provider}|${s.settings.model || ''}`;
  const thinking = s.effective?.thinking || s.thinking || 'fast';

  const modal = openModal({
    title: '切换本群模型',
    wide: true,
    bodyHtml: `
      <div class="picker-search">
        ${iconSvg('search', 15)}
        <input id="picker-q" type="search" placeholder="搜索模型、提供方或标签（如：降级 / 视觉 / 思考 / GLM）…" autocomplete="off">
      </div>
      <div class="picker-list" id="picker-list"></div>
      <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--line);display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span class="muted" style="font-size:12px">本群思考档位（未单独设置时跟随全局）</span>
        <div class="think-seg" id="picker-think">
          ${['', 'fast', 'deep', 'max'].map((lv) => `<button class="${(curSetting.thinking || '') === lv ? 'active' : ''}" data-lv="${lv}">${lv === '' ? '跟随全局' : THINKING_LABEL[lv]}</button>`).join('')}
        </div>
      </div>`,
    footHtml: `<span class="muted" style="flex:1;font-size:12px">网页通道（GLM 网页版 / 千问 / 元宝）仅支持手动选择，不参与自动降级；AMD 主模型 429/异常时自动降级到 GLM-5.3-Flash。</span><button class="btn ghost" data-close>关闭</button>`,
  });

  let pickThinking = curSetting.thinking || '';
  let pickKey = curKey;

  const renderList = (q = '') => {
    const box = $('#picker-list', modal.el);
    if (!box) return;
    const quality = q.trim().toLowerCase();
    const models = S.models.length ? S.models : MODELS_FALLBACK;
    const match = (m) => {
      if (!quality) return true;
      const hay = `${m.label} ${m.model} ${m.provider} ${m.groupLabel || ''} ${(m.tags || []).join(' ')} ${m.description || ''}`.toLowerCase();
      return quality.split(/\s+/).every((w) => hay.includes(w));
    };
    const groups = [];
    for (const m of models) {
      if (!match(m)) continue;
      let g = groups.find((x) => x.id === m.group);
      if (!g) { g = { id: m.group, label: m.groupLabel || m.group, items: [] }; groups.push(g); }
      g.items.push(m);
    }
    if (!groups.length) {
      box.innerHTML = `<div class="picker-empty">没有匹配「${esc(q)}」的模型</div>`;
      return;
    }
    const iconCls = (m) => m.provider === 'amd' ? 'amd' : m.provider === 'auto' ? 'auto' : m.provider === 'chatglm' ? 'chatglm' : m.provider === 'qianwen-web' ? 'qianwen' : 'yuanbao';
    const iconTxt = (m) => m.provider === 'amd' ? 'AMD' : m.provider === 'auto' ? '自动' : m.provider === 'chatglm' ? 'GLM' : m.provider === 'qianwen-web' ? '千问' : '元宝';
    const tagCls = (t) => t === '默认' ? 'accent' : t === '自动降级' ? 'violet' : t === '仅手动' ? 'outline' : t === '需配置 Key' ? 'red' : t === '视觉' ? 'cyan' : t === '思考' ? 'pink' : t === '联网' ? 'green' : '';
    box.innerHTML = groups.map((g) => `
      <div>
        <div class="picker-group-title">${esc(g.label)}${g.id === 'web' ? ' <span class="tag outline" style="text-transform:none">不进自动降级</span>' : ''}</div>
        ${g.items.map((m) => {
    const selected = m.key === pickKey || (m.provider === 'amd' && m.key === `amd|${curModel}` && curSetting.provider === 'auto' && m.key === pickKey);
    const isCur = m.key === pickKey;
    return `<button class="picker-item ${isCur ? 'selected' : ''}" data-key="${esc(m.key)}" ${m.disabled ? 'disabled' : ''}>
            <span class="pi-ico ${iconCls(m)}">${iconTxt(m)}</span>
            <span class="pi-body">
              <span class="pi-name">${esc(m.label)}${m.key === `amd|${S.status?.overview?.amd?.model || ''}` ? '' : ''}</span>
              <span class="pi-desc">${esc(m.description || '')}</span>
              <span class="pi-tags">${(m.tags || []).map((t) => `<span class="tag ${tagCls(t)}" style="padding:0 6px;font-size:10.5px">${esc(t)}</span>`).join('')}</span>
              ${m.disabled ? `<span class="pi-disabled">${iconSvg('x', 12)} ${esc(m.disabledReason || '当前不可用')}</span>` : ''}
            </span>
            <span class="pi-check">${isCur ? iconSvg('check', 13) : ''}</span>
          </button>`;
  }).join('')}
      </div>`).join('');
    $$('.picker-item', box).forEach((b) => {
      b.onclick = async () => {
        if (b.disabled) return;
        const key = b.dataset.key;
        const hit = (S.models.length ? S.models : MODELS_FALLBACK).find((m) => m.key === key);
        if (!hit) return;
        pickKey = key;
        const patch = {
          provider: hit.provider,
          model: hit.provider === 'auto' ? '' : hit.model,
          thinking: pickThinking || '',
        };
        try {
          await setGroupSettings(s.id, patch);
          modal.close();
          toast(`已切换为 ${hit.label}`, 'ok');
          loadSessionInfo(s.id, { silent: true });
        } catch { /* toast 已弹 */ }
      };
    });
  };

  $('#picker-q', modal.el).oninput = (e) => renderList(e.target.value);
  $$('#picker-think [data-lv]', modal.el).forEach((b) => {
    b.onclick = () => {
      pickThinking = b.dataset.lv;
      $$('#picker-think [data-lv]', modal.el).forEach((x) => x.classList.toggle('active', x === b));
      // 立即保存思考档位（模型选择还没点的保持原样）
      setGroupSettings(s.id, { thinking: pickThinking }).then(() => {
        toast(pickThinking ? `本群思考档位已切到 ${THINKING_LABEL[pickThinking]}` : '本群思考档位已恢复跟随全局', 'ok');
      }).catch(() => {});
    };
  });
  renderList();
  modal.el.querySelectorAll('.modal-foot [data-close]').forEach((b) => b.addEventListener('click', modal.close));
  setTimeout(() => $('#picker-q', modal.el)?.focus(), 40);
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
function renderConfig() {
  const content = $('#content');
  const cfg = S.config;
  if (!cfg) {
    content.innerHTML = `<div class="cfg-layout"><div class="card pad"><div class="skeleton sk-line w40"></div><div class="skeleton sk-line w80"></div><div class="skeleton sk-line w60"></div><div class="skeleton sk-line w80"></div></div></div>`;
    return;
  }
  const schema = cfg.schema || { sections: [], readonly: [] };
  const sections = schema.sections || [];
  const activeSection = sections.find((x) => x.id === S.configTab) || sections[0];
  const draft = S.configDraft || {};
  const dirty = S.configDirtyKeys.size > 0;

  content.innerHTML = `<div class="cfg-layout">
    <div class="card pad" style="padding:16px 18px">
      <div class="cfg-tabs" id="cfg-tabs"></div>
      <div class="cfg-providers" id="cfg-providers" style="margin-top:14px"></div>
    </div>
    ${activeSection ? renderConfigSection(activeSection, draft) : ''}
    <div class="card pad">
      <div class="cfg-section-head">
        <div class="sec-ico">${iconSvg('shield', 18)}</div>
        <div><h2>环境与凭证 <small>Readonly · Masked</small></h2><p>这些项来自 <code>.env</code> / 环境变量，只能在服务器修改后重启；密钥仅显示脱敏提示，不会下发明文。</p></div>
      </div>
      <div class="env-table" id="env-table"></div>
    </div>
    <div class="card pad" style="padding:18px 20px">
      <div class="card-head" style="margin-bottom:10px">
        <div><h3 class="card-title">${iconSvg('save', 16)} 状态备份与同步</h3><p class="card-sub">${esc(S.status?.state?.syncEnabled ? `已配置同步（${S.status?.state?.syncMode || ''}）：${S.status?.state?.syncUrl || ''}` : '未配置云端状态同步；可手动导出/导入 state 文件')}</p></div>
        <div class="state-io">
          <button class="btn sm subtle" id="btn-export-state">${iconSvg('download', 14)} 导出 state</button>
          <button class="btn sm subtle" id="btn-import-state">${iconSvg('upload', 14)} 导入 state</button>
          <button class="btn sm subtle" id="btn-sync-now" ${S.status?.state?.syncEnabled ? '' : 'disabled'}>${iconSvg('refresh', 14)} 立即同步</button>
          <button class="btn sm danger" id="btn-reconnect">${iconSvg('link', 14)} 重连驱动</button>
        </div>
      </div>
    </div>
    <div class="save-bar ${dirty ? 'dirty' : ''}" id="save-bar">
      <span class="sb-dot"></span>
      <div class="sb-info" id="save-info">${dirty ? `有 ${S.configDirtyKeys.size} 项修改未保存` : '当前配置与运行中的机器人一致'}</div>
      <button class="btn ghost" id="btn-discard" ${dirty ? '' : 'disabled'}>放弃更改</button>
      <button class="btn primary" id="btn-save" ${dirty ? '' : 'disabled'}>${iconSvg('save', 14)} 保存并应用</button>
    </div>
  </div>`;

  renderConfigTabs(sections);
  renderProviders(cfg.providers || []);
  renderEnvTable(cfg.env || []);
  renderSaveBar();
  bindConfigActions();
  if (activeSection) bindConfigFields();
}

function renderConfigTabs(sections) {
  const box = $('#cfg-tabs');
  if (!box) return;
  const icons = { model: 'cpu', limits: 'gauge', reply: 'message' };
  box.innerHTML = sections.map((s) => `<button class="cfg-tab ${s.id === S.configTab ? 'active' : ''}" data-sec="${esc(s.id)}">${iconSvg(icons[s.id] || 'cpu', 15)} ${esc(s.title)}</button>`).join('');
  $$('.cfg-tab', box).forEach((b) => {
    b.onclick = () => {
      if (S.configDirtyKeys.size) {
        // 切分区前保留草稿，直接切换
      }
      S.configTab = b.dataset.sec;
      renderConfig();
      window.scrollTo?.({ top: 0 });
    };
  });
}

function renderProviders(providers) {
  const box = $('#cfg-providers');
  if (!box) return;
  const roleTag = (p) => p.autoFallback ? '<span class="tag violet">默认 · 可自动降级</span>' : '<span class="tag outline">仅手动</span>';
  box.innerHTML = providers.map((p) => `<div class="prov-tile">
    <div class="p-top"><i class="${p.ready ? 'ok' : ''}"></i>${esc(p.label)}</div>
    <div class="p-env" title="${esc(p.keyEnv)}">${esc(p.keyEnv)}</div>
    <div class="p-tags">${roleTag(p)}${p.vision ? '<span class="tag cyan">视觉</span>' : ''}${p.builtinNetworking ? '<span class="tag green">联网</span>' : ''}${p.ready ? '' : '<span class="tag red">未配置</span>'}</div>
  </div>`).join('');
}

function fieldSourceBadge(field, cfg) {
  // 运行期覆盖存在时显示「运行期覆盖」；否则显示来源环境变量
  const editable = cfg?.editable || {};
  const cur = editable[field.key];
  const isDefault = Array.isArray(field.default)
    ? JSON.stringify(cur || []) === JSON.stringify(field.default)
    : String(cur ?? '') === String(field.default ?? '');
  if (!isDefault) return `<span class="src-badge runtime" title="当前生效值来自控制台运行期配置（.state/runtime.json）">运行期覆盖</span>`;
  return `<span class="src-badge" title="来源：${esc(field.source || '默认值')}">${esc(field.source || '默认值')}</span>`;
}

function renderConfigSection(section, draft) {
  const fields = section.fields || [];
  const icons = { model: 'cpu', limits: 'gauge', reply: 'message' };
  return `<div class="card pad cfg-section" data-section="${esc(section.id)}">
    <div class="cfg-section-head">
      <div class="sec-ico">${iconSvg(icons[section.id] || 'cpu', 18)}</div>
      <div><h2>${esc(section.title)} <small>${esc(section.subtitle || '')}</small></h2><p>${esc(section.description || '')}</p></div>
    </div>
    ${fields.map((f) => renderConfigField(f, draft[f.key], S.configErrors[f.key])).join('')}
  </div>`;
}

function renderConfigField(f, value, error) {
  let control = '';
  const id = `cf-${f.key}`;
  if (f.type === 'boolean') {
    control = `<label class="switch" title="${esc(f.label)}"><input type="checkbox" id="${id}" data-key="${esc(f.key)}" data-type="boolean" ${value ? 'checked' : ''}><span class="track"></span></label>`;
  } else if (f.type === 'select') {
    control = `<select id="${id}" data-key="${esc(f.key)}" data-type="select">${(f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  } else if (f.type === 'number') {
    control = `<div class="input-wrap"><input type="number" id="${id}" data-key="${esc(f.key)}" data-type="number" value="${esc(value ?? '')}" min="${f.min ?? ''}" max="${f.max ?? ''}" step="${f.step ?? 1}"><span class="unit">${esc(f.unit || '')}</span></div>
      <div class="range-hint"><span>${f.min !== undefined ? `最小 ${f.min}` : ''}</span><span>${f.max !== undefined ? `最大 ${f.max}` : ''}</span></div>`;
  } else if (f.type === 'text') {
    control = `<input type="text" id="${id}" data-key="${esc(f.key)}" data-type="text" value="${esc(value ?? '')}" maxlength="${f.maxLength ?? 60}">`;
  } else if (f.type === 'tags') {
    const list = Array.isArray(value) ? value : [];
    const sug = (f.suggestions || []).filter((x) => !list.includes(x));
    control = `<div class="tags-input" data-tags-for="${esc(f.key)}">
        ${list.map((x) => `<span class="tag accent">${esc(x)}<button type="button" data-remove-tag="${esc(x)}" aria-label="移除">×</button></span>`).join('')}
        <input type="text" id="${id}" data-key="${esc(f.key)}" data-type="tags" placeholder="${list.length ? '输入模型名后回车添加…' : '输入模型名后回车添加'}" autocomplete="off">
      </div>
      ${sug.length ? `<div class="tag-suggest">${sug.map((x) => `<button type="button" data-add-tag="${esc(x)}">+ ${esc(x)}</button>`).join('')}</div>` : ''}`;
  } else {
    control = `<input type="text" id="${id}" data-key="${esc(f.key)}" data-type="text" value="${esc(value ?? '')}">`;
  }
  return `<div class="field ${error ? 'field-error' : ''}" data-field="${esc(f.key)}">
    <div class="field-info">
      <div class="f-label">${esc(f.label)} ${fieldSourceBadge(f, S.config)}</div>
      <div class="f-help">${esc(f.help || '')}</div>
    </div>
    <div class="field-control">${control}<div class="err-msg" data-err="${esc(f.key)}">${esc(error || '')}</div></div>
  </div>`;
}

function renderEnvTable(env) {
  const box = $('#env-table');
  if (!box) return;
  if (!env.length) { box.innerHTML = '<div class="empty">无环境信息</div>'; return; }
  box.innerHTML = `<div class="env-row head"><div>名称 / 变量</div><div>当前值（已脱敏）</div><div style="text-align:right">状态</div></div>` + env.map((e) => `
    <div class="env-row">
      <div class="e-label"><strong>${esc(e.label)}</strong><code>${esc(e.env)}</code></div>
      <div class="e-val">${esc(e.value || '—')}${e.note ? `<span class="note">${esc(e.note)}</span>` : ''}</div>
      <div class="e-state">
        ${e.secret ? '<span class="tag outline">密钥</span>' : ''}
        ${e.set ? '<span class="tag green">已配置</span>' : '<span class="tag">未配置</span>'}
      </div>
    </div>`).join('');
}

function renderSaveBar() {
  const bar = $('#save-bar');
  if (!bar) return;
  const dirty = S.configDirtyKeys.size > 0;
  bar.classList.toggle('dirty', dirty);
  const info = $('#save-info');
  if (info) info.textContent = dirty ? `有 ${S.configDirtyKeys.size} 项修改未保存：${[...S.configDirtyKeys].join('、')}` : '当前配置与运行中的机器人一致';
  const save = $('#btn-save');
  if (save) save.disabled = !dirty || Object.keys(S.configErrors).length > 0;
  const disc = $('#btn-discard');
  if (disc) disc.disabled = !dirty;
}

function findFieldSpec(key) {
  for (const sec of (S.config?.schema?.sections || [])) {
    const f = (sec.fields || []).find((x) => x.key === key);
    if (f) return f;
  }
  return null;
}

function validateFieldValue(spec, value) {
  if (!spec) return '';
  if (spec.type === 'number') {
    const n = Number(value);
    if (value === '' || value === null || !Number.isFinite(n)) return '请输入数字';
    if (spec.min !== undefined && n < spec.min) return `不能小于 ${spec.min}`;
    if (spec.max !== undefined && n > spec.max) return `不能大于 ${spec.max}`;
    if (spec.step && spec.step >= 1 && !Number.isInteger(n)) return '必须是整数';
    return '';
  }
  if (spec.type === 'text') {
    const v = String(value ?? '').trim();
    if (!v) return '不能为空';
    if (spec.maxLength && v.length > spec.maxLength) return `长度不能超过 ${spec.maxLength}`;
    if (spec.pattern) { try { if (!new RegExp(spec.pattern).test(v)) return '包含不允许的字符'; } catch { /* 忽略 */ } }
    return '';
  }
  if (spec.type === 'tags') {
    const list = Array.isArray(value) ? value : [];
    if (spec.minItems && list.length < spec.minItems) return `至少 ${spec.minItems} 个`;
    if (spec.maxItems && list.length > spec.maxItems) return `最多 ${spec.maxItems} 个`;
    if (list.some((x) => !/^[A-Za-z0-9._:-]{1,64}$/.test(x))) return '模型名只能包含字母/数字/._:-';
    return '';
  }
  if (spec.type === 'select') {
    if (spec.options && spec.options.length && !spec.options.some((o) => String(o.value) === String(value))) return '不是可选项';
    return '';
  }
  return '';
}

function setDraftValue(key, value) {
  const spec = findFieldSpec(key);
  S.configDraft[key] = value;
  const err = validateFieldValue(spec, value);
  if (err) S.configErrors[key] = err; else delete S.configErrors[key];
  const fieldEl = $(`[data-field="${key}"]`);
  if (fieldEl) {
    fieldEl.classList.toggle('field-error', Boolean(err));
    const errEl = $(`[data-err="${key}"]`, fieldEl);
    if (errEl) errEl.textContent = err;
  }
  const base = S.config?.editable || {};
  const orig = base[key];
  const same = Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(Array.isArray(orig) ? orig : []) : String(value ?? '') === String(orig ?? '');
  if (same) S.configDirtyKeys.delete(key); else S.configDirtyKeys.add(key);
  renderSaveBar();
}

function bindConfigFields() {
  // 普通输入（number/select/boolean/text）
  $$('[data-key][data-type]').forEach((el) => {
    const key = el.dataset.key;
    const type = el.dataset.type;
    if (type === 'tags') {
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          const raw = el.value.trim().replace(/[,，]+$/, '');
          if (!raw) return;
          const spec = findFieldSpec(key);
          const list = [...(S.configDraft[key] || [])];
          for (const part of raw.split(/[,，\s]+/).filter(Boolean)) if (!list.includes(part)) list.push(part);
          const err = validateFieldValue(spec, list);
          if (err) { setDraftValue(key, list); S.configErrors[key] = err; }
          setDraftValue(key, list);
          renderConfig();
          setTimeout(() => $(`#cf-${key}`)?.focus(), 0);
        } else if (e.key === 'Backspace' && !el.value) {
          const list = [...(S.configDraft[key] || [])];
          if (list.length) { list.pop(); setDraftValue(key, list); renderConfig(); setTimeout(() => $(`#cf-${key}`)?.focus(), 0); }
        }
      };
      return;
    }
    const handler = () => {
      let v;
      if (type === 'boolean') v = el.checked;
      else if (type === 'number') v = Number(el.value);
      else v = el.value;
      setDraftValue(key, v);
    };
    el.oninput = handler;
    el.onchange = handler;
  });
  // tags 移除 / 建议添加
  $$('[data-remove-tag]').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      const wrap = btn.closest('[data-tags-for]');
      const key = wrap?.dataset.tagsFor;
      if (!key) return;
      const list = (S.configDraft[key] || []).filter((x) => x !== btn.dataset.removeTag);
      setDraftValue(key, list);
      renderConfig();
      setTimeout(() => $(`#cf-${key}`)?.focus(), 0);
    };
  });
  $$('[data-add-tag]').forEach((btn) => {
    btn.onclick = () => {
      const wrap = btn.closest('.field-control');
      const key = wrap?.querySelector('[data-tags-for]')?.dataset.tagsFor;
      if (!key) return;
      const list = [...(S.configDraft[key] || [])];
      if (!list.includes(btn.dataset.addTag)) list.push(btn.dataset.addTag);
      setDraftValue(key, list);
      renderConfig();
      setTimeout(() => $(`#cf-${key}`)?.focus(), 0);
    };
  });
}

function bindConfigActions() {
  const save = $('#btn-save');
  if (save) save.onclick = saveConfig;
  const disc = $('#btn-discard');
  if (disc) disc.onclick = () => {
    S.configDraft = cloneEditable(S.config);
    S.configDirtyKeys.clear();
    S.configErrors = {};
    renderConfig();
    toast('已放弃未保存的修改', 'info');
  };
  const ex = $('#btn-export-state');
  if (ex) ex.onclick = exportStateFile;
  const im = $('#btn-import-state');
  if (im) im.onclick = importStateFile;
  const sn = $('#btn-sync-now');
  if (sn) sn.onclick = async () => {
    sn.disabled = true;
    try { await api('/api/state/sync-now', { method: 'POST', body: {} }); toast('状态同步完成', 'ok'); refreshStatus(); }
    catch (e) { toast(e.message, 'err'); } finally { sn.disabled = false; }
  };
  const rc = $('#btn-reconnect');
  if (rc) rc.onclick = async () => {
    try { await api('/api/driver/reconnect', { method: 'POST', body: {} }); toast('已触发驱动重连', 'ok'); refreshStatus(); }
    catch (e) { toast(e.message, 'err'); }
  };
}

async function saveConfig() {
  const patch = {};
  for (const key of S.configDirtyKeys) patch[key] = S.configDraft[key];
  if (!Object.keys(patch).length) return;
  // 提交前本地校验
  const bad = {};
  for (const [k, v] of Object.entries(patch)) {
    const err = validateFieldValue(findFieldSpec(k), v);
    if (err) bad[k] = err;
  }
  S.configErrors = bad;
  if (Object.keys(bad).length) {
    renderConfig();
    toast(Object.values(bad)[0], 'err', '配置校验未通过');
    return;
  }
  const btn = $('#btn-save');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const res = await api('/api/config', { method: 'PATCH', body: patch });
    S.config = res;
    if (res.applied) Object.assign(S.config.editable || {}, res.applied);
    S.configDraft = cloneEditable(S.config);
    S.configDirtyKeys.clear();
    S.configErrors = {};
    if (res.status) {
      const oldModels = S.status?.models;
      S.status = res.status;
      S.models = res.status.models || oldModels || S.models;
    }
    renderConfig();
    renderChrome();
    toast(`已保存并应用：${Object.keys(patch).join('、')}`, 'ok', '配置已更新');
    scheduleRefresh(300);
  } catch (e) {
    if (e.data?.errors) {
      S.configErrors = { ...S.configErrors, ...e.data.errors };
      renderConfig();
    }
    toast(e.message, 'err', '保存失败');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function exportStateFile() {
  try {
    const res = await api('/api/state/export');
    const blob = new Blob([JSON.stringify(res.state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `xcai-state-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast(`已导出（${res.summary?.sessions ?? 0} 个会话）`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

function importStateFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    let parsed;
    try { parsed = JSON.parse(await file.text()); } catch { toast('文件不是合法 JSON', 'err'); return; }
    const stateObj = parsed?.state && typeof parsed.state === 'object' ? parsed.state : parsed;
    const ok = await confirmDialog({
      title: '导入 state',
      message: `将把 <code>${esc(file.name)}</code> 合并进当前状态（会话 <code>${Object.keys(stateObj.sessions || {}).length}</code> 个，旧版遗留槽位会按 schema v2 自动迁移）。<br><br>合并只补充/更新较新条目，不会清空本地已有会话。`,
      okText: '合并导入',
    });
    if (!ok) return;
    try {
      const res = await api('/api/state/import', { method: 'POST', body: { mode: 'merge', state: stateObj } });
      toast(`导入完成：${res.summary?.sessions ?? 0} 个会话`, 'ok');
      refreshStatus();
    } catch (e) { toast(e.message, 'err'); }
  };
  input.click();
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------
const LOG_BADGE = { debug: 'DEBUG', info: 'INFO', warn: 'WARN', error: 'ERROR' };

function renderLogs() {
  const content = $('#content');
  content.innerHTML = `<div class="logs-view">
    <div class="logs-toolbar">
      <div class="search-box">${iconSvg('search', 15)}<input id="log-search" type="search" placeholder="过滤日志内容 / 标签…" value="${esc(S.logSearch)}" autocomplete="off"></div>
      <div style="display:flex;gap:5px" id="log-levels"></div>
      <span class="sp"></span>
      <span class="tag ${S.sseConnected ? 'green' : 'amber'}" id="log-stream-badge">${S.sseConnected ? '实时流已连接' : '实时流重连中'}</span>
      <button class="btn sm subtle" id="btn-log-clear">清屏</button>
    </div>
    <div class="logs-list" id="logs-list"></div>
    <div class="logs-foot"><span id="logs-stats">—</span><span>快捷键：在输入框回车立即过滤</span></div>
  </div>`;
  renderLogLevels();
  renderLogsList();
  const input = $('#log-search');
  input.oninput = () => {
    if (input._t) clearTimeout(input._t);
    input._t = setTimeout(() => { S.logSearch = input.value; renderLogsList(); }, 150);
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') { S.logSearch = input.value; renderLogsList(); } };
  $('#btn-log-clear').onclick = () => {
    S.logs = [];
    renderLogsList();
    toast('已清空当前日志视图（不影响服务器日志）', 'info');
  };
}

function renderLogLevels() {
  const box = $('#log-levels');
  if (!box) return;
  const levels = ['all', 'debug', 'info', 'warn', 'error'];
  const counts = {};
  for (const e of S.logs) counts[e.level] = (counts[e.level] || 0) + 1;
  box.innerHTML = levels.map((lv) => `<button class="lv-chip ${lv} ${S.logFilterLevel === lv ? 'active' : ''}" data-lv="${lv}">${lv === 'all' ? '全部' : lv.toUpperCase()}${lv === 'all' ? ` ${S.logs.length}` : ` ${counts[lv] || 0}`}</button>`).join('');
  $$('.lv-chip', box).forEach((b) => {
    b.onclick = () => { S.logFilterLevel = b.dataset.lv; renderLogLevels(); renderLogsList(); };
  });
}

function matchLog(entry) {
  if (!entry) return false;
  if (S.logFilterLevel !== 'all' && entry.level !== S.logFilterLevel) return false;
  const q = S.logSearch.trim().toLowerCase();
  if (!q) return true;
  return q.split(/\s+/).every((w) => `${entry.level} ${entry.tag} ${entry.text}`.toLowerCase().includes(w));
}

function highlight(text, q) {
  const safe = esc(text);
  const kw = q.trim();
  if (!kw) return safe;
  const words = kw.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return safe;
  try {
    return safe.replace(new RegExp(`(${words.join('|')})`, 'gi'), '<mark>$1</mark>');
  } catch { return safe; }
}

function logRowHtml(e) {
  const q = S.logSearch;
  return `<div class="log-row">
    <span class="l-ts">${esc(e.ts || '')}</span>
    <span class="l-lv ${esc(e.level || 'info')}">${esc(LOG_BADGE[e.level] || e.level || '')}</span>
    <span class="l-tag" title="${esc(e.tag || '')}">${esc(e.tag || '')}</span>
    <span class="l-text">${highlight(e.text || '', q)}</span>
  </div>`;
}

function renderLogsList() {
  const box = $('#logs-list');
  if (!box) return;
  const list = S.logs.filter(matchLog);
  box.innerHTML = list.length ? list.slice(-500).map(logRowHtml).join('') : `<div class="empty" style="margin:auto"><div class="e-ico">${iconSvg('filter', 20)}</div><strong>${S.logs.length ? '没有匹配的日志' : '暂无日志'}</strong>${S.logs.length ? '调整级别或关键字试试' : '机器人启动后的日志会实时出现在这里'}</div>`;
  box.scrollTop = box.scrollHeight;
  const stats = $('#logs-stats');
  if (stats) stats.textContent = `显示 ${list.length} / 共 ${S.logs.length} 条 · 级别=${S.logFilterLevel === 'all' ? '全部' : S.logFilterLevel.toUpperCase()}${S.logSearch ? ` · 关键字「${S.logSearch}」` : ''}`;
  renderLogLevels();
}

function appendLogRowToDom(entry) {
  const box = $('#logs-list');
  if (!box) return;
  // 计数徽章需要跟随新日志刷新
  renderLogLevels();
  const stats = $('#logs-stats');
  if (stats) stats.textContent = `共 ${S.logs.length} 条（实时追加中）`;
  if (!matchLog(entry)) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const emptyEl = box.querySelector('.empty');
  if (emptyEl) box.innerHTML = '';
  const tmp = document.createElement('div');
  tmp.innerHTML = logRowHtml(entry);
  box.appendChild(tmp.firstElementChild);
  while (box.children.length > 500) box.firstElementChild.remove();
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// 全局事件绑定
// ---------------------------------------------------------------------------
function bindGlobal() {
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pwd = $('#login-password').value;
    const errEl = $('#login-error');
    const btn = $('#login-submit');
    errEl.textContent = '';
    if (!pwd) { errEl.textContent = '请输入密码'; return; }
    btn.disabled = true; btn.textContent = '验证中…';
    try {
      const res = await fetch('/api/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pwd }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { errEl.textContent = data.error || '登录失败'; return; }
      $('#login-password').value = '';
      $('#login').classList.add('hidden');
      $('#app').classList.remove('hidden');
      boot();
    } catch (err) {
      errEl.textContent = err.message || '网络错误';
    } finally { btn.disabled = false; btn.textContent = '进入控制台'; }
  });

  $('#side-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (!btn) return;
    if (btn.dataset.view === 'logs') updateLogBadge(true);
    switchView(btn.dataset.view);
  });

  $('#logout-btn').addEventListener('click', async () => {
    try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* 忽略 */ }
    showLogin();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!isAuthedView()) return;
    refreshStatus();
    if (S.selectedSession && S.view === 'chats') loadMessages(S.selectedSession, true);
  });

  window.addEventListener('resize', () => {
    // 小屏下如果抽屉打开则保持；这里仅防止隐藏状态残留
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function init() {
  bindGlobal();
  try {
    const res = await fetch('/api/ping', { credentials: 'same-origin' });
    if (res.ok) {
      $('#login').classList.add('hidden');
      $('#app').classList.remove('hidden');
      boot();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
}

init();
