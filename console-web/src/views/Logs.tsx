import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDownToLine, Download, Eraser, Search } from "lucide-react";
import { useStore } from "../lib/store";
import { Button, Empty, Segmented, inputCls } from "../components/ui";
import { fmtTime } from "../lib/format";
import { cn } from "../utils/cn";

const COLOR: Record<string, string> = {
  debug: "text-sub",
  info: "text-sky-600 dark:text-sky-400",
  warn: "text-amber-600 dark:text-amber-400",
  error: "text-rose-600 dark:text-rose-400",
};

export default function Logs() {
  const { logs, clearLogs } = useStore();
  const [level, setLevel] = useState("all");
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const shown = logs.filter((l) => (level === "all" || l.level === level) && (!q || `${l.tag} ${l.text}`.toLowerCase().includes(q)));

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, follow, logs]);

  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([shown.map((l) => `${new Date(l.ts).toISOString()} ${l.level.toUpperCase()} ${l.tag} ${l.text}`).join("\n")], { type: "text/plain" }));
    a.download = `xcai-logs-${Date.now()}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  };
  const count = (lv: string) => logs.filter((l) => l.level === lv).length;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3 sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={level} onChange={setLevel} options={[{ value: "all", label: "全部" }, { value: "info", label: "信息" }, { value: "warn", label: `警告 ${count("warn")}` }, { value: "error", label: `错误 ${count("error")}` }, { value: "debug", label: "调试" }]} />
        <div className="relative min-w-40 flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-sub" />
          <input className={cn(inputCls, "pl-9")} placeholder="过滤关键字" aria-label="过滤日志" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <Button variant={follow ? "primary" : "outline"} onClick={() => setFollow(!follow)} aria-pressed={follow}><ArrowDownToLine className="size-4" />跟随</Button>
        <Button size="icon" onClick={download} aria-label="下载日志" title="下载日志"><Download className="size-4" /></Button>
        <Button size="icon" onClick={clearLogs} aria-label="清屏" title="清屏"><Eraser className="size-4" /></Button>
      </div>
      <div
        ref={box}
        className="min-h-0 flex-1 overflow-auto rounded-2xl border border-line bg-surface p-3 font-mono text-xs leading-relaxed"
        onWheel={(e) => e.deltaY < 0 && setFollow(false)}
      >
        {shown.map((l) => (
          <div key={l.key} className={cn("flex flex-wrap gap-x-2 rounded px-1 py-0.5 hover:bg-muted", l.level === "error" && "bg-rose-500/8")}>
            <span className="text-sub">{fmtTime(l.ts)}</span>
            <span className={cn("w-11 font-semibold uppercase", COLOR[l.level])}>{l.level}</span>
            <span className="text-sub">{l.tag}</span>
            <span className="min-w-0 basis-full break-all whitespace-pre-wrap sm:basis-0 sm:flex-1">{l.text}</span>
          </div>
        ))}
        {!shown.length && <Empty title="没有日志" />}
      </div>
    </div>
  );
}
