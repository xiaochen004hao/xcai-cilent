// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { XCAIBot } from '../src/bot.js';
import { loadPromoText } from '../src/config.js';

function fakeDriver(sent) {
  return {
    onEvent() {},
    sendMessage: async (cid, text) => { sent.push({ cid: String(cid), text }); },
  };
}

const quiet = (bot) => {
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  return bot;
};

test('宣传文案：不再有 [机器人] 前缀和 XCAI_HINT 代码块', () => {
  const promo = loadPromoText();
  assert.ok(promo.length > 20);
  assert.doesNotMatch(promo, /^\[机器人\]/);
  assert.doesNotMatch(promo, /XCAI_HINT/);
  assert.doesNotMatch(promo, /&@（（……$/);
});

test('私聊宣传：同一进程内只发一次（连发多条消息也不重发）', async () => {
  const file = 'test/.state/welcome-1.json';
  await rm(file, { force: true });
  const bot = quiet(new XCAIBot({ chatDriver: 'demo', botKey: 'B', stateFile: file }));
  const sent = [];
  await bot.attachDriver(fakeDriver(sent));

  await bot._sendWelcome('dm-1');
  await bot._sendWelcome('dm-1');
  await bot._sendWelcome('dm-1');

  assert.equal(sent.length, 2, '宣传 + 测试群邀请，共两条');
  assert.equal(sent[0].cid, 'dm-1');
  assert.match(sent[0].text, /XCAI/);
  assert.match(sent[1].text, /测试群/);   // 邀请卡片收尾
  await rm(file, { force: true });
});

test('私聊宣传：重启后也不重发（state.welcomed 生效）', async () => {
  const file = 'test/.state/welcome-2.json';
  await rm(file, { force: true });

  const bot1 = quiet(new XCAIBot({ chatDriver: 'demo', botKey: 'B', stateFile: file }));
  const sent1 = [];
  await bot1.attachDriver(fakeDriver(sent1));
  await bot1._sendWelcome('dm-2');
  assert.equal(sent1.length, 2);

  // 模拟重启：新实例、同一个状态文件
  const bot2 = quiet(new XCAIBot({ chatDriver: 'demo', botKey: 'B', stateFile: file }));
  const sent2 = [];
  await bot2.attachDriver(fakeDriver(sent2));
  await bot2._sendWelcome('dm-2');
  assert.equal(sent2.length, 0, '重启后不能再发一遍');

  // 但新会话仍要发
  await bot2._sendWelcome('dm-3');
  assert.equal(sent2.length, 2);
  await rm(file, { force: true });
});

test('不同的私聊会话各自发一次', async () => {
  const file = 'test/.state/welcome-3.json';
  await rm(file, { force: true });
  const bot = quiet(new XCAIBot({ chatDriver: 'demo', botKey: 'B', stateFile: file }));
  const sent = [];
  await bot.attachDriver(fakeDriver(sent));
  await bot._sendWelcome('dm-a');
  await bot._sendWelcome('dm-b');
  assert.equal(sent.length, 4);          // 每个会话 2 条：宣传 + 邀请
  await rm(file, { force: true });
});

test('saveState 不能冲掉其它群已保存的 GLM 会话 id', async () => {
  const file = 'test/.state/welcome-merge.json';
  await rm(file, { force: true });
  const { writeFile, mkdir, readFile } = await import('node:fs/promises');
  await mkdir('test/.state', { recursive: true });
  await writeFile(file, JSON.stringify({
    sessions: { '2248': { glmConversationId: 'glm-keep', thinking: 'deep', promptHash: 'x' } },
  }), 'utf8');

  const bot = quiet(new XCAIBot({
    chatDriver: 'demo', botKey: 'B', stateFile: file,
    stateGhToken: '', stateSyncUrl: '', stateSyncToken: '',
  }));
  await bot.attachDriver({ onEvent() {}, sendMessage: async () => {} });
  await bot._sendWelcome('dm-9'); // 触发一次 saveState

  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.sessions['2248'].glmConversationId, 'glm-keep', '旧会话 id 必须保留');
  assert.equal(saved.sessions['2248'].thinking, 'deep');
  assert.ok(saved.welcomed['dm-9']);
  await rm(file, { force: true });
});
