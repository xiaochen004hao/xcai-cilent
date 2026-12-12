#!/usr/bin/env node
/**
 * 联网搜索探针：确认 chatglm 的 assistant 接口到底吃不吃 `meta_data.is_networking`。
 *
 * 做法：同一问题分别在 is_networking=true / false 的**两个新会话**里问一次，
 * 对比回复里有没有实时信息、以及流式帧里有没有联网相关的字段/状态。
 * 不打印 token。
 *
 * 用法：
 *   node tools/probe-networking.mjs
 */
import { ChatGLMClient } from '../src/chatglm/client.js';
import { loadConfig } from '../src/config.js';

const cfg = loadConfig();
if (!cfg.chatglmRefreshToken) {
  console.error('缺少 CHATGLM_REFRESH_TOKEN（写在 .env 里或设为环境变量）');
  process.exit(1);
}

const QUESTION = '请查一下今天（2026年12月12日）有哪些科技新闻，给 2 条，每条附上来源链接。';

const client = new ChatGLMClient({
  refreshToken: cfg.chatglmRefreshToken,
  model: cfg.model,
  thinking: 'fast',
  autoSave: false,
});
await client.init();

/** 在帧里找联网痕迹 */
function inspectFrames(frames) {
  const raw = JSON.stringify(frames);
  const keys = new Set();
  for (const f of frames) {
    for (const p of (f?.parts || [])) {
      keys.add(`part.status=${p.status}`);
      for (const c of (p?.content || [])) keys.add(`content.type=${c?.type}`);
      for (const k of Object.keys(p || {})) keys.add(`part.${k}`);
    }
    for (const k of Object.keys(f || {})) keys.add(`frame.${k}`);
  }
  const keywords = ['search', 'web_search', 'tool', 'reference', 'sources', 'citation', 'browse', 'networking'];
  const hits = keywords.filter((kw) => raw.toLowerCase().includes(kw));
  return { keys: [...keys].sort(), hits, frameCount: frames.length };
}

async function run(label, isNetworking) {
  const conv = client.createConversation({ model: cfg.model, thinking: 'fast' });
  const frames = [];
  const started = Date.now();
  let result;
  try {
    result = await conv.send(QUESTION, {
      isNetworking,
      onFrame: (f) => frames.push(f),
    });
  } catch (e) {
    console.log(`\n=== ${label} (is_networking=${isNetworking}) ===`);
    console.log('调用失败:', e.message);
    return null;
  }
  const info = inspectFrames(frames);
  console.log(`\n=== ${label} (is_networking=${isNetworking}) ===`);
  console.log('耗时:', Math.round((Date.now() - started) / 1000) + 's', '| 帧数:', info.frameCount);
  console.log('回复:\n' + String(result.text || '').slice(0, 600));
  console.log('帧内关键词命中:', info.hits.length ? info.hits.join(', ') : '（无）');
  console.log('帧结构:', info.keys.slice(0, 24).join(' '));
  const hasLink = /https?:\/\//.test(result.text || '');
  const hasRealDate = /2026[-年]?12[-月]?12/.test(result.text || '');
  console.log('回复含链接:', hasLink, '| 含今天日期:', hasRealDate);
  return { text: result.text || '', hasLink, hasRealDate, hits: info.hits };
}

const on = await run('A 联网开启', true);
const off = await run('B 联网关闭', false);

console.log('\n=== 结论 ===');
if (!on) {
  console.log('A 失败，无法判断。');
} else if (on.hits.length && !off?.hits?.length) {
  console.log(`✅ is_networking 生效：开启时流里出现联网字段（${on.hits.join(', ')}），关闭时没有。`);
} else if (on.hasLink && !off?.hasLink) {
  console.log('⚠️ 开启时回复带链接、关闭时不带 → 大概率生效（但帧里没有显式联网字段）。');
} else if (on.text === off?.text) {
  console.log('❌ 两次回复几乎一致 → is_networking 很可能被这个接口忽略了。');
} else {
  console.log('❓ 差异不明显，需要看上面的具体回复判断（可能会编造新闻，注意来源链接是否真实可打开）。');
}
