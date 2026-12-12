import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSign, nowMs, signHeaders } from '../src/chatglm/utils.js';

test('签名算法匹配实证向量', () => {
  // 文档里的样本恰好校验位相同，所以裸值与带校验位值一致
  assert.equal(computeSign('1790732179905', '75988225830f4d93b6702dcd0a2e9baf'), 'a32ee7a2876ad44e6658475f0a7c69eb');
});

test('时间戳校验位算法（前端 bG()）——大多数情况下会改变倒数第二位', () => {
  // 这些样本校验位与原值不同，是 40012 的根因
  assert.equal(stamp('1797064193404'), '1797064193454');
  assert.equal(stamp('1790732179915'), '1790732179905');
  // 恰好相同的样本
  assert.equal(stamp('1790732179905'), '1790732179905');
});

// 与 nowMs 相同的算法，便于用固定输入测试
function stamp(t) {
  const s = String(t), n = s.length;
  const d = s.split('').map(Number);
  const a = (d.reduce((x, y) => x + y, 0) - d[n - 2]) % 10;
  return s.substring(0, n - 2) + a + s.substring(n - 1);
}

test('nowMs 返回带校验位的 13 位时间戳', () => {
  const ts = nowMs();
  assert.match(ts, /^\d{13}$/);
  assert.equal(stamp(ts), ts); // 自身校验位正确（幂等）
});

test('signHeaders 用带校验位的时间戳计算签名', () => {
  const h = signHeaders();
  assert.equal(h['X-Timestamp'], stamp(h['X-Timestamp']));
  assert.equal(h['X-Sign'], computeSign(h['X-Timestamp'], h['X-Nonce']));
  assert.match(h['X-Nonce'], /^[0-9a-f]{32}$/);
});
