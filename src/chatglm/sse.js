import { StreamError } from './errors.js';
import { safeJsonParse } from './utils.js';

/**
 * 解析 SSE 文本流为帧对象数组。
 * 每帧形如 `data: {json}`，帧之间用空行分隔；chatglm 流无 [DONE] 标记。
 *
 * @param {AsyncIterable<string>|ReadableStream<Uint8Array>|string} source
 */
export async function parseSSE(source) {
  let lines;

  if (typeof source === 'string') {
    lines = source.split(/\r?\n/);
  } else if (source && typeof source.getReader === 'function') {
    lines = [];
    const reader = source.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop();
      lines.push(...parts);
    }
    buffer += decoder.decode();
    if (buffer) lines.push(buffer);
  } else if (source && typeof source[Symbol.asyncIterator] === 'function') {
    lines = [];
    for await (const chunk of source) lines.push(String(chunk));
    // 异步迭代器按 chunk 交付，需要再按行切分
    lines = lines.flatMap((c) => c.split(/\r?\n/));
  } else {
    throw new TypeError('parseSSE 只接受 string / ReadableStream / AsyncIterable');
  }

  const frames = [];
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (!payload.trim()) return;
    if (payload.trim() === '[DONE]') {
      frames.push({ done: true });
      return;
    }
    const obj = safeJsonParse(payload);
    frames.push(obj === null ? { raw: payload } : obj);
  };

  for (const line of lines) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    // 忽略 event: / id: / retry: 等其它字段
  }
  flush();
  return frames;
}

/**
 * 聚合 SSE 帧。
 *
 * 语义（实证）：
 *  - parts[].status === 'init'   → 增量 delta
 *  - parts[].status === 'finish' → 该段完整全文（覆盖此前累积）
 *  - parts[].content[].type ∈ text | think | tool_calls | tool_result | image
 *  - 顶层 status === 'finish' 为正常收尾；'error' 为错误收尾
 *
 * 返回：
 *  {
 *    text,           // 最终正文（拼接所有 text 段）
 *    reasoning,      // 思考过程（拼接所有 think 段）
 *    conversationId, // 首帧回传（新对话时）
 *    historyId,      // == parts[].id
 *    parts,          // 原始段数组
 *    rawFrames
 *  }
 */
/**
 * 合并同一个 part 同一 type 的文本。必须幂等——实测服务端会把同一段全文回显多次
 * （重复的 finish 帧、或用一个不同的 id 再发一遍），直接累加会导致回复整段翻倍。
 *
 * @param {string} current  已累积的文本
 * @param {string} incoming 本帧该 type 的文本
 * @param {boolean} isFull  本帧是否为 finish（finish 的 content 是该 type 的完整全文）
 * @param {boolean} locked  该 type 是否已收到过 finish
 */
function mergeText(current, incoming, isFull, locked) {
  if (!incoming) return current;
  if (incoming === current) return current; // 完全重复：重复的 finish 帧 / 全文回显
  if (isFull) {
    if (!current) return incoming;
    // 全文增长（多次 finish 逐步补齐）→ 采纳更完整的一份
    if (incoming.length > current.length && incoming.startsWith(current)) return incoming;
    // 新值更短且已被当前包含 → 保留当前
    if (current.length > incoming.length && current.includes(incoming)) return current;
    return incoming; // 权威全文，覆盖此前的增量
  }
  if (locked) {
    // 收尾后又来的增量：长片段且已被包含视为回显忽略，否则认为是续写
    if (incoming.length >= 8 && current.includes(incoming)) return current;
    return current + incoming;
  }
  return current + incoming; // 正常 init 增量
}

