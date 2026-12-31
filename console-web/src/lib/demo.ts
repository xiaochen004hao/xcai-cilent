/** 演示模式：在没有机器人后端时模拟控制台接口，所有数据都是虚构的 */

const now = () => Date.now();
const iso = (agoSec = 0) => new Date(now() - agoSec * 1000).toISOString();

const listeners: Record<string, Set<(d: any) => void>> = {};
const emit = (path: string, data: any) => listeners[path]?.forEach((fn) => fn(data));

export function demoSubscribe(path: string, fn: (d: any) => void) {
  (listeners[path] ||= new Set()).add(fn);
  if (path === "/api/logs/stream") logs.forEach(fn);
  return () => {
    listeners[path]?.delete(fn);
  };
}

const logs: any[] = [];
function log(level: string, text: string, tag = "XCAI", ago = 0) {
  const entry = { ts: now() - ago * 1000, level, tag, text };
  logs.push(entry);
  if (logs.length > 500) logs.shift();
  emit("/api/logs/stream", entry);
}
log("info", "════════ XCAI Bot 启动（演示数据） ════════", "XCAI", 900);
log("info", "主模型提供方: AMD GPU Cloud（GLM-5.3-Flash）", "XCAI", 899);
log("warn", "图片下载失败 404: https://example.com/a.png", "XCAI", 400);
log("info", "→ 提交 3 条（真人 3 / 回声 0） 86 字 · 思考 fast", "XCAI", 120);
log("info", "← GLM-5.3-Flash 1.8s · 24 字 · 哈哈这个我知道", "XCAI", 118);
log("error", "处理消息出错: 请求超时（演示）", "XCAI", 60);

const events: any[] = [];
let eventSeq = 0;
function event(type: string, data: any, ago = 0) {
  const ev = { id: ++eventSeq, ts: now() - ago * 1000, type, data };
  events.push(ev);
  emit("/api/events/stream", ev);
}
event("model.ok", { sessionId: "1024", model: "GLM-5.3-Flash", latencyMs: 1820, tokens: 2140 }, 300);
event("model.error", { sessionId: "2048", model: "GLM-5.3-Flash", error: "429 请求过于频繁", rateLimited: true }, 140);
event("fallback", { sessionId: "2048", model: "DeepSeek-V4.1-Flash", to: "DeepSeek-V4.1-Flash" }, 138);
event("model.ok", { sessionId: "1024", model: "GLM-5.3-Flash", latencyMs: 1310, tokens: 1877 }, 40);

function session(id: string, title: string, state: string, extra: any = {}) {
  return {
    id,
    title,
    avatarUrl: "",
    isGroup: true,
    state,
    enabled: true,
    paused: state === "paused",
    loaded: true,
    pending: 0,
    provider: "amd",
    providerLabel: "AMD GPU Cloud",
    model: "GLM-5.3-Flash",
    thinking: "fast",
    role: "member",
    memberCount: 42,
    messageCount: 318,
    settings: { enabled: true, provider: "auto", model: "", thinking: "" },
    effective: { provider: "amd", model: "GLM-5.3-Flash", thinking: "fast" },
    link: null,
    platformSlots: { "amd|GLM-5.3-Flash": { dialogCount: 26, updatedAt: iso(60) } },
    runtime: {
      state,
      pending: 0,
      lastLatencyMs: 1310,
      lastSuccessAt: now() - 40000,
      rateLimitCount: 0,
      fallbackCount: 0,
      lastError: "",
      tokens: { total: 48210, prompt: 41200, completion: 7010 },
    },
    ...extra,
  };
}

const sessions: any[] = [
  session("1024", "Scratch 创作者交流群", "idle", { role: "admin", memberCount: 128 }),
  session("2048", "CCW 摸鱼小分队", "fallback"),
  session("3001", "显卡与算力吹水群", "paused", { pending: 2 }),
  session("4096", "周末开黑", "idle", { enabled: false, settings: { enabled: false, provider: "auto", model: "", thinking: "" } }),
  session("5120", "已解散的测试群", "idle", {
    link: { status: "missing", unavailable: true, failCount: 3, totalFailures: 3, lastError: "Bot is not installed in this conversation", nextCheckAt: now() + 600000 },
  }),
];

