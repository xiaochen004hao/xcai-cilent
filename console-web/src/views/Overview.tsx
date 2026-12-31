import { useState, type ReactNode } from "react";
import { Activity, AlertTriangle, Clock, Coins, Gauge, PlugZap, Users, Zap, CheckCircle2, ChevronRight } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { Badge, Button, Card, Empty } from "../components/ui";
import { ago, fmtDur, fmtMs, fmtNum, isUnavailable, sessionTitle, stateOf, STATES } from "../lib/format";

function Kpi({ icon, label, value, sub }: { icon: ReactNode; label: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-center gap-2 text-xs text-sub">
        {icon}
        {label}
      </div>
      <div className="mt-2 truncate text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      <div className="mt-1 truncate text-xs text-sub">{sub}</div>
    </div>
  );
}

const EVENT_TEXT: Record<string, [string, "green" | "red" | "violet" | "gray"]> = {
  "model.ok": ["成功", "green"],
  "model.error": ["失败", "red"],
  fallback: ["降级", "violet"],
  "fallback.error": ["降级失败", "red"],
};

export default function Overview({ openChat }: { openChat: (id: string) => void }) {
  const { status: st, run } = useStore();
  const [tests, setTests] = useState<Record<string, any>>({});
  if (!st) return <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">{[1, 2, 3, 4].map((i) => <div key={i} className="h-28 animate-pulse rounded-2xl bg-muted" />)}</div>;

  const o = st.overview || {};
  const calls = o.calls || {};
  const lim = st.limiter;
  const amd = o.amd || {};
  const sessions: any[] = st.sessions || [];
  const attention = sessions.filter((s) => isUnavailable(s) || s.paused || ["rate-limited", "error", "fallback"].includes(s.state));
  const modelNames = [...new Set<string>([amd.model, ...(amd.fallbackModels || [])].filter(Boolean))];
  const driverBad = st.driver?.halted || st.driver?.authDead || st.driver?.wsOpen === false;

  const test = async (model: string) => {
    setTests((t) => ({ ...t, [model]: { busy: true } }));
    let result: any;
    try {
      result = await api("/api/providers/amd/test", "POST", { model });
    } catch (e: any) {
      result = { ok: false, error: e.message };
    }
    setTests((t) => ({ ...t, [model]: result }));
  };

  return (
    <div className="mx-auto max-w-7xl space-y-4 p-4 sm:p-6">
      {(driverBad || (lim?.pauseRemainingMs || 0) > 0) && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
          <AlertTriangle className="size-4 text-amber-500" />
          <span className="flex-1">{driverBad ? st.driver.haltReason || "与 KukeChat 的连接已断开" : `AMD 通道限流冷却中，约 ${Math.ceil(lim.pauseRemainingMs / 1000)} 秒后恢复`}</span>
          {driverBad && <Button size="sm" onClick={() => run(() => api("/api/driver/reconnect", "POST", {}), "已触发重连")}>立即重连</Button>}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi icon={<Activity className="size-4" />} label="模型调用" value={fmtNum(calls.calls)} sub={`成功率 ${calls.successRate ?? "—"}${calls.successRate == null ? "" : "%"} · 限流 ${calls.rateLimits || 0} 次`} />
        <Kpi icon={<Clock className="size-4" />} label="平均响应" value={fmtMs(calls.avgLatencyMs)} sub={`已运行 ${fmtDur(o.uptimeSec)}`} />
        <Kpi icon={<Coins className="size-4" />} label="Token 消耗" value={fmtNum(calls.totalTokens)} sub={`输入 ${fmtNum(calls.promptTokens)} · 输出 ${fmtNum(calls.completionTokens)}`} />
        <Kpi icon={<Users className="size-4" />} label="群会话" value={sessions.length} sub={`${attention.length} 个需要关注`} />
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[1.5fr_1fr]">
        <div className="min-w-0 space-y-4">
          <Card title="模型健康" desc="主模型与自动降级链共用一个 Key 和限流队列" action={<Badge tone={st.fallback?.enabled ? "green" : "gray"} dot>{st.fallback?.enabled ? `自动降级已启用 · ${st.fallback.count || 0} 次` : "自动降级未启用"}</Badge>}>
            {!amd.ready && <p className="mb-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs">未配置 XCAI_AMD_API_KEY，AMD 通道不可用。</p>}
            <div className="divide-y divide-line">
              {modelNames.map((m, i) => {
                const s = st.modelStats?.[`amd|${m}`] || {};
                const t = tests[m];
                return (
                  <div key={m} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 truncate text-sm font-medium">{m}</span>
                      <Badge tone={i === 0 ? "accent" : "violet"}>{i === 0 ? "主模型" : `降级 ${i}`}</Badge>
                      <Button size="sm" className="ml-auto" disabled={t?.busy} onClick={() => test(m)}>
                        <PlugZap className="size-3.5" />
                        {t?.busy ? "测试中" : "测试连通"}
                      </Button>
                    </div>
                    <dl className="mt-2 grid grid-cols-4 gap-2 text-xs">
                      {[["调用", fmtNum(s.calls)], ["成功率", s.successRate == null ? "—" : `${s.successRate}%`], ["平均延迟", fmtMs(s.avgLatencyMs)], ["限流", s.rateLimits || 0]].map(([k, v]) => (
                        <div key={String(k)}>
                          <dt className="text-sub">{k}</dt>
                          <dd className="mt-0.5 font-semibold tabular-nums">{v}</dd>
                        </div>
                      ))}
                    </dl>
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
                      <div className="h-full bg-emerald-500" style={{ width: `${s.successRate || 0}%` }} />
                    </div>
                    {t && !t.busy && <p className={t.ok ? "mt-2 text-xs text-emerald-600 dark:text-emerald-400" : "mt-2 text-xs break-all text-rose-600 dark:text-rose-400"}>{t.ok ? `连通正常 · ${fmtMs(t.latencyMs)} · 回复“${t.reply || ""}”` : t.error}</p>}
                    {!t && s.lastError && <p className="mt-2 text-xs break-all text-rose-600 dark:text-rose-400">最近错误：{s.lastError}</p>}
                  </div>
                );
              })}
            </div>
          </Card>

          <Card title="需要关注" desc="限流、降级、人工接管或无法访问的群">
            {attention.length === 0 ? (
              <Empty icon={<CheckCircle2 className="size-6 text-emerald-500" />} title="一切正常" />
            ) : (
              <ul className="-mx-2">
                {attention.map((s) => (
                  <li key={s.id}>
                    <button type="button" onClick={() => openChat(s.id)} className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-muted">
                      <span className="min-w-0 flex-1 truncate">{sessionTitle(s)}</span>
                      <Badge tone={STATES[stateOf(s)]?.tone} dot>{STATES[stateOf(s)]?.label}</Badge>
                      <ChevronRight className="size-4 text-sub" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          <Card title="请求队列" action={<Gauge className="size-4 text-sub" />}>
            {lim ? (
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {[["进行中", `${lim.active || 0} / ${lim.maxConcurrent || 1}`], ["排队", lim.queued ?? lim.waiting ?? 0], ["最小间隔", fmtMs(lim.minIntervalMs)], ["状态", lim.pauseRemainingMs > 0 ? "冷却中" : "正常"]].map(([k, v]) => (
                  <div key={String(k)} className="rounded-xl bg-muted px-3 py-2">
                    <dt className="text-xs text-sub">{k}</dt>
                    <dd className="font-semibold tabular-nums">{v}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="text-sm text-sub">限流器尚未初始化</p>
            )}
          </Card>
          <Card title="实时事件" action={<Zap className="size-4 text-sub" />}>
            {!st.events?.length ? (
              <Empty title="暂无事件">模型调用与降级会显示在这里</Empty>
            ) : (
              <ul className="max-h-96 space-y-2.5 overflow-y-auto text-xs">
                {[...st.events].reverse().map((e: any) => {
                  const [label, tone] = EVENT_TEXT[e.type] || [e.type, "gray"];
                  const d = e.data || {};
                  return (
                    <li key={e.id} className="flex items-start gap-2">
                      <Badge tone={tone}>{label}</Badge>
                      <div className="min-w-0 flex-1">
                        <p className="truncate" title={d.error}>{d.model || d.to || ""}{d.sessionId ? ` · 群 ${d.sessionId}` : ""}{d.latencyMs ? ` · ${fmtMs(d.latencyMs)}` : ""}</p>
                        {d.error && <p className="truncate text-sub" title={d.error}>{d.error}</p>}
                      </div>
                      <span className="shrink-0 text-sub">{ago(e.ts)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
