// Phase2/3 验收：出站 Markdown 图片转换、图片缓存、表情包、撤回工具、入站图片
process.env.XCAI_STATE_DIR = 'test/.state';
process.env.XCAI_IGNORE_RUNTIME = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { parseMarkdownImageSegments, XCAIBot } from '../src/bot.js';
import { KukeDriver } from '../src/kuke.js';
import { createToolRunner } from '../src/tools.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeGLM(replies = []) {
  let n = 0;
  let rn = 0;
  const streams = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.includes('/user/refresh')) {
      rn += 1;
      return json({ status: 0, message: 'success', result: {
        user_id: 'u1', access_token: `A${rn}`, refresh_token: `R${rn + 1}`, is_guest: false,
      } });
    }
    if (u.pathname.includes('/assistant/stream')) {
      const body = JSON.parse(init.body);
      streams.push(body);
      const reply = replies[n] ?? '【SILENCE】';
      n += 1;
      const convId = body.conversation_id || 'glm-c1';
      const enc = new TextEncoder();
      const frames = [
        { status: 'init', conversation_id: convId, parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: reply }] }] },
        { id: 'h1', status: 'finish', conversation_id: convId, parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: reply }] }] },
      ];
      const s = new ReadableStream({ start(c) {
        for (const f of frames) c.enqueue(enc.encode('data: ' + JSON.stringify(f) + '\n'));
        c.close();
      } });
      return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ status: 0, result: {} });
  };
  return { fetchImpl, streams };
}

class FakeDriver {
  constructor() {
    this.botUserId = 1253;
    this.sent = [];
    this.images = [];
    this.stickers = [];
    this.recalled = [];
    this.members = [];
    this.seq = 500;
    this.failImages = false;
    this.handler = null;
  }
  onEvent(fn) { this.handler = fn; }
  async sendMessage(cid, content) { this.sent.push({ cid, content }); return { id: ++this.seq }; }
  async sendImageFromUrl(cid, url) {
    if (this.failImages) throw new Error('下载图片失败 HTTP 404');
    this.images.push({ cid, url });
    return { id: ++this.seq };
  }
  async sendStickerFromUrl(cid, url) { this.stickers.push({ cid, url }); return { id: ++this.seq }; }
  async recallMessage(cid, id) { this.recalled.push({ cid, id }); return {}; }
  async getMessages() { return []; }
  async getMembers() { return this.members; }
  async getGroupTitle() { return '测试群'; }
  async getConversationContext() { return { title: '测试群' }; }
  async getOnlineUsers() { return '[]'; }
}

function makeBot(driver, { fetchImpl, stateFile }) {
  return new XCAIBot({
    chatglmRefreshToken: 'REFRESH-1', model: 'glm-5.4', thinking: 'fast',
    persistCredentials: false, storageDir: 'test/.state', stateFile,
    fetchImpl, logLevel: 'quiet', batchMs: 0,
  });
}

// ------------------------------------------------------------------ 图片
test('parseMarkdownImageSegments：按顺序拆出文字段与图片段', () => {
  const segs = parseMarkdownImageSegments('看这个 ![柴犬](https://x.test/dog.png) 好看吗');
  assert.equal(segs.length, 3);
  assert.equal(segs[0].type, 'text');
  assert.equal(segs[0].text.trim(), '看这个');
  assert.deepEqual(segs[1], { type: 'image', url: 'https://x.test/dog.png', alt: '柴犬' });
  assert.equal(segs[2].text.trim(), '好看吗');
  // 没有图片 → 单段文字
  assert.deepEqual(parseMarkdownImageSegments('普通文字'), [{ type: 'text', text: '普通文字' }]);
  // 纯图片
  assert.deepEqual(parseMarkdownImageSegments('![](https://x.test/a.gif)'), [{ type: 'image', url: 'https://x.test/a.gif', alt: '' }]);
});

