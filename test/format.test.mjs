import test from 'node:test';
import assert from 'node:assert/strict';
import { formatKukeMessage, looksLikeMarkdown, isGuardRefusal } from '../src/format.js';

test('纯聊天短句不包 markdown（保持原样）', () => {
  assert.equal(formatKukeMessage('在呢在呢，怎么了'), '在呢在呢，怎么了');
  assert.equal(formatKukeMessage('  好  '), '好');
  assert.equal(formatKukeMessage(''), '');
});

test('代码块自动包 <markdown>，让 KukeChat 渲染', () => {
  const html = '简单来一个：\n```html\n<h1>Hi</h1>\n```';
  const out = formatKukeMessage(html);
  assert.ok(out.startsWith('<markdown>'));
  assert.ok(out.endsWith('</markdown>'));
  assert.match(out, /```html/);
});

test('列表 / 标题 / 表格 / 粗体 / 链接 / 行内代码 都识别为 markdown', () => {
  assert.equal(looksLikeMarkdown('- 第一条\n- 第二条'), true);
  assert.equal(looksLikeMarkdown('1. 一\n2. 二'), true);
  assert.equal(looksLikeMarkdown('## 标题'), true);
  assert.equal(looksLikeMarkdown('| a | b |\n| - | - |'), true);
  assert.equal(looksLikeMarkdown('**加粗**'), true);
  assert.equal(looksLikeMarkdown('看 [官网](https://example.com)'), true);
  assert.equal(looksLikeMarkdown('用 `npm i` 装'), true);
  assert.equal(looksLikeMarkdown('今天天气不错'), false);
});

test('已经包过 <markdown> 不重复包', () => {
  const src = '<markdown>\n# 标题\n</markdown>';
  assert.equal(formatKukeMessage(src), src);
});

test('超长内容截断到 KukeChat 允许的长度', () => {
  const long = '```\n' + 'x'.repeat(9000) + '\n```';
  const out = formatKukeMessage(long);
  assert.ok(out.length < 8000, `实际 ${out.length}`);
  assert.match(out, /已截断/);
});

test('识别平台安全模板道歉（不能原样转发）', () => {
  assert.equal(isGuardRefusal('非常抱歉，我目前无法提供你需要的信息，如果你有其他的问题或者需要查找其他信息，我非常乐意帮助你。'), true);
  assert.equal(isGuardRefusal('抱歉，我不能协助这个请求'), true);
  assert.equal(isGuardRefusal('作为一个AI，我不能讨论这个'), true);
  assert.equal(isGuardRefusal('在呢在呢，怎么了'), false);
  assert.equal(isGuardRefusal('这我整不了，换个话题吧'), false);
  assert.equal(isGuardRefusal(''), false);
});

test('入站媒体消息转成可读标记（不丢图片/语音/表情包）', async () => {
  const { humanizeMessageContent, hasMedia } = await import('../src/format.js');
  assert.equal(
    humanizeMessageContent({ type: 'image', content: '<img src="https://x/a.webp"/>' }),
    '[图片: https://x/a.webp]'
  );
  assert.equal(humanizeMessageContent({ type: 'image', content: '这是什么' }), '[图片] 这是什么');
  assert.equal(
    humanizeMessageContent({ type: 'image', content: '', metadata: { image_url: 'https://x/b.png' } }),
    '[图片] https://x/b.png'
  );
  assert.equal(humanizeMessageContent({ type: 'sticker', content: '' }), '[表情包]');
  assert.equal(humanizeMessageContent({ type: 'voice', content: '' }), '[语音]');
  assert.equal(humanizeMessageContent({ type: 'text', content: '大家好' }), '大家好');
  assert.equal(humanizeMessageContent({ type: 'text', content: '<at id="12"/> 你好' }), '@用户12 你好');
  assert.equal(hasMedia({ type: 'image', content: 'x' }), true);
  assert.equal(hasMedia({ type: 'text', content: '<img src="x"/>' }), true);
  assert.equal(hasMedia({ type: 'text', content: '普通消息' }), false);
});

test('<quote> 被提到 <markdown> 外面（否则会被平台当不安全标签清掉）', async () => {
  const { formatKukeMessage } = await import('../src/format.js');
  const out = formatKukeMessage('<quote id="1001"/> - 第一条\n- 第二条');
  assert.ok(out.startsWith('<quote id="1001"/>'), out);
  assert.match(out, /<markdown>/);
});

test('带图消息：URL 从 content / metadata 都能收集到', async () => {
  const { humanizeMessageContent } = await import('../src/format.js');
  assert.equal(
    humanizeMessageContent({ type: 'image', content: '<img src="https://cdn/x.png"/>' }),
    '[图片: https://cdn/x.png]'
  );
  assert.equal(
    humanizeMessageContent({ type: 'image', content: '', metadata: { image: { url: 'https://cdn/y.png' } } }),
    '[图片] https://cdn/y.png'
  );
});

test('语音有转写时直接把文字交给模型', async () => {
  const { humanizeMessageContent } = await import('../src/format.js');
  const s = humanizeMessageContent({ type: 'voice', content: '<audio src="https://cdn/a.webm"/>', voice_transcript: '今晚开黑吗' });
  assert.match(s, /\[语音\] 今晚开黑吗/);
  assert.doesNotMatch(s, /cdn\/a\.webm/);
  const noTr = humanizeMessageContent({ type: 'voice', content: '<audio src="https://cdn/a.webm"/>' });
  assert.match(noTr, /\[语音/);
});

test('出站清洗：去掉检索角标与"查了"开头，别的内容不动', async () => {
  const { cleanOutgoingText } = await import('../src/format.js');

  const raw = '查了，这图寓意其实就两层：\n\n1. 反讽"曼巴精神"，一辈子把事情做到极致【turn0search6】。配"慢工出烂活"的歪理【turn0search0】。\n\n再补一句【turn0search3】——图里被改成"欲速则一坨"。';
  const out = cleanOutgoingText(raw);
  assert.doesNotMatch(out, /turn0search/);
  assert.doesNotMatch(out, /^查了/);
  assert.match(out, /^这图寓意其实就两层/);
  assert.match(out, /反讽"曼巴精神"，一辈子把事情做到极致。/, '删角标后不该留空格给标点');
  assert.match(out, /再补一句——图里被改成"欲速则一坨"/);

  // 方括号/英文大小写/其它角标形态
  assert.equal(cleanOutgoingText('答案 [turn0search12] 是这样'), '答案 是这样');
  assert.equal(cleanOutgoingText('结果【citation:3】好'), '结果好');

  // 正常聊天不能被误伤
  const normal = '我刚查了资料，2026 年确实有这回事。';
  assert.equal(cleanOutgoingText(normal), normal);
  // 也得能处理空内容
  assert.equal(cleanOutgoingText('【turn0search1】'), '');
});

test('清洗回归：不能把"查了一下成员名单是空的"删成"一下…"', async () => {
  const { cleanOutgoingText } = await import('../src/format.js');
  const s = '查了一下成员名单是空的，这接口还没返回数据，等修好我再一个个叫。';
  assert.equal(cleanOutgoingText(s), s);
  // 但仍然要删掉"查了，"这种独立开头
  assert.equal(cleanOutgoingText('查了，这图有两层意思'), '这图有两层意思');
});

test('convertMarkdownTables：Kuke 不渲染表格 → 转纯文本行', async () => {
  const { convertMarkdownTables, cleanOutgoingText } = await import('../src/format.js');
  const md = [
    'CCW 信息如下：',
    '| 成员 | 昵称 | 粉丝 |',
    '|---|---|---|',
    '| 群主 | XiaoChen002Hao | 311 |',
    '| 成员 | 酷可mc | 38740 |',
  ].join('\n');
  const out = convertMarkdownTables(md);
  assert.ok(!out.includes('|---|'), '分隔行要删掉');
  assert.ok(out.includes('【成员｜昵称｜粉丝】'), '首行做标题');
  assert.ok(out.includes('群主｜XiaoChen002Hao｜311'));
  assert.ok(out.includes('成员｜酷可mc｜38740'));
  // cleanOutgoingText 整链路里也生效
  assert.ok(cleanOutgoingText(md).includes('XiaoChen002Hao｜311'));
  // 非表格文本不受影响
  assert.equal(convertMarkdownTables('普通|竖线|不算表格吗？\n第二行'), '普通|竖线|不算表格吗？\n第二行');
});
