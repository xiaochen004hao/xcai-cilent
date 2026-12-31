import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LayoutDashboard, LogOut, MessagesSquare, Moon, Search, Settings, Sun, Terminal } from "lucide-react";
import { api, demoMode, detect, setUnauthorizedHandler } from "./lib/api";
import { StoreProvider, useStore } from "./lib/store";
import { Avatar, Badge, Button, Modal, inputCls } from "./components/ui";
import { fmtDur, sessionTitle, stateOf, STATES } from "./lib/format";
import { cn } from "./utils/cn";
import Overview from "./views/Overview";
import Chats from "./views/Chats";
import Config from "./views/Config";
import Logs from "./views/Logs";
import logo from "./logo.png";

const NAV = [
  { id: "overview", label: "概览", icon: LayoutDashboard },
  { id: "chats", label: "群聊", icon: MessagesSquare },
  { id: "config", label: "配置", icon: Settings },
  { id: "logs", label: "日志", icon: Terminal },
];

function useTheme() {
  const [dark, setDark] = useState(() => {
    const saved = localStorage.getItem("xcai-theme");
    return saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("xcai-theme", dark ? "dark" : "light");
  }, [dark]);
  return [dark, () => setDark((d) => !d)] as const;
}

export default function App() {
  const [phase, setPhase] = useState<"loading" | "login" | "app">("loading");
  const [dark, toggle] = useTheme();
  useEffect(() => {
    setUnauthorizedHandler(() => setPhase("login"));
    detect().then(setPhase);
  }, []);
  if (phase === "loading") return <div className="grid h-dvh place-items-center text-sm text-sub">正在连接…</div>;
  if (phase === "login") return <Login onDone={() => setPhase("app")} />;
  return (
    <StoreProvider>
      <Shell dark={dark} toggle={toggle} logout={async () => { await api("/api/logout", "POST", {}).catch(() => {}); setPhase("login"); }} />
    </StoreProvider>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/login", "POST", { password });
      onDone();
    } catch (err: any) {
      setError(err.message);
    }
    setBusy(false);
  };
  return (
    <main className="grid h-dvh place-items-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-3xl border border-line bg-surface p-8 shadow-xl">
        <img src={logo} alt="" className="size-14 rounded-2xl" />
        <h1 className="mt-5 text-xl font-semibold">XCAI 控制台</h1>
        <p className="mt-1 mb-6 text-sm text-sub">输入控制台密码。未设置时，密码会打印在启动日志里。</p>
        <input className={cn(inputCls, "h-11")} type="password" autoFocus autoComplete="current-password" aria-label="控制台密码" placeholder="密码" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p role="alert" className="mt-2 text-sm text-rose-600">{error}</p>}
        <Button type="submit" variant="primary" className="mt-4 h-11 w-full" disabled={!password || busy}>{busy ? "登录中…" : "登录"}</Button>
      </form>
    </main>
  );
}