const msg = (id: number, sender: string, content: string, ago: number, isMe = false) => ({
  id, sender, content, isMe, sender_id: isMe ? 1253 : sender.charCodeAt(0), type: "text", created_at: iso(ago), reactions: [],
});
const messages: Record<string, any[]> = {
  "1024": [
    msg(1, "小明", "有人知道 Scratch 怎么做平滑镜头吗", 600),
    msg(2, "XCAI", "用一个“镜头X”变量，每帧往目标值靠近一小段就行", 590, true),
    msg(3, "XCAI", "镜头X 增加 (目标 - 镜头X) / 5 这样", 588, true),
    msg(4, "阿橙", "学到了！！", 560),
    { ...msg(5, "小明", "@XCAI 顺便帮我算一下 1024*768", 130), reactions: [{ emoji: "👍", count: 2 }] },
    { ...msg(6, "XCAI", "786432", 128, true), fallback: true, fallbackModel: "DeepSeek-V4.1-Flash" },
  ],
  "2048": [msg(1, "团子", "今天又限流了？", 200), msg(2, "XCAI", "⏳ 等我缓一下哈", 195, true)],
  "3001": [msg(1, "老黄", "这波 MI300X 怎么样", 500)],
};

const AMD = ["GLM-5.3-Flash", "DeepSeek-V4.1-Flash", "Hy4.1-flash"];
const models = [
  { key: "auto|", provider: "auto", model: "", label: "跟随全局", shortLabel: "跟随全局", groupLabel: "全局默认", tags: ["默认"], description: "跟随配置页里的全局主模型" },
  ...AMD.map((m, i) => ({ key: `amd|${m}`, provider: "amd", model: m, label: `AMD · ${m}`, shortLabel: m, groupLabel: "AMD GPU Cloud", tags: [i ? "自动降级" : "默认", "视觉", "思考"], description: "AMD GPU Cloud API 模型" })),
  { key: "chatglm|glm-5.4", provider: "chatglm", model: "glm-5.4", label: "GLM 网页版", shortLabel: "GLM 网页版", groupLabel: "网页通道（仅手动）", tags: ["联网"], description: "chatglm.cn 网页版" },
  { key: "qianwen-web|tongyi-qwen38-flash-model", provider: "qianwen-web", model: "tongyi-qwen38-flash-model", label: "千问国内版", shortLabel: "千问", groupLabel: "网页通道（仅手动）", tags: ["需配置 Key"], disabled: true, disabledReason: "未登录千问：npm run qianwen:login" },
];

