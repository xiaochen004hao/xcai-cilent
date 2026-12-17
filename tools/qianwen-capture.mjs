#!/usr/bin/env node
/** 用真实凭证向千问发几条测试消息，把原始 SSE 完整落盘，用于分析思考流/正文流交错结构 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const session = JSON.parse(readFileSync(new URL('../.state/qianwen-session.json', import.meta.url), 'utf8'));
const outDir = new URL('../../research/qianwen-captures/', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
mkdirSync(outDir, { recursive: true });

const prompts = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [
      '用一句话回答：9.11 和 9.8 谁大？先想清楚再答。',
      '群友说：给我点个赞。你要么调用 :[>react 工具要么回复一句话，不要超过20个字。',
    ];

const base = 'https://chat2.qianwen.com';
const q = new URLSearchParams({
  biz_id: 'ai_qwen', fe_version: '1.0.0', chat_client: 'h5', device: 'pc', fr: 'pc', pr: 'qwen',
  ut: session.deviceId, la: 'zh-CN', tz: 'Asia/Shanghai',
}).toString();

const sid = randomUUID();
let parentReqId = '';
for (let i = 0; i < prompts.length; i++) {
  const reqId = randomUUID().replace(/-/g, '');
  const body = {
    req_id: reqId,
    parent_req_id: i === 0 ? '0' : parentReqId,
    messages: [{ mime_type: 'text/plain', content: prompts[i], meta_data: { ori_query: prompts[i] }, status: 'complete' }],
    scene: 'chat', sub_scene: '',
    scene_param: i === 0 ? 'first_turn' : 'continue_chat',
    session_id: sid,
    group_id: 'df34e49afa234454a6a0b683d80fc53b',
    biz_id: 'ai_qwen', model: 'tongyi-qwen38-flash-model', from: 'default',
    protocol_version: 'v2', messages_merge: false, chat_client: 'h5', deep_search: '0',
    temporary: false, params_extra: { supports_cowork: 'true' }, chat_mode: 'quick', is_nu: '0', bucket: {},
  };
  const res = await fetch(`${base}/api/v2/chat?${q}`, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
      cookie: session.cookie, origin: base.replace('chat2', 'www'), referer: 'https://www.qianwen.com/',
      accept: 'text/event-stream', 'content-type': 'application/json',
      'X-Platform': 'pc_tongyi', 'X-XSRF-TOKEN': session.xsrfToken,
      'x-user-id': session.userId, 'X-DeviceId': session.deviceId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  const file = path.join(outDir, `capture-${Date.now()}-r${i + 1}.sse.txt`);
  writeFileSync(file, raw, 'utf8');
  console.log(`[${i + 1}] HTTP ${res.status} ${ct} · ${raw.length} bytes → ${file}`);
  if (!ct.includes('event-stream')) { console.log('  非流式响应，停止'); console.log(raw.slice(0, 300)); break; }
  parentReqId = reqId;
  // 简要摘要：multi_load 消息数
  const frames = raw.split('\n').filter((l) => l.startsWith('data:'));
  let n = 0;
  for (const l of frames) {
    try {
      const o = JSON.parse(l.slice(5));
      for (const m of o?.data?.messages || []) {
        if (String(m.mime_type || '').startsWith('multi_load/')) n++;
      }
    } catch {}
  }
  console.log(`  multi_load 帧数: ${n}`);
}
