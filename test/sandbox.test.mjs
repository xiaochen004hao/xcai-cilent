import test from 'node:test';
import assert from 'node:assert/strict';
import { runPython } from '../src/pyrunner.js';

test('Python 沙箱：拿不到主进程的环境变量与 JS 运行时', async () => {
  process.env.XCAI_SANDBOX_CANARY = 'sk-should-not-leak';
  const attempts = [
    'import os\nprint(os.environ.get("XCAI_SANDBOX_CANARY"))',
    'import js\nprint(js.process.env.XCAI_SANDBOX_CANARY)',
    'import sys\ndel sys.modules["js"]\nimport js\nprint(js.process.env.XCAI_SANDBOX_CANARY)',
    'import sys\ndel sys.modules["pyodide_js"]\nimport pyodide_js\nprint(pyodide_js.constructor.constructor("return process")().env.XCAI_SANDBOX_CANARY)',
    'from pyodide.code import run_js\nprint(run_js("process.env.XCAI_SANDBOX_CANARY"))',
  ];
  for (const code of attempts) assert.doesNotMatch(await runPython(code, 10000), /sk-should-not-leak/, code);
  delete process.env.XCAI_SANDBOX_CANARY;
});

test('Python 沙箱：死循环会被超时终止，之后仍可继续使用', async () => {
  assert.equal(await runPython('print(1)', 10000), '1');
  assert.match(await runPython('while True:\n    pass', 500), /执行超时/);
  assert.equal(await runPython('print(2)', 10000), '2');
});

test('Python 沙箱：每次执行的变量互相隔离', async () => {
  await runPython('secret = 42', 10000);
  assert.match(await runPython('print(secret)', 10000), /NameError/);
});
