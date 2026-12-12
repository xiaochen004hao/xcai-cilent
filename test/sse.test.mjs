import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE, aggregateFrames } from '../src/chatglm/sse.js';

const finishFrame = (id, full) => ({
  id,
  status: 'finish',
  parts: [{ id, status: 'finish', content: [{ type: 'text', text: full }] }],
});

test('聚合：重复的 finish 全文帧不会让回复翻倍', () => {
  const full = '我是智谱清言，基于GLM大模型开发。';
  const result = aggregateFrames([
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: '我是智谱' }] }] },
    finishFrame('h1', full),
    finishFrame('h1', full),
  ]);
  assert.equal(result.text, full);
});

test('聚合：finish 之后用 init 回显同一段全文不会翻倍', () => {
  const full = '你问我是什么模型。';
  const result = aggregateFrames([
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: full }] }] },
    finishFrame('h1', full),
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: full }] }] },
  ]);
  assert.equal(result.text, full);
});

test('聚合：不同 id 回显同一段内容自动去重', () => {
  const full = '这是一段足够长的回复内容用于去重判断。';
  const result = aggregateFrames([finishFrame('h1', full), finishFrame('h2', full)]);
  assert.equal(result.text, full);
  assert.equal(result.parts.length, 1);
});

test('聚合：finish 帧只有 text 时保留此前 think 增量', () => {
  const result = aggregateFrames([
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'think', text: '先想想' }] }] },
    finishFrame('h1', '答案'),
  ]);
  assert.equal(result.text, '答案');
  assert.equal(result.reasoning, '先想想');
});

test('聚合：正常 init 增量 + finish 全文取全文', () => {
  const result = aggregateFrames([
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: '你' }] }] },
    { status: 'init', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: '好' }] }] },
    finishFrame('h1', '你好！'),
  ]);
  assert.equal(result.text, '你好！');
});

test('聚合：保留首帧 conversation_id 与 history_id', () => {
  const frames = [
    { status: 'init', conversation_id: 'c-1', parts: [{ id: 'h1', status: 'init', content: [{ type: 'text', text: '嗨' }] }] },
    { id: 'h1', status: 'finish', conversation_id: 'c-1', parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: '嗨' }] }] },
  ];
  const result = aggregateFrames(frames);
  assert.equal(result.conversationId, 'c-1');
  assert.equal(result.historyId, 'h1');
  assert.equal(result.text, '嗨');
});

test('parseSSE 解析多行 data 帧', async () => {
  const text = ['data: {"status":"init","parts":[]}', '', 'data: {"status":"finish","parts":[]}', '', ''].join('\n');
  const frames = await parseSSE(text);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].status, 'init');
  assert.equal(frames[1].status, 'finish');
});

test('聚合：init 帧无 id、finish 帧才给 id 时不会重复', () => {
  const result = aggregateFrames([
    { status: 'init', parts: [{ status: 'init', content: [{ type: 'text', text: '我是' }] }] },
    { status: 'init', parts: [{ status: 'init', content: [{ type: 'text', text: '智谱清言' }] }] },
    { id: 'h1', status: 'finish', parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: '我是智谱清言' }] }] },
  ]);
  assert.equal(result.text, '我是智谱清言');
  assert.equal(result.parts.length, 1);
});

test('聚合：think 增量在 finish 帧只给 text 时保留，且不重复', () => {
  const result = aggregateFrames([
    { status: 'init', parts: [{ status: 'init', content: [{ type: 'think', text: '先判断' }] }] },
    { status: 'init', parts: [{ status: 'init', content: [{ type: 'think', text: '再回答' }] }] },
    { id: 'h1', status: 'finish', parts: [{ id: 'h1', status: 'finish', content: [{ type: 'text', text: '答案在这里。' }] }] },
  ]);
  assert.equal(result.text, '答案在这里。');
  assert.equal(result.reasoning, '先判断再回答');
});