const readHash = () => {
  const [view, id] = location.hash.replace(/^#\/?/, "").split("/");
  return { view: NAV.some((n) => n.id === view) ? view : "overview", id: id ? decodeURIComponent(id) : "" };
};

function Shell({ dark, toggle, logout }: { dark: boolean; toggle: () => void; logout: () => void }) {
  const { status, offline, confirm } = useStore();
  const [route, setRoute] = useState(readHash);
  const [palette, setPalette] = useState(false);
  const [dirty, setDirty] = useState(false);
  const onDirty = useCallback((d: boolean) => setDirty(d), []);

  const go = async (view: string, id = "") => {
    if (dirty && view !== "config") {
      if (!(await confirm({ title: "放弃未保存的修改？", message: "离开配置页后，未保存的修改会丢失。", ok: "放弃并离开", danger: true }))) return;
      setDirty(false);
    }
    setRoute({ view, id });
    history.replaceState(null, "", `#${view}${id ? `/${encodeURIComponent(id)}` : ""}`);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const d = status?.driver || {};
  const online = !offline && (d.wsOpen === true || d.type === "DemoDriver");
  const connection = offline ? "控制台连接中断" : !status ? "连接中" : d.halted ? "已熔断" : online ? "在线" : "机器人连接中";
  const busy = (status?.sessions || []).filter((s: any) => ["thinking", "queued", "rate-limited", "fallback"].includes(s.state)).length;
  const dot = cn("size-2 shrink-0 rounded-full", offline || d.halted ? "bg-rose-500" : online ? "bg-emerald-500" : "bg-amber-500");
  const title = NAV.find((n) => n.id === route.view)!.label;

  return (
    <div className="flex h-dvh flex-col md:flex-row">
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-surface p-3 md:flex">
        <div className="flex items-center gap-2.5 px-2 py-2">
          <img src={logo} alt="" className="size-9 rounded-xl" />
          <div className="min-w-0">
            <p className="truncate font-semibold">{status?.name || "XCAI"}</p>
            <p className="text-[11px] text-sub">机器人控制台</p>
          </div>
        </div>
        <nav className="mt-5 space-y-1">
          {NAV.map((n) => (
            <button type="button" key={n.id} onClick={() => go(n.id)} aria-current={route.view === n.id ? "page" : undefined} className={cn("flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium transition", route.view === n.id ? "bg-accent/12 text-accent" : "text-sub hover:bg-muted hover:text-ink")}>
              <n.icon className="size-4" />
              {n.label}
              {n.id === "chats" && busy > 0 && <span className="ml-auto rounded-full bg-accent px-1.5 text-[11px] text-white">{busy}</span>}
            </button>
          ))}
        </nav>
        <div className="mt-auto rounded-xl bg-muted p-3 text-xs">
          <p className="flex items-center gap-2 font-medium"><span className={dot} />{connection}</p>
          <p className="mt-1 text-sub">运行 {fmtDur(status?.overview?.uptimeSec)}</p>
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 sm:px-5">
          <span className={cn(dot, "md:hidden")} title={connection} />
          <h1 className="font-semibold">{title}</h1>
          {demoMode && <Badge tone="amber" title="未检测到机器人后端，当前数据均为虚构">演示模式</Badge>}
          <button type="button" onClick={() => setPalette(true)} className="ml-auto flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-line px-3 text-xs text-sub hover:bg-muted" aria-label="快速跳转">
            <Search className="size-3.5" />
            <span className="hidden sm:inline">快速跳转</span>
            <kbd className="hidden rounded bg-muted px-1.5 sm:inline">Ctrl K</kbd>
          </button>
          <Button variant="ghost" size="icon" onClick={toggle} aria-label="切换深浅色">{dark ? <Sun className="size-4" /> : <Moon className="size-4" />}</Button>
          {!demoMode && <Button variant="ghost" size="icon" onClick={logout} aria-label="退出登录" title="退出登录"><LogOut className="size-4" /></Button>}
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">
          {route.view === "overview" && <Overview openChat={(id) => go("chats", id)} />}
          {route.view === "chats" && <Chats selected={route.id} select={(id) => go("chats", id)} />}
          {route.view === "config" && <Config onDirty={onDirty} />}
          {route.view === "logs" && <Logs />}
        </main>
      </div>

      <nav className="grid shrink-0 grid-cols-4 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden">
        {NAV.map((n) => (
          <button type="button" key={n.id} onClick={() => go(n.id)} className={cn("flex cursor-pointer flex-col items-center gap-0.5 py-2 text-[11px]", route.view === n.id ? "text-accent" : "text-sub")}>
            <n.icon className="size-5" />
            {n.label}
          </button>
        ))}
      </nav>

      {palette && <Palette close={() => setPalette(false)} go={(v, id) => { setPalette(false); go(v, id); }} />}
    </div>
  );
}

function Palette({ close, go }: { close: () => void; go: (view: string, id?: string) => void }) {
  const { status } = useStore();
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const items = [
    ...NAV.map((n) => ({ key: n.id, label: n.label, hint: "页面", run: () => go(n.id), session: null as any })),
    ...(status?.sessions || []).map((s: any) => ({ key: s.id, label: sessionTitle(s), hint: STATES[stateOf(s)]?.label, run: () => go("chats", s.id), session: s })),
  ].filter((i) => `${i.label} ${i.key}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Modal title="快速跳转" onClose={close}>
      <input
        autoFocus
        className={inputCls}
        placeholder="页面、群名或群号"
        value={q}
        onChange={(e) => { setQ(e.target.value); setIndex(0); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, items.length - 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
          if (e.key === "Enter" && !e.nativeEvent.isComposing) items[index]?.run();
        }}
      />
      <ul className="mt-2">
        {items.map((i, n) => (
          <li key={i.key}>
            <button type="button" onClick={i.run} onMouseEnter={() => setIndex(n)} className={cn("flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-sm", n === index && "bg-muted")}>
              {i.session && <Avatar name={i.label} url={i.session.avatarUrl} size="size-6" />}
              <span className="min-w-0 flex-1 truncate">{i.label}</span>
              <span className="text-xs text-sub">{i.hint}</span>
            </button>
          </li>
        ))}
        {!items.length && <li className="py-6 text-center text-sm text-sub">没有结果</li>}
      </ul>
    </Modal>
  );
}