export function aggregateFrames(frames) {
  const partsMap = new Map(); // key: part.id || logic_id || `idx-N`
  const indexToKey = new Map(); // 同一个下标位置上出现过的 part key（服务端可能先不给 id、后给 id）
  let conversationId = '';
  let historyId = '';
  let finalStatus = 'init';
  let error = null;
  let model = '';

  const newPart = (id) => ({
    id,
    status: 'init',
    acc: { text: '', think: '' },
    locked: { text: false, think: false },
    content: [],
  });

  /** 把旧 key 的累积迁移到新 key（服务端中途才给出 part id 时） */
  const migrate = (fromKey, toKey) => {
    const from = partsMap.get(fromKey);
    if (!from) return partsMap.get(toKey) || newPart(toKey);
    const to = partsMap.get(toKey) || newPart(toKey);
    for (const type of ['text', 'think']) {
      if (!from.acc[type]) continue;
      to.acc[type] = mergeText(to.acc[type], from.acc[type], true, to.locked[type]);
      if (from.acc[type]) to.locked[type] = true;
    }
    to.content = [...from.content, ...to.content];
    to.status = to.status === 'init' ? from.status : to.status;
    partsMap.delete(fromKey);
    partsMap.set(toKey, to);
    return to;
  };

  for (const frame of frames) {
    if (!frame || frame.done) continue;

    if (frame.conversation_id) conversationId = frame.conversation_id;
    if (frame.id && frame.conversation_id) historyId = frame.id;
    if (frame.status) finalStatus = frame.status;
    if (frame.error) {
      error = frame.error;
      finalStatus = 'error';
    }

    const parts = Array.isArray(frame.parts) ? frame.parts : [];
    parts.forEach((part, idx) => {
      // 同一个下标位置必须是同一个逻辑段：服务端可能首帧不给 id、后续才给。
      // 若不按 idx 对齐，增量与全文会落到两个 key 上，拼起来就是重复回复。
      let key = part.id || part.logic_id;
      if (key) {
        const prevKeyForIdx = indexToKey.get(idx);
        if (prevKeyForIdx && prevKeyForIdx !== key) migrate(prevKeyForIdx, key);
      } else {
        key = indexToKey.get(idx) || `idx-${idx}`;
      }
      indexToKey.set(idx, key);

      let prev = partsMap.get(key);
      if (!prev) {
        prev = newPart(key);
        partsMap.set(key, prev);
      }
      prev.status = part.status || prev.status;
      if (part.model) model = part.model;
      if (part.id) historyId = part.id;

      const contents = Array.isArray(part.content) ? part.content : [];
      const isFinish = part.status === 'finish';

      // 同一帧里可能有多块同 type 的 content，先按 type 汇总成本帧文本
      const chunkByType = new Map();
      for (const c of contents) {
        const type = c?.type || 'text';
        chunkByType.set(type, (chunkByType.get(type) || '') + (c.text || c.content || ''));
      }

      for (const [type, chunk] of chunkByType) {
        if (type !== 'text' && type !== 'think') continue;
        prev.acc[type] = mergeText(prev.acc[type], chunk, isFinish, prev.locked[type]);
        if (isFinish && chunk) prev.locked[type] = true;
      }

      // finish 帧的 content 是该 type 的全文，替换此前增量块，避免内容数组里重复
      if (isFinish) {
        for (const type of chunkByType.keys()) {
          prev.content = prev.content.filter((x) => (x?.type || 'text') !== type);
        }
      }
      prev.content.push(...contents);
    });
  }

  const parts = [];
  for (const p of partsMap.values()) {
    const item = { id: p.id, status: p.status, text: p.acc.text, reasoning: p.acc.think, content: p.content };
    // 服务端偶尔用另一个 id 回显同一段内容 → 去掉内容完全相同的重复段
    const dup = item.text.length >= 10 && parts.some((q) => q.text === item.text && q.reasoning === item.reasoning);
    if (!dup) parts.push(item);
  }

  if (finalStatus === 'error') {
    const err = error || {};
    throw new StreamError(err.err_msg || err.message || '模型流式返回错误', {
      code: err.error_code,
      response: JSON.stringify(error),
    });
  }

  return {
    text: parts.map((p) => p.text).join(''),
    reasoning: parts.map((p) => p.reasoning).join(''),
    conversationId,
    historyId,
    model,
    parts,
    rawFrames: frames,
    status: finalStatus,
  };
}

/**
 * 边读边回调的消费器（实时打印 delta）。
 * @param {ReadableStream} body
 * @param {object} hooks { onText(delta), onReasoning(delta), onFrame(frame) }
 */
export async function consumeStream(body, hooks = {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const frames = [];

  const handleLine = (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).replace(/^ /, '');
    if (!payload.trim()) return;
    const frame = safeJsonParse(payload, { raw: payload });
    frames.push(frame);
    hooks.onFrame?.(frame);

    const parts = Array.isArray(frame?.parts) ? frame.parts : [];
    for (const part of parts) {
      if (part.status !== 'init') continue; // 只对增量触发 delta 回调
      for (const c of Array.isArray(part.content) ? part.content : []) {
        const t = c?.text || c?.content || '';
        if (!t) continue;
        if (c.type === 'text') hooks.onText?.(t);
        else if (c.type === 'think') hooks.onReasoning?.(t);
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) handleLine(line);
  }
  buffer += decoder.decode();
  if (buffer) handleLine(buffer);

  return aggregateFrames(frames);
}
