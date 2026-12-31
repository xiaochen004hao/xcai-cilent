export const fmtNum = (n: any) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  return v.toLocaleString("en-US");
};
export const fmtMs = (ms: any) => {
  const v = Math.round(Number(ms) || 0);
  if (!v) return "—";
  return v < 1000 ? `${v}ms` : `${(v / 1000).toFixed(1)}s`;
};
export const fmtDur = (sec: any) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
};
const pad = (n: number) => String(n).padStart(2, "0");
export const fmtTime = (ts: any) => {
  const d = new Date(ts);
  return ts && !Number.isNaN(d.getTime()) ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : "—";
};
export const dayLabel = (ts: any) => {
  const d = new Date(ts);
  if (!ts || Number.isNaN(d.getTime())) return "";
  const today = new Date().toDateString();
  if (d.toDateString() === today) return "今天";
  if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return "昨天";
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
};
export const ago = (ts: any) => {
  const n = typeof ts === "string" ? Date.parse(ts) : Number(ts);
  if (!n) return "—";
  const diff = Date.now() - n;
  if (diff < 10000) return "刚刚";
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
};

export const sessionTitle = (s: any) => s?.title || (s?.isGroup === false ? `私聊 ${s.id}` : `群聊 #${s?.id}`);
export const isUnavailable = (s: any) => Boolean(s?.link && (s.link.status !== "active" || s.link.failCount > 0));
export const unavailableReason = (l: any) => {
  const raw = String(l?.lastError || "");
  if (/not installed/i.test(raw)) return "机器人不在该会话（群已解散或被移出）";
  if (/conversation not found/i.test(raw)) return "会话不存在";
  if (l?.status === "disabled") return "机器人已被群内禁用";
  return raw.slice(0, 80) || "会话不可用";
};

export const STATES: Record<string, { label: string; tone: Tone }> = {
  idle: { label: "空闲", tone: "green" },
  thinking: { label: "思考中", tone: "blue" },
  queued: { label: "排队中", tone: "blue" },
  "rate-limited": { label: "限流冷却", tone: "amber" },
  fallback: { label: "降级中", tone: "violet" },
  error: { label: "异常", tone: "red" },
  paused: { label: "人工接管", tone: "amber" },
  disabled: { label: "已停用", tone: "gray" },
  unavailable: { label: "不可用", tone: "red" },
};
export type Tone = "gray" | "green" | "amber" | "red" | "blue" | "violet" | "accent";
export const stateOf = (s: any) => (isUnavailable(s) ? "unavailable" : s?.enabled === false ? "disabled" : s?.paused ? "paused" : s?.state || "idle");
