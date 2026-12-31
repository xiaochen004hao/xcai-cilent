// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { XCAIBot } from '../src/bot.js';
import { GLMBackend } from '../src/ai.js';
import { createToolRunner } from '../src/tools.js';

const quietBot = (over = {}) => {
  const bot = new XCAIBot({ chatDriver: 'demo', botKey: 'BOT_test', thinking: 'fast', mainProvider: 'chatglm', chatglmRefreshToken: 'test-token', ...over });
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  return bot;
};

test('重启后即使提示词变过，也续接同一个 GLM 会话（不再清空记忆）', () => {
  const bot = quietBot();
  bot.state = { sessions: { 7: { glmConversationId: 'glm-abc', promptHash: 'OLD_HASH' } } };
  bot.promptHash = 'NEW_HASH';
  const s = bot.getSession('7');
  assert.equal(s.backend.config.resumeConversationId, 'glm-abc');
  assert.equal(s.backend.promptChanged, true, '提示词变化 → 本轮补发新设定');
});

test('续接且提示词没变时：不补设定，只带规则提醒', () => {
  const bot = quietBot();
  bot.state = { sessions: { 8: { glmConversationId: 'glm-x', promptHash: bot.promptHash } } };
  const s = bot.getSession('8');
  assert.equal(s.backend.config.resumeConversationId, 'glm-x');
  assert.equal(s.backend.promptChanged, false);
});

test('提示词更新只补发一次 <设定更新>，且不带历史', () => {
  const b = new GLMBackend({ name: 'XCAI', promptChanged: true, historyLimit: 10 }, () => {});
  b.systemPrompt = '新设定内容';
  b.firstTurn = false;
  const first = b._composeInput('小明：在吗');
  assert.match(first, /<设定更新>\n新设定内容/);
  assert.doesNotMatch(first, /<群聊记录>/);
  assert.match(first, /<规则提醒>/);
  const second = b._composeInput('小明：还在吗');
  assert.doesNotMatch(second, /<设定更新>/);
});

test('群信息每个进程只注入一次', () => {
  const b = new GLMBackend({ name: 'XCAI' }, () => {});
  b.setGroupContext({ title: '显卡交流群', announcement: '禁止发广告', memberCount: 12, joinMode: 'approval' });
  const first = b._composeInput('小明：这啥群');
  assert.match(first, /<群信息>/);
  assert.match(first, /群名：显卡交流群/);
  assert.match(first, /群公告：禁止发广告/);
  assert.match(first, /群人数：12/);
  const second = b._composeInput('小明：人呢');
  assert.doesNotMatch(second, /<群信息>/);
});

test('工具 groupInfo / members 带会话上下文', async () => {
  const runner = createToolRunner({
    getGroupInfo: async (cid) => (cid === '7' ? { title: '测试群', announcement: '别发广告', memberCount: 9 } : null),
    getMembers: async () => [
      { user_id: 1, role: 'owner', user: { nickname: '群主甲' } },
      { user_id: 2, role: 'admin', nickname: '管理乙', title: '摸鱼王' },
      { user_id: 3, role: 'member', user: { nickname: '路人丙' } },
    ],
  });
  const info = JSON.parse(await runner.run(':[>groupInfo', { conversationId: '7' }));
  assert.equal(info.群名, '测试群');
  assert.equal(info.群人数, 9);

  const arr = JSON.parse(await runner.run(':[>members', { conversationId: '7' }));
  assert.equal(arr.length, 3);
  assert.equal(arr[0].角色, '群主');
  assert.equal(arr[1].角色, '管理员');
  assert.equal(arr[1].头衔, '摸鱼王');

  assert.match(await runner.run(':[>groupInfo'), /缺少会话上下文/);
});

