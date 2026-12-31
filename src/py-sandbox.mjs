/**
 * Python 沙箱子进程（由 pyrunner.js 启动）。
 *
 * 群友可以让模型执行任意 Python，所以这里按“代码不可信”处理：
 *  - 独立进程 + 空环境变量：拿不到任何 API Key
 *  - Node 权限模型（支持时）：只能读 pyodide 目录，不能写盘 / 起子进程
 *  - 禁止从字符串生成 JS（pyodide.code.run_js 失效），`import js` 只看到空对象
 *  - 死循环由父进程直接杀掉本进程
 */
import { constants } from 'node:fs';

const pyodideEntry = process.argv[2];
const indexURL = process.argv[3];
const MAX_OUTPUT = 20000;

// pyodide 初始化会读 process.binding('constants')，权限模型下该调用被禁止，只给它文件常量
process.binding = () => ({ fs: constants });

const { loadPyodide } = await import(pyodideEntry);
const py = await loadPyodide({ indexURL, jsglobals: Object.create(null), env: { HOME: '/home/pyodide' } });
py.runPython(`
import sys, builtins
for _name in ('js', 'pyodide_js'):
    sys.modules[_name] = None
def _no_input(*a, **k):
    raise RuntimeError('input() is disabled in XCAI sandbox')
builtins.input = _no_input
del _name
`);
// 沙箱里不需要任何网络能力
for (const name of ['fetch', 'WebSocket', 'XMLHttpRequest']) {
  try { globalThis[name] = undefined; } catch { /* 只读属性忽略 */ }
}

process.on('message', async ({ id, code }) => {
  const out = [];
  const err = [];
  let size = 0;
  const collect = (list) => (s) => {
    if (size >= MAX_OUTPUT) return;
    const piece = String(s).slice(0, MAX_OUTPUT - size);
    size += piece.length;
    list.push(piece);
  };
  py.setStdout({ batched: collect(out) });
  py.setStderr({ batched: collect(err) });
  // 每次执行用全新的命名空间：一个群定义的变量不会被另一个群读到
  const globals = py.toPy({ __name__: '__main__' });
  try {
    await py.runPythonAsync(code, { globals });
    process.send({ id, ok: true, out: out.join('\n'), err: err.join('\n') });
  } catch (e) {
    process.send({ id, ok: false, error: String(e?.message || e).slice(-4000) });
  } finally {
    globals.destroy();
  }
});
process.send({ ready: true });
