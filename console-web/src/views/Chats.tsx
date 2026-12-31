import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowLeft, ChevronDown, Info, MessageSquare, Pause, Play, RefreshCw, Search, Send, Check } from "lucide-react";
import { api, sessionPath } from "../lib/api";
import { useStore } from "../lib/store";
import { Avatar, Badge, Button, Empty, Modal, Segmented, Switch, inputCls } from "../components/ui";
import { ago, dayLabel, fmtMs, fmtNum, fmtTime, isUnavailable, sessionTitle, stateOf, STATES, unavailableReason } from "../lib/format";
import { cn } from "../utils/cn";

const THINKING = [
  { value: "fast", label: "快速" },
  { value: "deep", label: "深度" },
  { value: "max", label: "最强" },
];

export default function Chats({ selected, select }: { selected: string; select: (id: string) => void }) {
  const { status } = useStore();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const sessions: any[] = status?.sessions || [];
  const current = sessions.find((s) => s.id === selected);
  const shown = sessions.filter((s) => {
    const state = stateOf(s);
    if (filter === "busy" && !["thinking", "queued", "rate-limited", "fallback"].includes(state)) return false;
    if (filter === "paused" && state !== "paused") return false;
    if (filter === "off" && !["disabled", "unavailable"].includes(state)) return false;
    return `${s.id} ${s.title || ""} ${s.model || ""}`.toLowerCase().includes(query.trim().toLowerCase());
  });

  return (
    <div className="flex h-full min-h-0">
      <aside className={cn("w-full flex-col border-line bg-surface md:flex md:w-72 md:shrink-0 md:border-r", current ? "hidden" : "flex")}>
        <div className="space-y-2 border-b border-line p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-sub" />
            <input className={cn(inputCls, "pl-9")} placeholder="搜索群名、群号或模型" aria-label="搜索群聊" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <Segmented value={filter} onChange={setFilter} options={[{ value: "all", label: `全部 ${sessions.length}` }, { value: "busy", label: "活跃" }, { value: "paused", label: "接管" }, { value: "off", label: "停用/异常" }]} />
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-2">
          {shown.map((s) => {
            const meta = STATES[stateOf(s)] || STATES.idle;
            return (
              <li key={s.id}>
                <button type="button" onClick={() => select(s.id)} className={cn("flex w-full cursor-pointer items-center gap-3 rounded-xl p-2.5 text-left transition", s.id === selected ? "bg-accent/10" : "hover:bg-muted")}>
                  <Avatar name={sessionTitle(s)} url={s.avatarUrl} size="size-10" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{sessionTitle(s)}</span>
                    <span className="block truncate text-xs text-sub">{s.model}</span>
                  </span>
                  <span className="flex flex-col items-end gap-1">
                    <Badge tone={meta.tone} dot>{meta.label}</Badge>
                    {s.pending > 0 && <span className="text-[11px] text-sub">待处理 {s.pending}</span>}
                  </span>
                </button>
              </li>
            );
          })}
          {!shown.length && <Empty title={sessions.length ? "没有匹配的群聊" : "还没有会话"}>{!sessions.length && "机器人收到第一条消息后会出现在这里"}</Empty>}
        </ul>
      </aside>
      <section className={cn("min-w-0 flex-1 flex-col md:flex", current ? "flex" : "hidden")}>
        {current ? <Conversation key={current.id} s={current} back={() => select("")} /> : <div className="m-auto"><Empty icon={<MessageSquare className="size-8" />} title="选择一个群聊">查看消息、人工接管、切换模型</Empty></div>}
      </section>
    </div>
  );
}

