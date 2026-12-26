// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { XCAIBot } from '../src/bot.js';

const quiet = (over = {}) => {
  const bot = new XCAIBot({ chatDriver: 'demo', botKey: 'B', thinking: 'fast', batchMs: 0, rateLimitCooldownMs: 30, throttleEnabled: false, ...over });
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  bot.saveState = async () => {};
  return bot;
};

test('限流：群里只提示一次，消息不丢，恢复后连提示一起补喂', async () => {
  const bot = quiet();
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('r1');
  s._ensureInitialized = async () => { s.initialized = true; };

  const asked = [];
  let fail = true;
  s._ask = async (text) => {
    asked.push(text);
    if (fail) {
      fail = false;
      throw new Error('CHATGLM 429/10061: 请求过于频繁，请稍后再试（限流）');
    }
    return '好，我在';
  };

  await s.enqueue({ id: '1', type: 'text', content: '在吗', sender_display_name: '小明' });

  // 冷却期内又来一条：应该排队而不是立刻再打接口
  await s.enqueue({ id: '2', type: 'text', content: '还在吗', sender_display_name: '小明' });
  assert.equal(asked.length, 1, '冷却期内不能连续请求');

  await new Promise((r) => setTimeout(r, 160));

  assert.ok(asked.length >= 2, '冷却结束后要自动重试');
  assert.match(asked[1], /<断线补记>/, '恢复后要告诉模型断线期间发生了什么');
  assert.match(asked[1], /<断线补记>[\s\S]*小明：在吗/);
  assert.match(asked[1], /小明：还在吗/, '冷却期内新来的消息也要一起补上');

  const notices = sent.filter((t) => /卡了一下|网有点抽|缓一下/.test(t));
  assert.equal(notices.length, 1, '群提示只发一次');
  assert.ok(sent.includes('好，我在'), '恢复正常后的回复要发出去');
});

test('限流提示文本不会暴露"接口/429/限流"这类技术词', async () => {
  const bot = quiet();
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('r2');
  s._ensureInitialized = async () => { s.initialized = true; };
  let fail = true;
  s._ask = async () => { if (fail) { fail = false; throw new Error('CHATGLM 429/10061: 请求过于频繁'); } return '嗯'; };
  await s.enqueue({ id: '1', type: 'text', content: 'hi', sender_display_name: '小明' });
  const notice = sent.find((t) => /卡了一下|网有点抽|缓一下/.test(t));
  assert.ok(notice);
  assert.doesNotMatch(notice, /429|10061|限流|接口|API/i);
  await new Promise((r) => setTimeout(r, 160));
});

test('非限流错误不吞消息、不发群提示', async () => {
  const bot = quiet();
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('r3');
  s._ensureInitialized = async () => { s.initialized = true; };
  s._ask = async () => { throw new Error('某个普通错误'); };
  await s.enqueue({ id: '1', type: 'text', content: '在吗', sender_display_name: '小明' });
  assert.equal(sent.length, 0, '普通错误不该往群里发东西');
});
