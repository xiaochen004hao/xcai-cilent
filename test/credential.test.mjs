import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChatGLMClient } from '../src/chatglm/client.js';

/** 假 refresh：R1 → R2（轮换后 R1 失效） */
function makeRefreshFetch({ valid = ['R1'], next = 'R2' } = {}) {
  const state = { currentValid: [...valid], next, calls: 0 };
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    const json = (o, status = 200) => new Response(JSON.stringify(o), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    if (p.includes('/user/refresh')) {
      state.calls += 1;
      return json({ status: 0, result: { access_token: 'A-' + state.next, refresh_token: state.next, user_id: 'u1' } });
    }
    return json({ status: 0, result: {} });
  };
  return { fetchImpl, state };
}

test('刷新后把轮换的 refresh_token 落盘，新客户端优先读缓存', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xcai-cred-'));
  const { fetchImpl } = makeRefreshFetch();

  const c1 = new ChatGLMClient({ refreshToken: 'R1', autoSave: true, storageDir: dir, fetchImpl });
  await c1.init();
  await c1._refreshAccessToken();

  const file = path.join(dir, 'chatglm-credentials.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.refreshToken, 'R2');

  // 新进程：即使 .env 里还是旧的 R1，也优先用磁盘上的 R2
  const c2 = new ChatGLMClient({ refreshToken: 'R1', autoSave: true, storageDir: dir, fetchImpl });
  const info = await c2.init();
  assert.equal(info.source, 'cache');
  assert.equal(c2.credentialStore.require().refreshToken, 'R2');

  await rm(dir, { recursive: true, force: true });
});

test('autoSave=false 时不写盘（无持久卷的容器场景）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xcai-cred2-'));
  const { fetchImpl } = makeRefreshFetch();
  const c = new ChatGLMClient({ refreshToken: 'R1', autoSave: false, storageDir: dir, fetchImpl });
  await c.init();
  await c._refreshAccessToken();
  await assert.rejects(readFile(path.join(dir, 'chatglm-credentials.json'), 'utf8'));
  await rm(dir, { recursive: true, force: true });
});

test('缓存里的 token 失效时回退到传入的 token 重试一次', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xcai-cred3-'));
  const file = path.join(dir, 'chatglm-credentials.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(file, JSON.stringify({ refreshToken: 'OLD-BROKEN', cookie: {} }), 'utf8');

  // 只有 .env 传入的 GOOD 能刷新成功
  let refreshedWith = [];
  const fetchImpl = async (url, init) => {
    const p = new URL(url).pathname;
    const auth = String(init?.headers?.Authorization || '');
    const json = (o, status = 200) => new Response(JSON.stringify(o), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    if (p.includes('/user/refresh')) {
      if (auth.includes('GOOD')) {
        refreshedWith.push('GOOD');
        return json({ status: 0, result: { access_token: 'A1', refresh_token: 'GOOD2', user_id: 'u1' } });
      }
      refreshedWith.push('BROKEN');
      return json({ status: 40102, message: 'unauthorized user' }, 400);
    }
    return json({ status: 0, result: {} });
  };

  const c = new ChatGLMClient({ refreshToken: 'GOOD', autoSave: false, storageDir: dir, fetchImpl });
  const info = await c.init();
  assert.equal(info.source, 'cache'); // 先读缓存（已失效）
  const result = await c._refreshAccessToken();
  assert.equal(result.refresh_token, 'GOOD2');
  assert.deepEqual(refreshedWith, ['BROKEN', 'GOOD']); // 回退了一次

  await rm(dir, { recursive: true, force: true });
});

test('两份凭据都失效时给出可操作的中文提示', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xcai-cred4-'));
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    if (p.includes('/user/refresh')) {
      return new Response(JSON.stringify({ status: 40102, message: 'unauthorized user' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const c = new ChatGLMClient({ refreshToken: 'R1', autoSave: false, storageDir: dir, fetchImpl });
  await c.init();
  await assert.rejects(() => c._refreshAccessToken(), /refresh_token 已失效[\s\S]*chatglm\.cn/);
  await rm(dir, { recursive: true, force: true });
});

test('chatglm 429 / 流内 error 都会抛明确错误，不再假装空回复', async () => {
  const { HttpClient } = await import('../src/chatglm/http.js');
  const creds = {
    accessToken: 'A',
    refreshToken: 'R',
    require: () => ({ hasAccessToken: true, accessToken: 'A', refreshToken: 'R', userId: '', deviceId: '' }),
  };
  const http = new HttpClient({
    credentials: creds,
    fetchImpl: async () => new Response(JSON.stringify({ status: 10061, message: '请求过于频繁', rid: 'r1' }), {
      status: 429, headers: { 'Content-Type': 'application/json' },
    }),
  });
  await assert.rejects(
    () => http.stream('/chatglm/backend-api/assistant/stream', {}),
    (e) => /429\/10061/.test(e.message) && /限流/.test(e.message),
  );
});
