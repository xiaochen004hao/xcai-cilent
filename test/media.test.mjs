// 测试绝不允许写入生产的 .state/state.json（曾经把线上群的 glmConversationId 冲掉，
// 表现就是'每次启动都新建 GLM 会话'）。所有默认状态文件都落到 test/.state。
process.env.XCAI_STATE_DIR = 'test/.state';

import test from 'node:test';
import assert from 'node:assert/strict';
import { XCAIBot } from '../src/bot.js';

function makeSession() {
  const bot = new XCAIBot({ chatDriver: 'demo', botKey: 'BOT_test', kukeApiBase: 'https://chat-api.kuke.ink/api/v1' });
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  return bot.getSession(1);
}

const urls = (batch) => makeSession()._collectImageUrls(batch).map((i) => i.url);

test('content 里的三种图片写法都能抓到', () => {
  assert.deepEqual(urls([{ content: '<img src="https://cdn/a.png" />' }]), ['https://cdn/a.png']);
  assert.deepEqual(urls([{ content: '看这个 ![图](https://cdn/b.jpg)' }]), ['https://cdn/b.jpg']);
  assert.deepEqual(urls([{ content: 'https://cdn/c.webp' }]), ['https://cdn/c.webp']);
});

test('type=image 且 content 为空：从 metadata 各种字段名里挖', () => {
  assert.deepEqual(urls([{ type: 'image', content: '', metadata: { url: 'https://cdn/x/abc123' } }]),
    ['https://cdn/x/abc123']);
  assert.deepEqual(urls([{ type: 'image', content: '', metadata: { image: { file_url: 'https://cdn/y/def456' } } }]),
    ['https://cdn/y/def456']);
  assert.deepEqual(urls([{ type: 'image', content: '', metadata: { content_type: 'image/png', src: 'https://cdn/z.png' } }]),
    ['https://cdn/z.png']);
});

test('attachments 数组（Kuke 另一种常见挂法）', () => {
  const got = urls([{
    type: 'text',
    content: '看看这个图片啊',
    attachments: [{ type: 'image', url: 'https://cdn/att/1', thumbnail_url: 'https://cdn/att/1-thumb.png' }],
  }]);
  assert.equal(got[0], 'https://cdn/att/1');
});

test('相对路径按 Kuke API 补全，缩略图一起带上', () => {
  const got = makeSession()._collectImageUrls([{
    type: 'image', content: '', metadata: { url: '/api/v1/uploads/u1', thumbnail_url: '/api/v1/uploads/u1-thumb' },
  }]);
  assert.equal(got[0].url, 'https://chat-api.kuke.ink/api/v1/uploads/u1');
  assert.equal(got[0].thumb, 'https://chat-api.kuke.ink/api/v1/uploads/u1-thumb');
});

test('发送者头像绝不能被当成图片', () => {
  const got = urls([{
    type: 'text',
    content: '你好',
    sender: { id: 9, nickname: '小明', avatar_url: 'https://cdn/avatar/9.png' },
  }]);
  assert.deepEqual(got, []);
});

test('一条文字 + 一条图片（Kuke 拆两条事件）合批后能拿到图', () => {
  const got = urls([
    { id: 1, type: 'text', content: '看看这个图片啊', metadata: null },
    { id: 2, type: 'image', content: '', metadata: { url: 'https://cdn/msg/2.jpeg' } },
  ]);
  assert.deepEqual(got, ['https://cdn/msg/2.jpeg']);
});

test('同一波「文字 + 图片」合并成一轮，图片跟着那句话一起交给模型', async () => {
  const bot = new XCAIBot({ chatDriver: 'demo', batchMs: 200, botKey: 'BOT_test' });
  bot.log.info = () => {};
  bot.log.warn = () => {};
  bot.log.debug = () => {};
  bot.saveState = async () => {};
  const s = bot.getSession(1);
  s._ensureInitialized = async () => { s.initialized = true; };
  s._prepareImages = async (items) => items.map((it) => ({ file_id: `f-${it.url.length}` }));
  const asked = [];
  s._ask = async (text, _skip, opt = {}) => {
    asked.push({ text, images: opt.images || [] });
    return '【SILENCE】';
  };

  const p1 = s.enqueue({ id: '1', type: 'text', content: '看看这个图片啊', sender_display_name: '小明' });
  await new Promise((r) => setTimeout(r, 60)); // 模拟 Kuke 两条事件相隔几十毫秒
  const p2 = s.enqueue({
    id: '2', type: 'image', content: '', sender_display_name: '小明',
    metadata: { url: 'https://cdn/msg/9.png' },
  });
  await Promise.all([p1, p2]);

  assert.equal(asked.length, 1, '应该只调用一次模型');
  assert.equal(asked[0].images.length, 1, '图片必须在这一轮里');
  assert.match(asked[0].text, /看看这个图片啊/);
  assert.match(asked[0].text, /\[图片\]/, '文字里保留"有图"这个事实');
});

test('type=image 且 content 就是无扩展名的地址（Kuke 存储常见）', () => {
  assert.deepEqual(urls([{ type: 'image', content: 'https://chat-api.kuke.ink/media/abc123' }]),
    ['https://chat-api.kuke.ink/media/abc123']);
  assert.deepEqual(urls([{ type: 'image', content: '/api/v1/uploads/abc123' }]),
    ['https://chat-api.kuke.ink/api/v1/uploads/abc123']);
});

test('文字消息里 metadata.image_url 无扩展名也能认出来', () => {
  assert.deepEqual(urls([{ type: 'text', content: '看这个', metadata: { image_url: 'https://cdn/x/9f8e7d' } }]),
    ['https://cdn/x/9f8e7d']);
});
