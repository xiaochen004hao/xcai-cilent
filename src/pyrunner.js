import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Pyodide 运行器 —— 复刻 Scratch 的 python.py / GandiPython 扩展。
 *
 * 对应关系：
 *   Scratch python.py: sys.stdout = StringIO()  →  Pyodide: setStdout({ batched })
 *   Scratch: exec(code, {'__builtins__': ...})  →  Pyodide: runPythonAsync(code)
 *   Scratch: __ansres = buffer.rstrip('\n')     →  本模块: outputs.join('\n').trimEnd()
 *   Scratch: 受限环境（无网络/input）            →  Pyodide 默认无网络；禁用 input
 *   Scratch: 超时保护                            →  setInterruptBuffer
 *
 * Pyodide 在本机 Node 运行，不需要浏览器。
 */

let pyodidePromise = null;

/** 懒加载 Pyodide（首次约 100-300ms，wasm 体积大，务必复用实例） */
export async function getPyodide() {
  if (pyodidePromise) return pyodidePromise;
  pyodidePromise = (async () => {
    const { loadPyodide } = await import('pyodide');
    // 让 Pyodide 从本地 node_modules 加载 wasm，而非 CDN（离线可用）
    const require = createRequire(import.meta.url);
    let indexURL;
    try {
      indexURL = path.dirname(require.resolve('pyodide/pyodide.asm.wasm')) + path.sep;
    } catch {
      indexURL = undefined; // 让 Pyodide 自己决定
    }
    const py = await loadPyodide({ indexURL });
    // 禁用 input()，与 Scratch 受限环境一致
    py.globals.set('input', () => { throw new Error('input() is disabled in XCAI sandbox'); });
    return py;
  })();
  return pyodidePromise;
}

/** 预加载（可在启动时调用，避免第一次工具调用的延迟） */
export function warmup() { return getPyodide(); }

/**
 * Pyodide 的报错带十几行 traceback，模型只需要最后一行。
 * 压成一句，避免工具结果里塞满无关的栈帧。
 */
export function compactPyError(msg) {
  const lines = String(msg || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] || String(msg || 'unknown error');
  return last.length > 300 ? last.slice(-300) : last;
}

/**
 * 执行 Python 代码，捕获 stdout/stderr，返回输出字符串或 "Error: ..."
 * @param {string} code
 * @param {number} timeoutMs 超时毫秒，用中断缓冲区实现
 */
export async function runPython(code, timeoutMs = 2000) {
  if (!code || !String(code).trim()) return 'Error: 代码为空';
  let outputs = [];
  let errors = [];
  let timer = null;
  let interruptBuffer = null;
  try {
    const py = await getPyodide();
    py.setStdout({ batched: (s) => outputs.push(s) });
    py.setStderr({ batched: (s) => errors.push(s) });
    if (timeoutMs > 0) {
      interruptBuffer = new Uint8Array(1);
      py.setInterruptBuffer(interruptBuffer);
      timer = setTimeout(() => { interruptBuffer[0] = 2; }, timeoutMs); // 2 = SIGINT
    }
    await py.runPythonAsync(String(code), { globals: py.globals });
    if (errors.length && !outputs.length) return 'Error: ' + compactPyError(errors.join('\n'));
    return outputs.join('\n').replace(/\n+$/, '');
  } catch (e) {
    const msg = String(e?.message || e);
    if (/interrupt|KeyboardInterrupt/i.test(msg)) return `Error: 执行超时（>${timeoutMs}ms）`;
    return `Error: ${compactPyError(msg)}`;
  } finally {
    if (timer) clearTimeout(timer);
    if (interruptBuffer) {
      interruptBuffer[0] = 0;
      try { (await getPyodide()).setInterruptBuffer(null); } catch {}
    }
  }
}