test('出站 Markdown 图片：转成真正的图片消息，群里不出现 ![]() 原文', async () => {
  const { fetchImpl } = fakeGLM(['给你找了一张 ![柴犬](https://x.test/dog.png)', '【SILENCE】']);
  const driver = new FakeDriver();
  const stateFile = 'test/.state/phase2-md-img.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gImg', sender_id: 5, sender_display_name: '小明', content: '@XCAI 找张柴犬图' });
  const all = [...driver.sent.map((s) => s.content), ...driver.images.map((i) => i.url)];
  assert.ok(!driver.sent.some((s) => s.content.includes('![')), '不能把 Markdown 图片原文发出去');
  assert.ok(driver.sent.some((s) => s.content.includes('给你找了一张')), '文字段照常发');
  assert.deepEqual(driver.images.map((i) => i.url), ['https://x.test/dog.png'], '图片走 sendImageFromUrl');
  assert.ok(all.length >= 2);
  await rm(stateFile, { force: true });
});

test('出站 Markdown 图片失败：发一句人话兜底，不泄露原始语法', async () => {
  const { fetchImpl } = fakeGLM(['![](https://bad.test/404.png)', '【SILENCE】']);
  const driver = new FakeDriver();
  driver.failImages = true;
  const stateFile = 'test/.state/phase2-md-img-fail.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gImg2', sender_id: 5, sender_display_name: '小明', content: '@XCAI 发张图' });
  assert.ok(driver.sent.some((s) => s.content.includes('图片没发出来')));
  assert.ok(!driver.sent.some((s) => s.content.includes('![')));
  await rm(stateFile, { force: true });
});

test('入站 Markdown 图片 ![](url) 被识别进图片采集', async () => {
  const { fetchImpl } = fakeGLM(['【SILENCE】']);
  const driver = new FakeDriver();
  const stateFile = 'test/.state/phase2-in-md.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  const session = bot.getSession('gIn');
  const found = session._collectImageUrls([{ content: '看看这个 ![](https://example.com/a.png) 好笑吗' }]);
  assert.equal(found.length, 1);
  assert.equal(found[0].url, 'https://example.com/a.png');
  await rm(stateFile, { force: true });
});

test('KukeDriver：网络图片上传带缓存（同 URL 只下载/上传一次）+ 表情包走 <sticker>', async () => {
  let downloads = 0;
  let uploads = 0;
  const messageBodies = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === 'img.test') {
      downloads += 1;
      return new Response(Buffer.from([137, 80, 78, 71, 1, 2, 3]), {
        status: 200, headers: { 'Content-Type': 'image/png' },
      });
    }
    if (u.pathname.endsWith('/bot-api/uploads/image')) {
      uploads += 1;
      return json({ url: 'https://cdn.test/up.png' });
    }
    if (u.pathname.includes('/messages') && init.method === 'POST') {
      messageBodies.push(JSON.parse(init.body));
      return json({ id: 700 + messageBodies.length });
    }
    return json({}, 404);
  };
  const d = new KukeDriver({ botKey: 'K', apiBase: 'https://kuke.test/api/v1', fetchImpl, log: () => {} });
  const r1 = await d.sendImageFromUrl('2248', 'https://img.test/dog.png');
  const r2 = await d.sendImageFromUrl('2248', 'https://img.test/dog.png');
  assert.equal(downloads, 1, '第二次命中缓存不重复下载');
  assert.equal(uploads, 1, '第二次命中缓存不重复上传');
  assert.equal(r1.id, 701);
  assert.equal(r2.id, 702);
  assert.deepEqual(messageBodies.slice(0, 2).map((b) => ({ type: b.type, message: b.message })), [
    { type: 'image', message: 'https://cdn.test/up.png' },
    { type: 'image', message: 'https://cdn.test/up.png' },
  ]);
  // 表情包：复用同一上传缓存，发 <sticker src>
  await d.sendStickerFromUrl('2248', 'https://img.test/dog.png');
  assert.equal(downloads, 1);
  assert.equal(uploads, 1);
  const last = messageBodies.at(-1);
  assert.equal(last.message, '<sticker src="https://cdn.test/up.png"/>');
  assert.equal(last.type, undefined);
  // 拒绝非 http 链接
  await assert.rejects(() => d.sendStickerFromUrl('2248', 'ftp://x'), /http/);
});