test('模型调用不存在的工具：判为"未定义"，并把完整工具清单再发一次', async () => {
  const { isUnknownToolResult } = await import('../src/bot.js');
  assert.equal(isUnknownToolResult('<未定义的工具“:[>retrieve{"q":[]}”>'), true);
  assert.equal(isUnknownToolResult('2026-12-12T19:00:00'), false);

  const bot = quietBot({ batchMs: 0, throttleEnabled: false });
  bot.saveState = async () => {};
  const s = bot.getSession(9);
  s._ensureInitialized = async () => { s.initialized = true; };
  const asked = [];
  s._ask = async (text) => {
    asked.push(text);
    return asked.length === 1 ? ':[>retrieve{"q":["今天新闻"]}]}' : '今天没什么大事，就那样。';
  };
  bot.toolRunner.run = async () => '<未定义的工具“:[>retrieve{"q":["今天新闻"]}]}”>';

  await s.enqueue({ id: '1', type: 'text', content: '今天有啥新闻', sender_display_name: '小明' });

  assert.equal(asked.length, 2, '第一轮之后要带着工具清单再问一次');
  assert.match(asked[1], /未定义的工具/);
  assert.match(asked[1], /完整工具清单/);
  assert.match(asked[1], /:\[>groupInfo/, '清单里得有真实工具，模型才知道正确写法');
  assert.match(asked[1], /不要自己发明|不能自己发明/);
});

test('members 工具返回 id 供 @ 使用；空名单给一句提醒', async () => {
  const runner = createToolRunner({
    getMembers: async () => [
      { user_id: 643, role: 'owner', user: { id: 643, nickname: '群主甲' } },
    ],
  });
  const arr = JSON.parse(await runner.run(':[>members', { conversationId: '7' }));
  assert.equal(arr[0].id, 643);
  assert.equal(arr[0].角色, '群主');

  const empty = createToolRunner({ getMembers: async () => [] });
  assert.match(await empty.run(':[>members', { conversationId: '7' }), /成员列表为空/);
});

test('_decorate：裸 <at/> 补当前说话人，显式 id 不被动', async () => {
  const { XCAIBot } = await import('../src/bot.js');
  const bot = quietBot();
  const s = bot.getSession('d1');
  s.replyTo = { messageId: 100, userId: 643, name: '小明' };
  const out = s._decorate('好 <at/> 你看，还有 <at id="777"/> 也看');
  assert.match(out, /<at id="643"\/>/);
  assert.match(out, /<at id="777"\/>/);
  assert.equal((out.match(/643/g) || []).length, 1);
});

test('@ 后面紧跟文字会自动补空格，标点前不补', async () => {
  const bot = quietBot();
  const s = bot.getSession('d2');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };
  assert.equal(s._decorate('<at/>就这样叫你').trim(), '<at id="643"/> 就这样叫你');
  assert.equal(s._decorate('<at/>，收到没').trim(), '<at id="643"/>，收到没');
  assert.equal(s._decorate('<at id="777"/>看这里').trim(), '<at id="777"/> 看这里');
});

test('多个 @ 挤在一行会自动拆成一行一个（用户要求换行时更稳）', async () => {
  const bot = quietBot();
  const s = bot.getSession('d3');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };
  const out = s._decorate('<at id="643"/> <at id="1"/> <at id="694"/> 齐了');
  const lines = out.split('\n');
  assert.equal(lines.length, 3, out);
  assert.match(lines[0], /<at id="643"\/>/);
  assert.match(lines[1], /<at id="1"\/>/);
  assert.match(lines[2], /<at id="694"\/> 齐了/);
});

test('members 不含机器人自己', async () => {
  const runner = createToolRunner({
    getMembers: async () => [
      { user_id: 1253, role: 'member', user: { id: 1253, nickname: 'XCAI' } },
      { user_id: 643, role: 'owner', user: { id: 643, nickname: '群主' } },
    ],
  });
  const arr = JSON.parse(await runner.run(':[>members', { conversationId: '7', botUserId: 1253 }));
  assert.equal(arr.length, 1);
  assert.equal(arr[0].id, 643);
});

