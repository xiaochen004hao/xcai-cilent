import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, AlertTriangle } from "lucide-react";
import { api, subscribe } from "./api";
import { Button, Modal } from "../components/ui";

type ConfirmOpts = { title: string; message: string; ok?: string; danger?: boolean };
type Store = {
  status: any;
  offline: boolean;
  logs: any[];
  clearLogs: () => void;
  refresh: () => Promise<void>;
  patchSession: (s: any) => void;
  toast: (text: string, bad?: boolean) => void;
  confirm: (o: ConfirmOpts) => Promise<boolean>;
  run: (fn: () => Promise<unknown>, success?: string) => Promise<boolean>;
};

const Ctx = createContext<Store>(null as unknown as Store);
export const useStore = () => useContext(Ctx);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<any>(null);
  const [offline, setOffline] = useState(false);
  const [logs, setLogs] = useState<any[]>([]);
  const [toasts, setToasts] = useState<{ id: number; text: string; bad?: boolean }[]>([]);
  const [dialog, setDialog] = useState<(ConfirmOpts & { done: (v: boolean) => void }) | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api("/api/status"));
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  const toast = useCallback((text: string, bad?: boolean) => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-3), { id, text, bad }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), bad ? 5000 : 2600);
  }, []);

  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string) => {
      try {
        await fn();
        if (success) toast(success);
        await refresh();
        return true;
      } catch (e: any) {
        toast(e.message || "操作失败", true);
        return false;
      }
    },
    [refresh, toast],
  );

  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((done) => setDialog({ ...o, done })), []);
  const patchSession = useCallback((s: any) => {
    if (s) setStatus((st: any) => st && { ...st, sessions: st.sessions.map((x: any) => (x.id === s.id ? s : x)) });
  }, []);
  const clearLogs = useCallback(() => setLogs([]), []);

  useEffect(() => {
    refresh();
    const poll = setInterval(() => !document.hidden && refresh(), 4000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offEvents = subscribe("/api/events/stream", () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 500);
    });
    // 日志流：按内容去重（重连时服务端会重发最近日志），并批量更新减少重绘
    const seen = new Set<string>();
    let buffer: any[] = [];
    let flush: ReturnType<typeof setTimeout> | undefined;
    const offLogs = subscribe("/api/logs/stream", (e) => {
      const key = `${e.ts}|${e.level}|${e.tag}|${e.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 2000) seen.delete(seen.values().next().value as string);
      buffer.push({ ...e, key });
      flush ||= setTimeout(() => {
        const batch = buffer;
        buffer = [];
        flush = undefined;
        setLogs((l) => [...l, ...batch].slice(-800));
      }, 100);
    });
    return () => {
      clearInterval(poll);
      clearTimeout(timer);
      clearTimeout(flush);
      offEvents();
      offLogs();
    };
  }, [refresh]);

  const close = (v: boolean) => {
    dialog?.done(v);
    setDialog(null);
  };

  return (
    <Ctx.Provider value={{ status, offline, logs, clearLogs, refresh, patchSession, toast, confirm, run }}>
      {children}
      {dialog && (
        <Modal
          title={dialog.title}
          onClose={() => close(false)}
          footer={
            <>
              <Button onClick={() => close(false)}>取消</Button>
              <Button variant={dialog.danger ? "danger" : "primary"} onClick={() => close(true)} autoFocus>
                {dialog.ok || "确认"}
              </Button>
            </>
          }
        >
          <p className="text-sm whitespace-pre-line text-sub">{dialog.message}</p>
        </Modal>
      )}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 top-3 z-50 flex flex-col items-center gap-2 px-3">
        {toasts.map((t) => (
          <div key={t.id} className="toast-in flex max-w-md items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 text-sm shadow-lg">
            {t.bad ? <AlertTriangle className="size-4 shrink-0 text-rose-500" /> : <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />}
            {t.text}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