function Conversation({ s, back }: { s: any; back: () => void }) {
  const { status, run, confirm, patchSession } = useStore();
  const [messages, setMessages] = useState<any[] | null>(null);
  const [pending, setPending] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [panel, setPanel] = useState<"" | "info" | "model">("");
  const [mode, setMode] = useState("inject");
  const [name, setName] = useState(() => localStorage.getItem("xcai-sim-name") || "测试群友");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const unavailable = isUnavailable(s);
  const meta = STATES[stateOf(s)] || STATES.idle;
  const rt = s.runtime || {};

  const load = useCallback(async () => {
    try {
      const d = await api(sessionPath(s.id, "messages") + "?limit=80");
      setMessages(d.messages || []);
      setPending(d.pending || []);
      setError("");
    } catch (e: any) {
      setError(e.message);
      setMessages((m) => m || []);
    }
  }, [s.id]);

  useEffect(() => {
    load();
    if (unavailable) return;
    const t = setInterval(() => !document.hidden && load(), 3000);
    return () => clearInterval(t);
  }, [load, unavailable]);

  const lastId = messages?.[messages.length - 1]?.id;
  useLayoutEffect(() => {
    if (stick.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lastId, pending.length]);

  const toBottom = () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });

  const post = async (action: string, body: unknown, success: string, method = "POST") => {
    const ok = await run(async () => {
      const res = await api(sessionPath(s.id, action), method, body);
      patchSession(res.session);
    }, success);
    await load();
    return ok;
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    stick.current = true;
    localStorage.setItem("xcai-sim-name", name);
    const ok = mode === "inject" ? await post("inject", { kind: "message", name, content }, "已注入模拟消息") : await post("send", { content }, "已发送到群里");
    if (ok) setText("");
    setSending(false);
  };

  const reset = async () => {
    if (await confirm({ title: "清空群记忆", message: `将丢弃「${sessionTitle(s)}」的模型上下文。群设置与待处理消息会保留，此操作无法撤销。`, ok: "清空记忆", danger: true })) post("reset", {}, "已清空该群记忆");
  };

  const q = search.trim().toLowerCase();
  const list = (messages || []).filter((m) => !q || `${m.sender} ${m.content}`.toLowerCase().includes(q));
  let lastDay = "";

  return (
    <>
      <header className="space-y-2 border-b border-line bg-surface px-3 py-2.5 sm:px-4">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" className="md:hidden" onClick={back} aria-label="返回列表"><ArrowLeft className="size-4" /></Button>
          <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left" onClick={() => setPanel("info")}>
            <Avatar name={sessionTitle(s)} url={s.avatarUrl} />
            <span className="min-w-0">
              <span className="block truncate font-semibold">{sessionTitle(s)}</span>
              <span className="flex items-center gap-1.5 text-xs text-sub"><Badge tone={meta.tone} dot>{meta.label}</Badge>#{s.id}</span>
            </span>
          </button>
          <Button size="sm" variant={s.paused ? "primary" : "outline"} onClick={() => post("pause", { paused: !s.paused }, s.paused ? "已恢复自动回复" : "已接管，新消息会进入待处理队列")}>
            {s.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            {s.paused ? "恢复回复" : "人工接管"}
          </Button>
          <Button variant="ghost" size="icon" onClick={() => setPanel("info")} aria-label="群详情"><Info className="size-4" /></Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => setPanel("model")} className="max-w-52">
            <span className="truncate">{s.settings?.provider && s.settings.provider !== "auto" ? "" : "全局 · "}{s.model || "选择模型"}</span>
            <ChevronDown className="size-3.5 shrink-0" />
          </Button>
          <Segmented value={s.effective?.thinking || s.thinking || "fast"} options={THINKING} onChange={(v) => post("settings", { thinking: v }, "思考档位已更新", "PATCH")} />
          <label className="flex items-center gap-1.5 text-xs text-sub">
            <Switch label="本群启用机器人" checked={s.enabled !== false} onChange={(v) => post("settings", { enabled: v }, v ? "本群已启用" : "本群已停用", "PATCH")} />
            启用
          </label>
          <div className="relative ml-auto w-full sm:w-44">
            <input className={cn(inputCls, "h-7.5 text-xs")} placeholder="搜索消息" aria-label="搜索消息" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
      </header>

      {(unavailable || rt.rateLimitedUntil > Date.now() || error) && (
        <div className={cn("flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs", unavailable || error ? "bg-rose-500/10" : "bg-amber-500/10")}>
          <span className="flex-1">{unavailable ? unavailableReason(s.link) : error || `限流冷却中，约 ${Math.ceil((rt.rateLimitedUntil - Date.now()) / 1000)} 秒后自动继续`}</span>
          {unavailable ? (
            <Button size="sm" onClick={() => run(async () => {
              const r = await api(sessionPath(s.id, "recheck"), "POST", {});
              patchSession(r.session);
              if (r.conversationUnavailable) throw new Error("仍然无法访问该会话");
            }, "会话已恢复")}><RefreshCw className="size-3.5" />重新检测</Button>
          ) : !error && <Button size="sm" onClick={() => post("unlimit", {}, "已解除限流")}>立即重试</Button>}
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          className="h-full space-y-3 overflow-y-auto px-3 py-4 sm:px-5"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            setAtBottom(stick.current);
          }}
        >
          {messages === null && [1, 2, 3].map((i) => <div key={i} className="h-12 w-2/3 animate-pulse rounded-xl bg-muted" />)}
          {messages !== null && !list.length && <Empty title={q ? "没有匹配的消息" : "暂无消息"}>{!q && "可以在下方模拟一条群友消息"}</Empty>}
          {list.map((m, i) => {
            const day = dayLabel(m.created_at);
            const showDay = day && day !== lastDay;
            lastDay = day || lastDay;
            const sender = m.isMe ? status?.name || "XCAI" : m.sender;
            return (
              <div key={m.id ?? i}>
                {showDay && <div className="my-2 text-center text-[11px] text-sub">{day}</div>}
                <div className={cn("flex gap-2.5", m.isMe && "flex-row-reverse")}>
                  <Avatar name={sender} url={m.sender_avatar} size="size-8" bot={m.isMe} />
                  <div className={cn("flex max-w-[80%] min-w-0 flex-col gap-1", m.isMe && "items-end")}>
                    <div className="flex items-center gap-1.5 text-[11px] text-sub">
                      <span className="font-medium">{sender}</span>
                      {m.sender_title && <Badge>{m.sender_title}</Badge>}
                      <time>{fmtTime(m.created_at).slice(0, 5)}</time>
                      {m.fallback && <Badge tone="violet">降级 {m.fallbackModel}</Badge>}
                    </div>
                    <div className={cn("rounded-2xl px-3.5 py-2 text-sm break-words whitespace-pre-wrap", m.isMe ? "rounded-tr-sm bg-accent text-white" : "rounded-tl-sm border border-line bg-surface")}>
                      {m.recalled ? <i className="opacity-60">消息已撤回</i> : <Content m={m} />}
                    </div>
                    {m.reactions?.length > 0 && <div className="flex gap-1">{m.reactions.map((r: any, j: number) => <Badge key={j}>{r.emoji} {r.count}</Badge>)}</div>}
                  </div>
                </div>
              </div>
            );
          })}
          {pending.length > 0 && (
            <div className="rounded-xl border border-dashed border-line-strong p-3 text-xs">
              <p className="mb-1 font-medium">待处理 {pending.length} 条</p>
              {pending.map((p, i) => <p key={i} className="truncate text-sub"><b className="font-medium">{p.echo ? "续发" : p.system ? "系统" : p.sender}</b>：{p.content}</p>)}
            </div>
          )}
        </div>
        {!atBottom && <Button size="sm" className="absolute right-4 bottom-3 rounded-full shadow-md" onClick={toBottom}><ArrowDown className="size-3.5" />回到底部</Button>}
      </div>

      <form onSubmit={submit} className="space-y-2 border-t border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={mode} onChange={setMode} options={[{ value: "inject", label: "模拟群友" }, { value: "send", label: "以机器人发言" }]} />
          {mode === "inject" ? (
            <>
              <input className={cn(inputCls, "h-7.5 w-28 text-xs")} value={name} onChange={(e) => setName(e.target.value)} aria-label="模拟昵称" />
              <Button size="sm" variant="ghost" onClick={() => post("inject", { kind: "poke", name }, "已模拟戳一戳")}>戳一戳</Button>
              <Button size="sm" variant="ghost" onClick={() => post("inject", { kind: "joined", name }, "已模拟进群")}>进群</Button>
              <Button size="sm" variant="ghost" onClick={() => post("inject", { kind: "interaction", name, label: "确认", value: "yes" }, "已模拟点击按钮")}>点按钮</Button>
            </>
          ) : <span className="text-xs text-amber-600 dark:text-amber-400">会真实发送到群里</span>}
        </div>
        <div className="flex items-end gap-2">
          <textarea
            className={cn(inputCls, "h-auto max-h-32 min-h-10 resize-none py-2 field-sizing-content")}
            rows={1}
            maxLength={8000}
            aria-label="消息内容"
            placeholder={mode === "inject" ? "以群友身份说点什么…" : "以机器人身份发送…"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <Button type="submit" variant="primary" className="h-10" disabled={!text.trim() || sending}><Send className="size-4" />发送</Button>
        </div>
      </form>

      {panel === "model" && (
        <Modal title="为本群选择模型" onClose={() => setPanel("")}>
          <div className="space-y-1">
            {(status?.models || []).map((m: any, i: number, all: any[]) => {
              const active = s.settings?.provider && s.settings.provider !== "auto" ? m.provider === s.settings.provider && (!s.settings.model || m.model === s.settings.model) : m.provider === "auto";
              return (
                <div key={m.key}>
                  {all[i - 1]?.groupLabel !== m.groupLabel && <p className="mt-3 mb-1 text-xs font-medium text-sub first:mt-0">{m.groupLabel}</p>}
                  <button type="button" disabled={m.disabled} onClick={async () => { setPanel(""); await post("settings", { provider: m.provider, model: m.model }, "模型已切换，下一条消息生效", "PATCH"); }} className={cn("flex w-full cursor-pointer items-center gap-3 rounded-xl border p-3 text-left disabled:cursor-not-allowed disabled:opacity-50", active ? "border-accent bg-accent/8" : "border-line hover:bg-muted")}>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">{m.label}{m.tags?.map((t: string) => <Badge key={t}>{t}</Badge>)}</span>
                      <span className="mt-0.5 block text-xs text-sub">{m.disabled ? m.disabledReason : m.description}</span>
                    </span>
                    {active && <Check className="size-4 text-accent" />}
                  </button>
                </div>
              );
            })}
          </div>
        </Modal>
      )}
      {panel === "info" && <Details s={s} close={() => setPanel("")} reset={reset} unlimit={() => post("unlimit", {}, "已解除限流")} />}
    </>
  );
}