test('「一个个分别@」：开头的人名列表拆成一条一个人，尾句跟最后一个走', async () => {
  const bot = quietBot();
  const s = bot.getSession('m1');
  assert.deepEqual(
    s._splitMentions('<at id="1"/> <at id="2"/> <at id="3"/> 一人一份，齐了'),
    ['<at id="1"/>', '<at id="2"/>', '<at id="3"/> 一人一份，齐了'],
  );
  // 带换行也照样拆
  assert.deepEqual(
    s._splitMentions('<at id="1"/> <at id="2"/>\n<at id="3"/>'),
    ['<at id="1"/>', '<at id="2"/>', '<at id="3"/>'],
  );
  // 单个 @ / @全体 不拆
  assert.deepEqual(s._splitMentions('<at_all/> 全员注意'), ['<at_all/> 全员注意']);
  assert.deepEqual(s._splitMentions('<at id="1"/> 就你一个'), ['<at id="1"/> 就你一个']);
  // 人名混在正文里（不是开头列表）不拆，避免把句子拆乱
  assert.deepEqual(s._splitMentions('<at id="1"/> 你好，<at id="2"/> 也好'), ['<at id="1"/> 你好，<at id="2"/> 也好']);
});

test('_send：多个 @ 真的发成多条消息（Kuke 不保留 @ 之间的换行）', async () => {
  const bot = quietBot();
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('m2');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };
  await s._send('<at id="643"/> <at id="1"/> <at id="694"/> 一人一份，齐了');
  assert.equal(sent.length, 3, JSON.stringify(sent));
  assert.match(sent[0], /<at id="643"\/>/);
  assert.match(sent[1], /<at id="1"\/>/);
  assert.match(sent[2], /<at id="694"\/> 一人一份，齐了/);
  assert.equal(s.pending.length, 1, '回声只回灌一条（整段话），不是每条一个');
  assert.match(s.pending[0].content, /一人一份/);
});

test('splitBubbles：<msg/> 把一条回复拆成多条气泡，分隔符不发出去', async () => {
  const { splitBubbles } = await import('../src/bot.js');
  assert.deepEqual(splitBubbles('A<msg/>B<msg/>C'), ['A', 'B', 'C']);
  assert.deepEqual(splitBubbles('A <MSG></MSG> B'), ['A', 'B']);
  assert.deepEqual(splitBubbles('没有分隔符'), ['没有分隔符']);
  assert.deepEqual(splitBubbles('  '), []);
  // 太多条时合并末尾，避免一次刷屏
  const many = Array.from({ length: 20 }, (_, i) => `第${i}条`).join('<msg/>');
  const parts = splitBubbles(many, 12);
  assert.equal(parts.length, 12);
  assert.match(parts[11], /第19条/);
  // <msg/> 不会漏到群里
  assert.ok(!parts.some((p) => /msg/i.test(p)));
});

test('_send：一次回复用 <msg/> 连发多条，只产生一条回声（省请求）', async () => {
  const bot = quietBot({ multiMsgDelayMs: 0 });
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('b1');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };

  await s._send('<at id="643"/>床前明月光，<msg/><at id="1"/>疑是地上霜。<msg/><at id="694"/>举头望明月，');

  assert.equal(sent.length, 3, JSON.stringify(sent));
  assert.match(sent[0], /<at id="643"\/> 床前明月光/);
  assert.match(sent[1], /<at id="1"\/> 疑是地上霜/);
  // 回声只回一条，且用换行表示"刚才连发了三条"
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0]._echo, true);
  assert.equal(s.pending[0].content.split('\n').length, 3);
  assert.doesNotMatch(s.pending[0].content, /msg/);
});

test('_send：<msg/> 与"逐个 @"可以叠加（先拆气泡，再按人拆）', async () => {
  const bot = quietBot({ multiMsgDelayMs: 0 });
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('b2');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };

  await s._send('<at id="1"/> <at id="2"/> 一人一句<msg/>下一段');
  assert.equal(sent.length, 3, JSON.stringify(sent));
  assert.match(sent[0], /<at id="1"\/>/);
  assert.match(sent[1], /<at id="2"\/> 一人一句/);
  assert.match(sent[2], /下一段/);
});