// ------------------------------------------------------------------ 工具
test('工具 recall / sendSticker：转发上下文 + 参数校验', async () => {
  const calls = [];
  const runner = createToolRunner();
  const ctx = {
    sendStickerFromUrl: async (url) => calls.push(['sticker', url]),
    recallMessage: async (id) => { calls.push(['recall', id]); return id ? `已撤回消息 #${id}` : '（没有可撤回的消息）'; },
  };
  assert.match(await runner.run(':[>sendStickerhttps://x.test/a.png', ctx), /表情包已发出/);
  assert.match(await runner.run(':[>sendSticker', ctx), /^Error: 格式/);
  assert.match(await runner.run(':[>recall', ctx), /没有可撤回/);
  assert.match(await runner.run(':[>recall#123', ctx), /已撤回消息 #123/);
  assert.match(await runner.run(':[>recallabc', ctx), /^Error: 格式/);
  assert.deepEqual(calls, [['sticker', 'https://x.test/a.png'], ['recall', undefined], ['recall', 123]]);
  // 缺上下文
  const bare = createToolRunner();
  assert.match(await bare.run(':[>recall'), /^Error: 缺少会话上下文/);
  assert.match(await bare.run(':[>sendStickerhttps://x.test/a.png'), /^Error: 缺少会话上下文/);
});

test('撤回最近发出的消息：机器人先发一句，再说"撤回"时撤回上一条', async () => {
  const { fetchImpl } = fakeGLM(['第一句先说', '【SILENCE】', ':[>recall', '撤回了', '【SILENCE】']);
  const driver = new FakeDriver();
  const stateFile = 'test/.state/phase2-recall.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gRec', sender_id: 5, sender_display_name: '小明', content: '@XCAI 说句话' });
  await sleep(10);
  await bot.handleEvent('message.created', { id: '2', conversation_id: 'gRec', sender_id: 5, sender_display_name: '小明', content: '@XCAI 撤回刚才那句' });
  assert.equal(driver.recalled.length, 1, '应调用一次撤回');
  assert.equal(driver.recalled[0].cid, 'gRec');
  assert.equal(driver.recalled[0].id, 501, '撤回的是机器人上一条发出的消息 id');
  assert.ok(driver.sent.some((s) => s.content.includes('撤回了')));
  await rm(stateFile, { force: true });
});

test('一条回复里连续多个工具调用：全部按序执行，不丢后面的（4 张图都发出去）', async () => {
  const urls = [1, 2, 3, 4].map((i) => `https://sfile.test/p${i}.jpg`);
  const reply = '这几张都是经典现场，你品品：\n' + urls.map((u) => `:[>sendImage${u}`).join('\n');
  const { fetchImpl, streams } = fakeGLM([reply, '【SILENCE】', '【SILENCE】']);
  const driver = new FakeDriver();
  const stateFile = 'test/.state/phase2-multi-tool.json';
  await rm(stateFile, { force: true });
  const bot = makeBot(driver, { fetchImpl, stateFile });
  await bot.attachDriver(driver);
  await bot.handleEvent('message.created', { id: '1', conversation_id: 'gMulti', sender_id: 5, sender_display_name: '小明', content: '@XCAI 发四张图' });
  assert.deepEqual(driver.images.map((i) => i.url), urls, '4 个 sendImage 必须全部执行');
  assert.ok(driver.sent.some((s) => s.content.includes('经典现场')), '前置正文照常发出');
  assert.equal(streams.length, 2, '4 个工具合并结果只续问一次（不是每个工具各问一轮）');
  const followUp = streams[1].prompt || JSON.stringify(streams[1]);
  assert.ok(followUp.includes(urls[3]), '续问上下文要包含最后一个工具的结果');
  await rm(stateFile, { force: true });
});
