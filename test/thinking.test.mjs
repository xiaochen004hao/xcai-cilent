// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { XCAIBot } from '../src/bot.js';
import { GLMBackend, normalizeThinkingLevel } from '../src/ai.js';
import { createToolRunner } from '../src/tools.js';
import { createLogger, preview, shortId } from '../src/logger.js';

const quietBot = (over = {}) => {
  const bot = new XCAIBot({ chatDriver: 'demo', botKey: 'BOT_test', thinking: 'fast', ...over });
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  bot.saveState = async () => {};
  return bot;
};

test('思考档位归一：常见说法都能映射', () => {
  assert.equal(normalizeThinkingLevel('fast'), 'fast');
  assert.equal(normalizeThinkingLevel('快速'), 'fast');
  assert.equal(normalizeThinkingLevel('deep'), 'deep');
  assert.equal(normalizeThinkingLevel('仔细'), 'deep');
  assert.equal(normalizeThinkingLevel('MAX'), 'max');
  assert.equal(normalizeThinkingLevel('最高'), 'max');
  assert.equal(normalizeThinkingLevel('胡说'), '');
});

test(':[>thinking 工具：合法档位生效，非法返回提示', async () => {
  const calls = [];
  const runner = createToolRunner({});
  const ctx = { setThinking: async (l) => { calls.push(l); return { ok: true, before: 'fast', level: 'deep' }; } };
  assert.match(await runner.run(':[>thinkingdeep', ctx), /已切到 deep/);
  assert.equal(calls[0], 'deep');
  assert.match(await runner.run(':[>thinking', ctx), /缺少档位/);
  const bad = { setThinking: async () => ({ ok: false }) };
  assert.match(await runner.run(':[>thinkingxxx', bad), /未知档位/);
});

test('模型调思考强度：只影响本群、写入状态、不动全局配置', async () => {
  const bot = quietBot();
  const a = bot.getSession('a');
  const b = bot.getSession('b');
  assert.equal(a.backend.thinking, 'fast');
  const r = await a.setThinking('仔细');
  assert.equal(r.ok, true);
  assert.equal(r.level, 'deep');
  assert.equal(a.backend.thinking, 'deep');
  assert.equal(b.backend.thinking, 'fast', '别的群不能被带着改');
  assert.equal(bot.config.thinking, 'fast', '全局默认不能被改');
  assert.equal(bot.state.sessions.a.thinking, 'deep', '要按村落盘');
});

test('重启后恢复每个群自己的思考强度', () => {
  const bot = quietBot();
  bot.state = { sessions: { a: { glmConversationId: 'glm-a', promptHash: bot.promptHash, thinking: 'max' } } };
  const s = bot.getSession('a');
  assert.equal(s.backend.thinking, 'max');
  assert.equal(s.thinkingLevel(), 'max');
});

test('思考强度不会混进发给群里的正文（推理只留在后端）', async () => {
  const b = new GLMBackend({ name: 'XCAI' }, () => {});
  b.setThinking('max');
  b.firstTurn = false; // 之后每一轮才是 <规则提醒> 格式
  const input = b._composeInput('小明：帮我算个题');
  assert.match(input, /<规则提醒>/);
  // 规则里可以出现"可以调 max"这种说明，但不能把当前档位/推理内容写进消息
  assert.doesNotMatch(input, /当前思考强度|思考强度\s*[:：=]\s*(max|deep|fast)/i);
  assert.doesNotMatch(input, /推理过程/);
});

test('日志：child 标签不会多出空格，预览/短 id 正常', () => {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const log = createLogger({ tag: 'XCAI', color: false, level: 'info' });
    log.child('Kuke').info('测试');
  } finally {
    console.log = orig;
  }
  assert.match(lines[0], /XCAI\/Kuke 测试$/);
  assert.doesNotMatch(lines[0], /INFO\s{3,}XCAI/, '标签前不能多出空格（bug 时是 3 个）');
  assert.equal(preview('a\n\nb   c', 50), 'a b c');
  assert.equal(shortId('6b1d303328b24658974d4fe5'), '6b1d3033…');
});