test('<done/> 默认被框架忽略：标记剥掉，但照旧回声续接', async () => {
  const bot = quietBot({ multiMsgDelayMs: 0 });
  const sent = [];
  bot.driver = { sendMessage: async (_cid, t) => { sent.push(t); } };
  const s = bot.getSession('d9');
  s.replyTo = { messageId: 1, userId: 643, name: '小明' };

  await s._send('好了，就这样。<done/>');
  assert.equal(sent.length, 1);
  assert.equal(sent[0], '好了，就这样', '标记必须被去掉（段尾句号也按拟人化规则去掉）');
  assert.equal(s.pending.length, 1, '默认不听模型的：仍然排队回声');
});

test('只有开了 XCAI_ALLOW_DONE 才允许模型提前收工（问句仍不算完）', async () => {
  const bot = quietBot({ multiMsgDelayMs: 0, allowModelDone: true });
  bot.driver = { sendMessage: async () => {} };
  const a = bot.getSession('d10');
  a.replyTo = { messageId: 1, userId: 1, name: '小明' };
  await a._send('好了，收工。<done/>');
  assert.equal(a.pending.length, 0, '开关打开时干净收尾才关门');

  const b = bot.getSession('d11');
  b.replyTo = { messageId: 1, userId: 1, name: '小明' };
  await b._send('就这样？<done/>');
  assert.equal(b.pending.length, 1, '问句结尾不关门');
});

test('一条气泡发送失败不会带走后面所有气泡', async () => {
  const bot = quietBot({ multiMsgDelayMs: 0 });
  const sent = [];
  let n = 0;
  bot.driver = {
    sendMessage: async (_cid, t) => {
      n += 1;
      if (n === 1) throw new Error('KukeChat API POST ... 网络错误: fetch failed');
      sent.push(t);
    },
  };
  const s = bot.getSession('f1');
  s.replyTo = { messageId: 1, userId: 1, name: '小明' };
  await s._send('第一句<msg/>第二句<msg/>第三句');
  assert.equal(sent.length, 2, '后两条要照发');
  assert.match(sent[0], /第二句/);
});

test('<now/> 在发出那一刻替换成真实时间，多条各不相同', async () => {
  const { renderNowTokens, formatNow } = await import('../src/bot.js');
  assert.match(formatNow('Asia/Shanghai'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(renderNowTokens('<now time/>'), /^\d{2}:\d{2}:\d{2}$/);
  assert.match(renderNowTokens('<now date/>'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(renderNowTokens('<now weekday/>'), formatNow('Asia/Shanghai', 'weekday'));

  const bot = quietBot({ multiMsgDelayMs: 0 });
  const got = [];
  bot.driver = { sendMessage: async (_c, t) => { got.push(t); } };
  const s = bot.getSession('n1');
  s.replyTo = null;
  await s._send('现在 <now time/><msg 1100/>现在 <now time/><msg 1100/>现在 <now time/>');
  assert.equal(got.length, 3);
  assert.equal(new Set(got).size, 3, '三条时间必须各不相同');
  assert.doesNotMatch(got.join(), /<now/);
  // 回声里也是替换后的真实时间（模型下一轮不会自相矛盾）
  assert.doesNotMatch(s.pending[0].content, /<now/);
  assert.equal(s.pending[0].content.split('\n').length, 3);
});

test(':[>history 工具：拉最近记录并转成可读行', async () => {
  const runner = createToolRunner({});
  const ctx = {
    conversationId: '7',
    getHistory: async () => ['20:50:01 小明：在吗', '20:50:05 XCAI：在'],
  };
  const out = await runner.run(':[>history 5', ctx);
  assert.match(out, /20:50:01 小明：在吗/);
  assert.match(out, /XCAI：在/);
});