const editable: any = {
  model: "GLM-5.3-Flash", thinking: "fast", amdFallbackModels: ["DeepSeek-V4.1-Flash", "Hy4.1-flash"], chatglmNetworking: true,
  amdTimeout: 120000, amdConcurrency: 1, amdMinIntervalMs: 800, amdMaxRetries: 2,
  batchMs: 2000, throttleEnabled: true, echoLimit: 6, multiMsgDelayMs: 300,
};
const num = (key: string, section: string, label: string, unit: string, min: number, max: number, def: number, help: string) => ({ key, section, label, unit, min, max, default: def, type: "number", help });
const schema = {
  sections: [
    { id: "model", title: "模型与接入", description: "全局主模型、思考档位与降级链。", fields: [
      { key: "model", label: "AMD 全局主模型", type: "select", options: AMD.map((m) => ({ value: m, label: m })), default: AMD[0], help: "主提供方为 AMD 时使用的模型。" },
      { key: "thinking", label: "默认思考档位", type: "select", options: ["fast", "deep", "max"].map((v) => ({ value: v, label: v })), default: "fast", help: "没有单独设置的群跟随此值。" },
      { key: "amdFallbackModels", label: "自动降级模型链", type: "tags", suggestions: AMD, default: AMD.slice(1), help: "主模型限流/异常时按顺序顶上。" },
      { key: "chatglmNetworking", label: "GLM 网页版联网搜索", type: "boolean", default: true, help: "只对手动选择 GLM 网页版的群生效。" },
    ] },
    { id: "limits", title: "限流与重试", description: "主模型与降级模型共用同一个队列。", fields: [
      num("amdTimeout", "limits", "AMD 请求超时", "ms", 1000, 600000, 120000, "单次请求的最长等待时间。"),
      num("amdConcurrency", "limits", "AMD 最大并发", "路", 1, 8, 1, "调大容易触发 429。"),
      num("amdMinIntervalMs", "limits", "AMD 请求最小间隔", "ms", 0, 60000, 800, "建议 500~1000ms。"),
      num("amdMaxRetries", "limits", "AMD 失败重试次数", "次", 0, 8, 2, "429/5xx/超时时重试。"),
    ] },
    { id: "reply", title: "群聊行为", description: "消息合批、节流与气泡节奏。", fields: [
      num("batchMs", "reply", "消息防抖窗口", "ms", 0, 10000, 2000, "安静这么久后一起交给模型。"),
      { key: "throttleEnabled", label: "低活跃群节流模式", type: "boolean", default: true, help: "冷清群先攒消息，不急着发请求。" },
      num("echoLimit", "reply", "自主续发上限", "条", 1, 50, 6, "一条链路最多连发几条。"),
      num("multiMsgDelayMs", "reply", "多条气泡间隔", "ms", 0, 10000, 300, "连发时气泡之间的停顿。"),
    ] },
  ],
};

const config = () => ({
  ok: true,
  editable: { ...editable },
  schema,
  env: [
    { label: "AMD API Key", env: "XCAI_AMD_API_KEY", value: "••••demo", set: true, secret: true },
    { label: "KukeChat 机器人 Key", env: "XCAI_BOT_KEY", value: "••••demo", set: true, secret: true },
    { label: "千问国内版凭证", env: "XCAI_QIANWEN_COOKIE", value: "", set: false, secret: true },
    { label: "控制台监听", env: "XCAI_CONSOLE_PORT", value: "127.0.0.1:7788", set: true },
  ],
});

const stat = (model: string, calls: number, ok: number, rl: number, lat: number, tokens: number) => ({
  model, calls, ok, errors: calls - ok, rateLimits: rl, avgLatencyMs: lat, lastLatencyMs: lat - 120, successRate: Math.round((ok / calls) * 100), totalTokens: tokens, lastSuccessAt: now() - 40000, lastError: "",
});

const startedAt = now() - 3 * 3600_000 - 12 * 60_000;
function status() {
  return {
    ok: true,
    name: "XCAI",
    driver: { type: "DemoDriver", wsOpen: true, halted: false, reconnects: 1 },
    overview: {
      startedAt,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      main: { providerLabel: "AMD GPU Cloud", model: editable.model, thinking: editable.thinking },
      amd: { ready: true, model: editable.model, fallbackModels: editable.amdFallbackModels },
      calls: { calls: 214, ok: 205, errors: 9, rateLimits: 6, successRate: 96, avgLatencyMs: 1640, totalTokens: 486200, promptTokens: 421000, completionTokens: 65200 },
    },
    fallback: { enabled: true, models: editable.amdFallbackModels, count: 7 },
    limiter: { active: 0, queued: 0, maxConcurrent: editable.amdConcurrency, minIntervalMs: editable.amdMinIntervalMs, pauseRemainingMs: 0 },
    modelStats: {
      "amd|GLM-5.3-Flash": stat("GLM-5.3-Flash", 196, 188, 6, 1540, 438000),
      "amd|DeepSeek-V4.1-Flash": stat("DeepSeek-V4.1-Flash", 18, 17, 0, 2710, 48200),
    },
    models,
    sessions: sessions.map((s) => ({ ...s })),
    events: events.slice(-40),
    state: { savedSessions: sessions.length, syncEnabled: false, updatedAt: iso(30) },
  };
}