function Content({ m }: { m: any }) {
  const raw = String(m.content || "");
  const parts = raw.split(/(https?:\/\/[^\s\]<>"]+)/g);
  return (
    <>
      {parts.map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noreferrer" className="break-all underline">{p}</a> : p))}
      {m.type === "image" && parts[1] && <img src={parts[1]} alt="图片消息" loading="lazy" referrerPolicy="no-referrer" className="mt-2 max-h-60 rounded-lg" onError={(e) => e.currentTarget.remove()} />}
    </>
  );
}

function Details({ s, close, reset, unlimit }: { s: any; close: () => void; reset: () => void; unlimit: () => void }) {
  const [info, setInfo] = useState<any>(null);
  const [q, setQ] = useState("");
  const rt = s.runtime || {};
  useEffect(() => {
    api(sessionPath(s.id, "info")).then(setInfo).catch(() => setInfo({ members: [] }));
  }, [s.id]);
  const members: any[] = info?.members || [];
  const rows: [string, string | number][] = [
    ["提供方", s.providerLabel || s.provider],
    ["机器人角色", ({ owner: "群主", admin: "管理员", member: "成员" } as any)[s.role] || "未知"],
    ["最近响应", fmtMs(rt.lastLatencyMs)],
    ["最近成功", ago(rt.lastSuccessAt)],
    ["限流 / 降级", `${rt.rateLimitCount || 0} / ${rt.fallbackCount || 0} 次`],
    ["Token 累计", fmtNum(rt.tokens?.total)],
    ["消息数", fmtNum(s.messageCount)],
  ];
  return (
    <Modal title="群详情" side onClose={close}>
      <div className="flex flex-col items-center text-center">
        <Avatar name={sessionTitle(s)} url={s.avatarUrl} size="size-16" />
        <h4 className="mt-2 font-semibold">{sessionTitle(s)}</h4>
        <p className="text-xs text-sub">{info?.description || `群号 #${s.id}`}</p>
      </div>
      <dl className="mt-5 divide-y divide-line text-sm">
        {rows.map(([k, v]) => <div key={k} className="flex justify-between gap-3 py-2"><dt className="text-sub">{k}</dt><dd className="truncate font-medium">{v}</dd></div>)}
      </dl>
      {rt.lastError && <p className="mt-3 rounded-lg bg-rose-500/10 p-3 text-xs break-all">最近错误：{rt.lastError}</p>}
      <div className="mt-4 flex gap-2">
        <Button size="sm" className="flex-1" onClick={unlimit}>解除限流</Button>
        <Button size="sm" variant="danger" className="flex-1" onClick={() => { close(); reset(); }}>清空记忆</Button>
      </div>
      <h5 className="mt-6 mb-2 text-sm font-semibold">会话槽位</h5>
      {Object.entries<any>(s.platformSlots || {}).map(([key, slot]) => <p key={key} className="flex justify-between gap-2 py-1 text-xs"><span className="truncate">{key}</span><span className="shrink-0 text-sub">{slot.dialogCount ? `${slot.dialogCount} 条对话 · ` : ""}{ago(slot.updatedAt)}</span></p>)}
      {!Object.keys(s.platformSlots || {}).length && <p className="text-xs text-sub">暂无已保存的会话</p>}
      <h5 className="mt-6 mb-2 text-sm font-semibold">成员 {info ? members.length : "…"}</h5>
      {members.length > 8 && <input className={cn(inputCls, "mb-2")} placeholder="搜索成员" value={q} onChange={(e) => setQ(e.target.value)} />}
      <ul className="space-y-2">
        {members.filter((m) => `${m.nickname} ${m.id}`.toLowerCase().includes(q.toLowerCase())).slice(0, 100).map((m) => (
          <li key={m.id} className="flex items-center gap-2 text-sm">
            <Avatar name={m.nickname} url={m.avatar} size="size-7" bot={m.isMe} />
            <span className="min-w-0 flex-1 truncate">{m.nickname} <span className="text-xs text-sub">#{m.id}</span></span>
            {m.role === "owner" && <Badge tone="amber">群主</Badge>}
            {m.role === "admin" && <Badge tone="blue">管理员</Badge>}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
