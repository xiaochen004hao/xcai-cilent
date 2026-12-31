import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Pyodide 运行器 —— 复刻 Scratch 的 python.py / GandiPython 扩展。
 *
 * Python 在独立的沙箱子进程里执行（见 py-sandbox.mjs）：
 *  - 群友诱导模型写 `import js; js.process.env` 之类的代码拿不到任何密钥
 *  - `while True` 之类的死循环超时后直接杀进程，不会卡死机器人主进程
 * 子进程常驻复用（首次加载 wasm 约 1-3s），被杀掉后下次自动重建。
 */

const SANDBOX = fileURLToPath(new URL('./py-sandbox.mjs', import.meta.url));
const LOAD_TIMEOUT = 60000;

let worker = null; // { child, ready }
let queue = Promise.resolve();
let seq = 0;

function spawnSandbox() {
  const require = createRequire(import.meta.url);
  const dir = path.dirname(require.resolve('pyodide/pyodide.asm.wasm'));
  const flags = ['--disallow-code-generation-from-strings', '--max-old-space-size=256'];
  const allowed = process.allowedNodeEnvironmentFlags;
  const permission = allowed.has('--permission') ? '--permission'
    : allowed.has('--experimental-permission') ? '--experimental-permission' : '';
  if (permission) {
    const root = fileURLToPath(new URL('../package.json', import.meta.url));
    flags.push(permission, '--no-warnings', ...[SANDBOX, root, `${dir}${path.sep}*`].map((p) => `--allow-fs-read=${p}`));
  }
  const child = fork(SANDBOX, [pathToFileURL(path.join(dir, 'pyodide.mjs')).href, dir + path.sep], {
    env: {}, // 关键：不继承任何环境变量
    execArgv: flags,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const w = { child };
  w.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Python 沙箱加载超时')); }, LOAD_TIMEOUT);
    child.once('message', () => { clearTimeout(timer); resolve(); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Python 沙箱启动失败（退出码 ${code}）`)); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
  child.on('exit', () => { if (worker === w) worker = null; });
  return w;
}

/** 空闲时不阻止主进程退出 */
function setRef(child, on) {
  if (on) { child.ref(); child.channel?.ref(); } else { child.unref(); child.channel?.unref(); }
}

async function getSandbox() {
  if (!worker) worker = spawnSandbox();
  const w = worker;
  setRef(w.child, true);
  try { await w.ready; } catch (e) { if (worker === w) worker = null; throw e; }
  return w;
}

/** 预加载（可在启动时调用，避免第一次工具调用的延迟） */
export async function warmup() {
  const w = await getSandbox();
  setRef(w.child, false);
}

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
 * @param {number} timeoutMs 超时毫秒，超时直接结束沙箱进程
 */
export function runPython(code, timeoutMs = 2000) {
  if (!code || !String(code).trim()) return Promise.resolve('Error: 代码为空');
  const task = queue.then(() => execute(String(code), timeoutMs));
  queue = task.catch(() => {});
  return task;
}

async function execute(code, timeoutMs) {
  let w;
  try { w = await getSandbox(); } catch (e) { return `Error: ${compactPyError(e.message)}`; }
  const id = ++seq;
  return new Promise((resolve) => {
    let timer = null;
    const done = (text) => {
      clearTimeout(timer);
      w.child.off('message', onMessage);
      w.child.off('exit', onExit);
      setRef(w.child, false);
      resolve(text);
    };
    const onMessage = (m) => {
      if (m?.id !== id) return;
      if (!m.ok) return done(`Error: ${compactPyError(m.error)}`);
      if (m.err && !m.out) return done(`Error: ${compactPyError(m.err)}`);
      return done(String(m.out).replace(/\n+$/, ''));
    };
    const onExit = () => done('Error: Python 进程异常退出（可能内存超限）');
    w.child.on('message', onMessage);
    w.child.on('exit', onExit);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (worker === w) worker = null;
        done(`Error: 执行超时（>${timeoutMs}ms）`);
        w.child.kill('SIGKILL');
      }, timeoutMs);
    }
    w.child.send({ id, code });
  });
}
