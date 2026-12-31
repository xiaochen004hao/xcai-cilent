import { demoRequest, demoSubscribe } from "./demo";

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status = 0, data: any = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export let demoMode = false;
let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

/** 探测后端：有控制台服务就走真实接口，否则进入演示模式（直接打开 HTML 预览时） */
export async function detect(): Promise<"app" | "login"> {
  try {
    const res = await fetch("/api/ping", { credentials: "same-origin" });
    const data = await res.json();
    if (res.status === 401) return "login";
    if (res.ok && data?.ok === true) return "app";
  } catch {
    /* 没有后端 */
  }
  demoMode = true;
  return "app";
}

export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  if (demoMode) return demoRequest(path, method, body) as Promise<T>;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("网络连接失败");
  }
  const data: any = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") onUnauthorized();
  if (!res.ok || (data.ok === false && !path.includes("/test"))) {
    throw new ApiError(data.error || `请求失败（HTTP ${res.status}）`, res.status, data);
  }
  return data as T;
}

/** 订阅 SSE；EventSource 自带断线重连 */
export function subscribe(path: string, onMessage: (data: any) => void, onState?: (ok: boolean) => void) {
  if (demoMode) {
    onState?.(true);
    return demoSubscribe(path, onMessage);
  }
  const es = new EventSource(path);
  es.onopen = () => onState?.(true);
  es.onerror = () => onState?.(false);
  es.onmessage = (e) => {
    try {
      onMessage(JSON.parse(e.data));
    } catch {
      /* 忽略坏数据 */
    }
  };
  return () => es.close();
}

export const sessionPath = (id: string, action: string) => `/api/sessions/${encodeURIComponent(id)}/${action}`;
