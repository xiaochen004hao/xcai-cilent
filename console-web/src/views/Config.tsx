import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, RotateCcw, Search, Upload, X, Cloud } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { Badge, Button, Card, Switch, inputCls } from "../components/ui";
import { cn } from "../utils/cn";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function validate(f: any, v: any) {
  if (f.type === "number") {
    if (v === "" || !Number.isFinite(Number(v))) return "请输入数字";
    if (f.min !== undefined && Number(v) < f.min) return `不能小于 ${f.min}`;
    if (f.max !== undefined && Number(v) > f.max) return `不能大于 ${f.max}`;
  }
  if (f.type === "tags" && v.length < (f.minItems || 0)) return `至少保留 ${f.minItems} 项`;
  return "";
}

const human = (f: any, v: any) => {
  if (f.unit !== "ms" || !(Number(v) >= 1000)) return "";
  const s = Number(v) / 1000;
  return s >= 3600 ? `≈ ${+(s / 3600).toFixed(1)} 小时` : s >= 60 ? `≈ ${+(s / 60).toFixed(1)} 分钟` : `≈ ${+s.toFixed(1)} 秒`;
};

export default function Config({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const { status, run, toast, confirm } = useStore();
  const [cfg, setCfg] = useState<any>(null);
  const [draft, setDraft] = useState<any>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const file = useRef<HTMLInputElement>(null);

  const apply = (c: any) => {
    setCfg(c);
    setDraft(structuredClone(c.editable));
  };
  const load = () => {
    setLoadError("");
    api("/api/config").then(apply).catch((e) => setLoadError(e.message));
  };
  useEffect(load, []);

  const dirty = cfg ? Object.keys(draft).filter((k) => !same(draft[k], cfg.editable[k])) : [];
  useEffect(() => onDirty(dirty.length > 0), [dirty.length, onDirty]);
  useEffect(() => {
    if (!dirty.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty.length]);

  if (!cfg) return <div className="p-6 text-sm text-sub">{loadError ? <>加载失败：{loadError} <Button size="sm" onClick={load}>重试</Button></> : "正在加载配置…"}</div>;

  const sections: any[] = cfg.schema?.sections || [];
  const fields: any[] = sections.flatMap((s) => s.fields);
  const set = (f: any, v: any) => {
    setDraft((d: any) => ({ ...d, [f.key]: v }));
    setErrors((e) => ({ ...e, [f.key]: validate(f, v) }));
  };

  const save = async () => {
    const bad = dirty.find((k) => validate(fields.find((f) => f.key === k) || {}, draft[k]));
    if (bad) return toast("请先修正标红的配置项", true);
    setSaving(true);
    try {
      const patch = Object.fromEntries(dirty.map((k) => [k, draft[k]]));
      const res = await api("/api/config", "PATCH", patch);
      apply(res.editable ? res : await api("/api/config"));
      toast(`已保存 ${dirty.length} 项配置，立即生效`);
    } catch (e: any) {
      setErrors((x) => ({ ...x, ...(e.data?.errors || {}) }));
      toast(e.message, true);
    }
    setSaving(false);
  };

  const exportState = () =>
    run(async () => {
      const res = await api("/api/state/export");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify(res.state, null, 2)], { type: "application/json" }));
      a.download = `xcai-state-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    }, "状态已导出");

  const importState = async (f?: File) => {
    if (!f) return;
    let parsed: any;
    try {
      parsed = JSON.parse(await f.text());
    } catch {
      return toast("文件不是合法的 JSON", true);
    }
    const state = parsed?.state || parsed;
    if (await confirm({ title: "导入状态", message: `将把 ${f.name}（${Object.keys(state.sessions || {}).length} 个会话）合并进当前状态，不会清空本地已有会话。`, ok: "合并导入" }))
      run(() => api("/api/state/import", "POST", { mode: "merge", state }), "导入完成");
  };

  const q = query.trim().toLowerCase();

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4 pb-24 sm:p-6 sm:pb-24">
      <div className="relative">
        <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-sub" />
        <input className={cn(inputCls, "pl-9")} placeholder="搜索配置项" aria-label="搜索配置项" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {!q && <nav className="flex gap-2 overflow-x-auto">{[...sections, { id: "env", title: "环境与凭证" }, { id: "data", title: "数据与连接" }].map((s) => <Button key={s.id} size="sm" onClick={() => document.getElementById(`cfg-${s.id}`)?.scrollIntoView({ behavior: "smooth" })}>{s.title}</Button>)}</nav>}

      {sections.map((sec) => {
        const visible = sec.fields.filter((f: any) => !q || `${f.label} ${f.key} ${f.help}`.toLowerCase().includes(q));
        if (!visible.length) return null;
        return (
          <div key={sec.id} id={`cfg-${sec.id}`} className="scroll-mt-4">
            <Card title={sec.title} desc={sec.description}>
              <div className="divide-y divide-line">
                {visible.map((f: any) => {
                  const v = draft[f.key];
                  const changed = dirty.includes(f.key);
                  return (
                    <div key={f.key} className="grid gap-2 py-4 first:pt-0 last:pb-0 sm:grid-cols-[1fr_16rem] sm:gap-6">
                      <div>
                        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                          <label htmlFor={`f-${f.key}`}>{f.label}</label>
                          {changed && <Badge tone="amber">未保存</Badge>}
                          {f.default !== undefined && !same(v, f.default) && (
                            <button type="button" className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-normal text-sub hover:text-accent" onClick={() => set(f, structuredClone(f.default))} title={`默认值：${f.default}`}>
                              <RotateCcw className="size-3" />恢复默认
                            </button>
                          )}
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-sub">{f.help}</p>
                      </div>
                      <div>
                        {f.type === "boolean" ? (
                          <div className="flex sm:justify-end"><Switch label={f.label} checked={Boolean(v)} onChange={(x) => set(f, x)} /></div>
                        ) : f.type === "select" ? (
                          <select id={`f-${f.key}`} className={inputCls} value={v ?? ""} onChange={(e) => set(f, e.target.value)}>
                            {!f.options.some((o: any) => o.value === v) && <option value={v}>{v}</option>}
                            {f.options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </select>
                        ) : f.type === "tags" ? (
                          <Tags id={`f-${f.key}`} field={f} value={v || []} onChange={(x) => set(f, x)} />
                        ) : (
                          <>
                            <div className="flex items-center gap-2">
                              <input id={`f-${f.key}`} className={cn(inputCls, errors[f.key] && "border-rose-500")} type={f.type === "number" ? "number" : "text"} min={f.min} max={f.max} step={f.step} maxLength={f.maxLength} value={v ?? ""} onChange={(e) => set(f, f.type === "number" && e.target.value !== "" ? Number(e.target.value) : e.target.value)} />
                              {f.unit && <span className="shrink-0 text-xs text-sub">{f.unit}</span>}
                            </div>
                            <p className="mt-1 text-right text-[11px] text-sub">{human(f, v)}</p>
                          </>
                        )}
                        {errors[f.key] && <p className="mt-1 text-xs text-rose-600">{errors[f.key]}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>
        );
      })}

      {!q && (
        <>
          <div id="cfg-env" className="scroll-mt-4">
            <Card title="环境与凭证" desc="只读。密钥仅显示末尾几位，修改请编辑 .env 后重启">
              <ul className="divide-y divide-line">
                {(cfg.env || []).map((e: any) => (
                  <li key={e.env + e.label} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
                    <div className="w-52"><p className="font-medium">{e.label}</p><code className="text-[11px] text-sub">{e.env}</code></div>
                    <p className="min-w-0 flex-1 text-xs break-all text-sub">{e.value || "—"}{e.note && <span className="block text-amber-600 dark:text-amber-400">{e.note}</span>}</p>
                    <Badge tone={e.set ? "green" : "gray"}>{e.set ? "已配置" : "未配置"}</Badge>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
          <div id="cfg-data" className="scroll-mt-4">
            <Card title="数据与连接" desc={`已保存 ${status?.state?.savedSessions ?? 0} 个会话 · 云端同步${status?.state?.syncEnabled ? "已启用" : "未配置"}`}>
              <div className="flex flex-wrap gap-2">
                <Button onClick={exportState}><Download className="size-4" />导出状态</Button>
                <Button onClick={() => file.current?.click()}><Upload className="size-4" />导入状态</Button>
                <Button onClick={() => run(() => api("/api/state/sync-now", "POST", {}), "同步完成")}><Cloud className="size-4" />立即同步</Button>
                <Button onClick={() => run(() => api("/api/driver/reconnect", "POST", {}), "已触发重连")}><RefreshCw className="size-4" />重连 KukeChat</Button>
                <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => { importState(e.target.files?.[0]); e.target.value = ""; }} />
              </div>
            </Card>
          </div>
        </>
      )}

      {dirty.length > 0 && (
        <div className="fixed inset-x-0 bottom-20 z-30 flex justify-center px-3 md:bottom-5 md:left-56">
          <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface py-2 pr-2 pl-4 text-sm shadow-xl">
            <span>{dirty.length} 项未保存</span>
            <Button variant="ghost" size="sm" onClick={() => { apply(cfg); setErrors({}); }}>放弃</Button>
            <Button variant="primary" size="sm" disabled={saving} onClick={save}>{saving ? "保存中…" : "保存并应用"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function Tags({ id, field, value, onChange }: { id: string; field: any; value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState("");
  const add = (t: string) => {
    const v = t.trim();
    if (v && !value.includes(v) && value.length < (field.maxItems || 20)) onChange([...value, v]);
    setText("");
  };
  return (
    <div className="space-y-2">
      <ol className="space-y-1">
        {value.map((t, i) => (
          <li key={t} className="flex items-center gap-2 rounded-lg bg-muted py-1 pr-1 pl-2.5 text-xs">
            <span className="text-sub">{i + 1}</span>
            <span className="min-w-0 flex-1 truncate">{t}</span>
            <button type="button" aria-label={`移除 ${t}`} className="cursor-pointer p-1 text-sub hover:text-rose-500" onClick={() => onChange(value.filter((x) => x !== t))}><X className="size-3.5" /></button>
          </li>
        ))}
      </ol>
      <input id={id} list={`${id}-list`} className={inputCls} placeholder="输入模型名后回车" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(text); } }} />
      <datalist id={`${id}-list`}>{field.suggestions?.map((s: string) => <option key={s} value={s} />)}</datalist>
      <div className="flex flex-wrap gap-1">
        {field.suggestions?.filter((s: string) => !value.includes(s)).map((s: string) => <Button key={s} size="sm" onClick={() => add(s)}>+ {s}</Button>)}
      </div>
    </div>
  );
}