export async function demoRequest(path: string, method: string, body: any): Promise<any> {
  await new Promise((r) => setTimeout(r, 120));
  const [url] = path.split("?");
  if (url === "/api/status") return status();
  if (url === "/api/config") {
    if (method === "PATCH") {
      Object.assign(editable, body);
      log("info", `控制台更新配置：${Object.keys(body).join("、")}`);
    }
    return config();
  }
  if (url === "/api/logs") return { ok: true, logs: [...logs] };
  if (url === "/api/state/export") return { ok: true, state: { schemaVersion: 2, demo: true, sessions: {} }, summary: { sessions: 0 } };
  if (url === "/api/state/import") return { ok: true, summary: { sessions: sessions.length } };
  if (url === "/api/state/sync-now") throw new Error("演示模式未配置云端同步");
  if (url === "/api/driver/reconnect" || url === "/api/logout") return { ok: true };
  if (url.startsWith("/api/providers/")) {
    log("info", `控制台测试 ${body?.model} 成功`);
    return { ok: true, reply: "正常", latencyMs: 900 + Math.round(Math.random() * 600) };
  }

  const m = url.match(/^\/api\/sessions\/([^/]+)\/(\w+)$/);
  const s = m && sessions.find((x) => x.id === decodeURIComponent(m[1]));
  if (!m || !s) throw new Error("not found");
  const list = (messages[s.id] ||= []);
  const push = (sender: string, content: string, isMe: boolean) => list.push(msg(Math.max(0, ...list.map((x) => x.id)) + 1, sender, content, 0, isMe));
  const setState = (state: string) => {
    s.state = state;
    s.runtime.state = state;
  };
  switch (m[2]) {
    case "messages":
      return { ok: true, session: { ...s }, messages: [...list], pending: s.paused ? [{ sender: "老黄", content: "机器人在吗？" }] : [] };
    case "info":
      return { ok: true, id: s.id, title: s.title, description: "这是一个演示群聊", session: { ...s }, members: ["群主小林", "XCAI", "小明", "阿橙", "团子"].map((n, i) => ({ id: i + 1, nickname: n, role: i === 0 ? "owner" : i === 1 ? "admin" : "member", isMe: n === "XCAI" })) };
    case "send":
      push("XCAI", body.content, true);
      break;
    case "inject": {
      const name = body.name || "测试群友";
      push(name, body.kind === "poke" ? `${name} 戳了戳 XCAI` : body.kind === "joined" ? `${name} 加入了群聊` : body.kind === "interaction" ? `${name} 点击了按钮` : body.content, false);
      if (!s.paused && s.enabled) {
        setState("thinking");
        log("info", `控制台注入模拟事件 · 群${s.id}`);
        setTimeout(() => {
          push("XCAI", "收到～（这是演示模式的自动回复）", true);
          setState("idle");
          event("model.ok", { sessionId: s.id, model: s.model, latencyMs: 1200, tokens: 900 });
        }, 1500);
      }
      break;
    }
    case "pause":
      s.paused = body.paused;
      setState(body.paused ? "paused" : "idle");
      break;
    case "settings": {
      Object.assign(s.settings, body);
      if (body.enabled !== undefined) s.enabled = body.enabled;
      if (body.provider !== undefined) {
        const auto = body.provider === "auto";
        s.provider = auto ? "amd" : body.provider;
        s.model = auto ? editable.model : body.model;
        s.providerLabel = models.find((x) => x.provider === s.provider)?.groupLabel || s.provider;
      }
      if (body.thinking !== undefined) s.thinking = body.thinking || "fast";
      s.effective = { provider: s.provider, model: s.model, thinking: s.thinking };
      break;
    }
    case "reset":
      s.platformSlots = {};
      s.messageCount = 0;
      break;
    case "recheck":
      return { ok: true, session: { ...s }, conversationUnavailable: true };
    case "unlimit":
      setState("idle");
      break;
  }
  return { ok: true, session: { ...s }, paused: s.paused };
}
