// 千问国内版（www.qianwen.com → chat2.qianwen.com）网页对话代理
import test from 'node:test';
import assert from 'node:assert/strict';
import { QianwenWebClient, parseQianwenSse, qianwenModelLabel, expandQianwenMedia } from '../src/qianwen-web.js';
import { QianwenBackend, normalizeMainProvider, createBackend } from '../src/ai.js';

const enc = (s) => new TextEncoder().encode(s);
function sse(lines) {
  return new Response(lines.map((l) => (typeof l === 'string' ? l : `data:${JSON.stringify(l)}`)).join('\n') + '\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream;charset=UTF-8' },
  });
}
const msg = (mt, status, content = '') => ({ error_msg: '', data: { messages: [{ mime_type: mt, status, action: '', content }] } });
const baseCookie = 'tongyi_sso_ticket=TICKET; b-user-id=did-1234; cna=x; XSRF-TOKEN=xsrf-1';
function mkClient(fetchImpl, extra = {}) {
  return new QianwenWebClient({
    cookie: baseCookie, xsrfToken: 'xsrf-1', userId: '1750516811960311128', deviceId: 'did-1234',
    groupId: 'df34e49afa234454a6a0b683d80fc53b', model: 'Qwen', fetchImpl, log: () => {}, ...extra,
  });
}

test('parseQianwenSse：content 是累计快照，取最终完整正文；重复快照不重复拼接', () => {
  const out = parseQianwenSse([
    'data:{"data":{"messages":[{"mime_type":"signal/post","meta_data":{}}]}}',
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","content":"杭州"}]}}',
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","content":"杭州西湖是"}]}}',
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","content":"杭州西湖是"}]}}',
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","status":"complete","content":"杭州西湖是中国著名的景区。"}]}}',
    'data:{"data":{"messages":[{"mime_type":"survey/card","content":""}]}}',
  ].join('\n'));
  assert.equal(out.text, '杭州西湖是中国著名的景区。');
});

test('QianwenWebClient.chat：首轮带 Cookie/XSRF/用户/设备头，scene_param=first_turn、parent_req_id=0', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return sse([msg('multi_load/iframe', 'processing', '国内'), msg('multi_load/iframe', 'complete', '国内千问通')]);
  };
  const c = mkClient(fetchImpl);
  assert.equal(c.available, true);
  const res = await c.chat({ sessionId: 'sid-1', prompt: '只回复四个字' });
  assert.equal(res.text, '国内千问通');
  assert.equal(res.sessionId, 'sid-1');
  assert.match(res.reqId, /^[0-9a-f]{32}$/);

  const u = new URL(captured.url);
  assert.equal(u.origin + u.pathname, 'https://chat2.qianwen.com/api/v2/chat');
  assert.equal(u.searchParams.get('biz_id'), 'ai_qwen');
  assert.equal(u.searchParams.get('ut'), 'did-1234');
  assert.equal(captured.init.headers.cookie.includes('tongyi_sso_ticket=TICKET'), true);
  assert.equal(captured.init.headers['X-XSRF-TOKEN'], 'xsrf-1');
  assert.equal(captured.init.headers['x-user-id'], '1750516811960311128');
  assert.equal(captured.init.headers['X-DeviceId'], 'did-1234');
  assert.equal(captured.init.headers['X-Platform'], 'pc_tongyi');

  const body = captured.body;
  assert.equal(body.req_id, res.reqId);
  assert.equal(body.parent_req_id, '0');
  assert.equal(body.scene_param, 'first_turn');
  assert.equal(body.session_id, 'sid-1');
  assert.equal(body.model, 'Qwen');
  assert.equal(body.group_id, 'df34e49afa234454a6a0b683d80fc53b', '新建对话要放进 XCAI 分组');
  assert.equal(body.chat_mode, 'quick');
  assert.equal(body.deep_search, '0');
  assert.equal(body.temporary, false);
  assert.equal(body.messages[0].mime_type, 'text/plain');
  assert.equal(body.messages[0].content, '只回复四个字');
});

test('QianwenWebClient.chat：续问带 parent_req_id=上一轮 req_id + continue_chat', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return sse([msg('multi_load/iframe', 'complete', 'OK')]);
  };
  const c = mkClient(fetchImpl);
  const r1 = await c.chat({ sessionId: 'sid-2', prompt: '记住暗号是蓝莓' });
  const r2 = await c.chat({ sessionId: 'sid-2', prompt: '暗号是什么', parentReqId: r1.reqId, continueChat: true });
  assert.equal(r2.text, 'OK');
  assert.equal(calls[1].scene_param, 'continue_chat');
  assert.equal(calls[1].parent_req_id, r1.reqId);
  assert.notEqual(calls[1].req_id, calls[0].req_id);
  assert.equal(calls[1].session_id, 'sid-2');
});

test('parseQianwenSse + expandQianwenMedia：图片瀑布流占位符 → Markdown 图片，缺卡片占位符剔除', () => {
  const raw = [
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","status":"complete","content":"找到这些：\\n1. 橘猫：[(image_waterfall_1)]\\n2. 没图：[(image_waterfall_9)]","meta_data":{"multi_load":[{"type":"image_waterfall","source_seq":"image_waterfall_1","content":{"list":[{"image_url":"https://kkimgs.yisou.com/a.jpg","title":"超可爱的橘猫","image_width":"966","image_height":"1280"}]}}]}}]}}',
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.match(out.text, /\[\(image_waterfall_1\)\]/);
  assert.equal(out.media.image_waterfall_1.length, 1);
  assert.equal(out.media.image_waterfall_1[0].url, 'https://kkimgs.yisou.com/a.jpg');
  assert.equal(out.media.image_waterfall_1[0].title, '超可爱的橘猫');
  const expanded = expandQianwenMedia(out.text, out.media);
  assert.equal(expanded, '找到这些：\n1. 橘猫：![超可爱的橘猫](https://kkimgs.yisou.com/a.jpg)\n2. 没图：');
  // 无媒体数据时占位符不能漏到群里
  assert.equal(expandQianwenMedia('看这个 [(image_waterfall_3)] 图', {}), '看这个  图');
  // 其它卡片类型（image_text_list 等）同样处理
  assert.equal(
    expandQianwenMedia('她穿古风衣裙 [(image_text_list_1)]', { image_text_list_1: [{ url: 'https://kkimgs.yisou.com/g.jpg', title: '古风二创' }] }),
    '她穿古风衣裙 ![古风二创](https://kkimgs.yisou.com/g.jpg)',
  );
  assert.equal(expandQianwenMedia('看图 [(image_text_list_2)]', {}), '看图');
});

test('parseQianwenSse：过滤 multimodal_chat_think 思考卡片占位符，只留正文', () => {
  const raw = [
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","status":"processing","content":"[(multimodal_chat_think_1)]我会先","meta_data":{"multi_load":[{"type":"multimodal_chat_think","source_seq":"multimodal_chat_think_1","content":{"think_content":"用户要求我分析一张图片，但我没有看到任何图片标记…","title":"深入理解用户需求","status":"processing"}}]}}]}}',
    'data:{"data":{"messages":[{"mime_type":"multi_load/iframe","status":"complete","content":"[(multimodal_chat_think_1)]我会先理解你的目标。收到图了。","meta_data":{"multi_load":[{"type":"multimodal_chat_think","source_seq":"multimodal_chat_think_1","content":{"think_content":"分析图片内容…","title":"已完成分析","status":"complete"}}]}}]}}',
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '我会先理解你的目标。收到图了。');
  assert.equal(out.text.includes('multimodal_chat_think'), false);
  assert.equal(out.text.includes('用户要求我分析'), false);
  assert.equal(expandQianwenMedia('[(multimodal_chat_think_1)]在的', {}), '在的');
});

test('QianwenWebClient.chat：图片走真实网页端 image/url 卡片结构（无 mime_type、带宽高/大小/双 url）', async () => {
  let body;
  const fetchImpl = async (url, init) => { body = JSON.parse(init.body); return sse([msg('multi_load/iframe', 'complete', '蓝色')]); };
  const c = mkClient(fetchImpl);
  const res = await c.chat({
    sessionId: 'sid-img', prompt: '这张图是什么颜色？',
    images: [{ buffer: Buffer.from([1, 2, 3, 4]), mime: 'image/png', name: 'photo.png' }],
  });
  assert.equal(res.text, '蓝色');
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].mime_type, 'image/url');
  assert.equal(body.messages[0].content, '');
  const ri = body.messages[0].meta_data.resource_infos[0];
  assert.equal(ri.file_name, 'photo.png');
  assert.equal(ri.file_format, 'PNG');
  assert.equal(ri.file_size, '4');
  assert.equal(ri.url, `data:image/png;base64,${Buffer.from([1, 2, 3, 4]).toString('base64')}`);
  assert.equal(ri.material_download_cdn_url, ri.url);
  assert.match(ri.id, /^[0-9a-f]{32}$/);
  assert.equal('mime_type' in ri, false, 'resource_infos 里不能带 mime_type');
  assert.equal(typeof ri.width, 'number');
  assert.equal(typeof ri.height, 'number');
  assert.equal(body.messages[1].mime_type, 'text/plain');
  assert.equal(body.messages[1].content, '这张图是什么颜色？');

  // 有公网 url 时优先用直链（不内联 base64），并带上显式宽高
  await c.chat({
    sessionId: 'sid-img2', prompt: '?',
    images: [{ buffer: Buffer.from([1, 2, 3, 4]), mime: 'image/jpeg', name: 'cat.jpg', url: 'https://kukechat.example/cat.jpg', width: 640, height: 480 }],
  });
  const ri2 = body.messages[0].meta_data.resource_infos[0];
  assert.equal(ri2.url, 'https://kukechat.example/cat.jpg');
  assert.equal(ri2.material_download_cdn_url, ri2.url);
  assert.equal(ri2.width, 640);
  assert.equal(ri2.height, 480);
  assert.equal(ri2.file_format, 'JPG');
});

test('QianwenBackend.ask：图片透传给客户端，不再追加“看不到图”提示', async () => {
  const calls = [];
  const mockClient = {
    available: true,
    async chat(opts) { calls.push(opts); return { text: '蓝色', reqId: 'req-img', sessionId: opts.sessionId }; },
  };
  const backend = createBackend({ mainProvider: 'qianwen-web', qianwenClient: mockClient, qianwenModel: 'Qwen', thinking: 'fast' }, () => {});
  await backend.initialize('你是群聊机器人');
  const images = [{ buffer: Buffer.from([1, 2, 3]), mime: 'image/png', name: 'a.png' }];
  const answer = await backend.ask('看图', { images });
  assert.equal(answer, '蓝色');
  assert.equal(calls[0].images.length, 1);
  assert.equal(calls[0].images[0].name, 'a.png');
  assert.equal(calls[0].prompt.includes('看不到图片'), false);
});

test('QianwenBackend.ask：把客户端返回的图片瀑布流占位符展开成 Markdown 图片', async () => {
  const mockClient = {
    available: true,
    async chat() {
      return {
        text: '橘猫：[(image_waterfall_1)]',
        reqId: 'req-wf',
        media: { image_waterfall_1: [{ url: 'https://kkimgs.yisou.com/cat.jpg', title: '橘猫' }] },
      };
    },
  };
  const backend = createBackend({ mainProvider: 'qianwen-web', qianwenClient: mockClient, qianwenModel: 'Qwen', thinking: 'fast' }, () => {});
  await backend.initialize('你是群聊机器人');
  const answer = await backend.ask('找橘猫图');
  assert.equal(answer, '橘猫：![橘猫](https://kkimgs.yisou.com/cat.jpg)');
});

test('QianwenBackend.setThinking：只记录档位供切回 GLM 生效，不改变千问请求内容', async () => {
  const calls = [];
  const mockClient = {
    available: true,
    async chat(opts) { calls.push(opts); return { text: '好', reqId: `req-${calls.length}`, sessionId: opts.sessionId }; },
  };
  const backend = createBackend({ mainProvider: 'qianwen-web', qianwenClient: mockClient, qianwenModel: 'Qwen', thinking: 'deep' }, () => {});
  await backend.initialize('你是群聊机器人');
  await backend.ask('先打个招呼');
  assert.equal(backend.setThinking('fast'), 'fast');
  assert.equal(backend.thinking, 'fast', '档位要记下来（state/groupSettings 保存，切 GLM 生效）');
  await backend.ask('在吗');
  assert.equal(backend.setThinking('max'), 'max');
  await backend.ask('在吗');
  assert.equal(calls[1].prompt, calls[2].prompt, '千问请求内容不随档位变化');
  assert.equal(/思考强度\s*(fast|deep|max)/.test(calls[2].prompt), false);
  assert.match(calls[2].prompt, /思考强度 默认/);
});

test('QianwenWebClient.chat：HTTP 403 EX013 / 非流响应抛可读错误', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ status: 1, code: 'EX013', msg: '参数出错:session_id' }), {
    status: 403, headers: { 'Content-Type': 'application/json' },
  });
  const c = mkClient(fetchImpl);
  await assert.rejects(() => c.chat({ sessionId: 's', prompt: 'hi' }), (e) => {
    assert.match(e.message, /HTTP 403/);
    assert.match(e.message, /EX013/);
    assert.equal(e.status, 403);
    return true;
  });
  const empty = mkClient(async () => sse([msg('bar/progress', 'complete', '')]));
  await assert.rejects(() => empty.chat({ sessionId: 's', prompt: 'hi' }), /没有返回正文/);
  const missing = new QianwenWebClient({ cookie: '', log: () => {} });
  assert.equal(missing.available, false);
  await assert.rejects(() => missing.chat({ prompt: 'hi' }), /缺少凭证/);
});

test('createBackend/normalizeMainProvider：支持 qianwen-web，QianwenBackend 多轮续接与状态字段', async () => {
  assert.equal(normalizeMainProvider('qianwen-web'), 'qianwen-web');
  assert.equal(normalizeMainProvider('qianwen'), 'qianwen-web');
  assert.equal(normalizeMainProvider('qwen-web'), 'qianwen-web', '旧别名兼容映射到千问国内版');
  assert.equal(normalizeMainProvider('tongyi'), 'qianwen-web');
  assert.equal(qianwenModelLabel('tongyi-qwen38-flash-model'), 'Qwen3.8-Flash');
  assert.equal(qianwenModelLabel('Qwen'), 'Qwen-快速');
  assert.equal(qianwenModelLabel(undefined), 'Qwen3.8-Flash');
  assert.equal(normalizeMainProvider('chatglm'), 'chatglm');

  const calls = [];
  const mockClient = {
    available: true,
    async chat(opts) {
      calls.push(opts);
      return { text: calls.length === 1 ? '好的' : '蓝莓', reqId: `req-${calls.length}`, sessionId: opts.sessionId };
    },
  };
  const backend = createBackend({ mainProvider: 'qianwen-web', qianwenClient: mockClient, qianwenModel: 'Qwen', thinking: 'fast' }, () => {});
  assert.equal(backend instanceof QianwenBackend, true);
  assert.equal(backend.provider, 'qianwen-web');
  await backend.initialize('你是群聊机器人');
  const a1 = await backend.ask('记住暗号是蓝莓');
  assert.equal(a1, '好的');
  assert.match(backend.conversationId, /^[0-9a-f-]{36}$/);
  assert.equal(backend.parentId, 'req-1');
  assert.equal(calls[0].continueChat, false);
  assert.equal(calls[0].parentReqId, '');
  assert.match(calls[0].prompt, /你是群聊机器人/);

  const a2 = await backend.ask('暗号是什么？');
  assert.equal(a2, '蓝莓');
  assert.equal(calls[1].continueChat, true);
  assert.equal(calls[1].parentReqId, 'req-1');
  assert.equal(calls[1].sessionId, backend.conversationId);
  assert.equal(backend.parentId, 'req-2');

  backend.reset();
  assert.equal(backend.conversationId, '');
  assert.equal(backend.parentId, '');
});

test('parseQianwenSse：模型中途重写（非前缀快照）→ 取最终版本，不拼接旧半截话', () => {
  const line = (content) => 'data:' + JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/iframe', status: 'processing', content }] } });
  const raw = [
    line('在呢，刚才是我发癫了，你有事直说。'),
    line('在呢，刚才是我话痨了，AI娘那堆考据说个没完。'),
    'data:' + JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/iframe', status: 'complete', content: '在呢，刚才是我话痨了。你有事直说。' }] } }),
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '在呢，刚才是我话痨了。你有事直说。', '重写快照要覆盖，不能把旧版本粘出来');
  assert.equal(out.text.split('在呢').length - 1, 1);
});

test('parseQianwenSse：思考段整体作为一条流出现在正文前 → 只留正文；只有思考段 → 无正文', () => {
  const thinkText = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。';
  const thinkMsg = (content, status = 'complete') => 'data:' + JSON.stringify({
    data: { messages: [{
      mime_type: 'multi_load/iframe', status, content,
      meta_data: { multi_load: [{ type: 'multimodal_chat_think', source_seq: 'multimodal_chat_think_1', content: { think_content: thinkText, status } }] },
    }] },
  });
  const both = [thinkMsg(thinkText), thinkMsg('核对完了，三处要修，骨架没问题。')].join('\n');
  const out = parseQianwenSse(both);
  assert.equal(out.text, '核对完了，三处要修，骨架没问题。', '思考段被正文流覆盖，不发群');

  assert.equal(parseQianwenSse(thinkMsg(thinkText)).text, '', '只有思考段时视为无正文（沉默），不能把思考发群');
});

test('parseQianwenSse：思考文本内联在正文流里时按 think_content 原文剥离', () => {
  const think = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const raw = 'data:' + JSON.stringify({
    data: { messages: [{
      mime_type: 'multi_load/iframe', status: 'complete', content: think + '核对完了，三处要修。',
      meta_data: { multi_load: [{ type: 'multimodal_chat_think', source_seq: 'multimodal_chat_think_1', content: { think_content: think, status: 'complete' } }] },
    }] },
  });
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '核对完了，三处要修。');
  assert.equal(out.text.includes('我会先理解'), false);
});

test('parseQianwenSse：正文重写后占位符与媒体卡片仍按最终快照展开', () => {
  const mk = (content, url, title) => 'data:' + JSON.stringify({
    data: { messages: [{
      mime_type: 'multi_load/iframe', status: 'complete', content,
      meta_data: { multi_load: [{ type: 'image_waterfall', source_seq: 'image_waterfall_1', content: { list: [{ image_url: url, title }] } }] },
    }] },
  });
  const raw = [
    mk('先答：[(image_waterfall_1)]', 'https://kkimgs.yisou.com/old.jpg', '旧图'),
    mk('最终：[(image_waterfall_1)]', 'https://kkimgs.yisou.com/new.jpg', '新图'),
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '最终：[(image_waterfall_1)]');
  assert.equal(out.media.image_waterfall_1[0].url, 'https://kkimgs.yisou.com/new.jpg');
  assert.equal(expandQianwenMedia(out.text, out.media), '最终：![新图](https://kkimgs.yisou.com/new.jpg)');
});

test('parseQianwenSse：思考气泡与正文气泡交错推送（思考段在正文后补帧）→ 仍取正文', () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const frame = (content, meta) => 'data:' + JSON.stringify({
    data: { messages: [{
      mime_type: 'multi_load/iframe', status: 'processing', content,
      ...(meta ? { meta_data: { multi_load: [{ type: 'multimodal_chat_think', source_seq: 'multimodal_chat_think_1', content: { think_content: meta, status: 'complete' } }] } } : {}),
    }] },
  });
  const raw = [
    frame(intro, intro),                          // 思考气泡开始
    frame('行，给你点了👍'),                       // 正文气泡（新流）
    frame('行，给你点了👍 不过下次直接说事儿。'),   // 正文增长
    frame(intro),                                 // 思考气泡在正文完成后又补一帧（交错）
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '行，给你点了👍 不过下次直接说事儿。', '最后一条流落在思考气泡上也不能把引导语当正文');
});

test('parseQianwenSse：思考引导语无元数据且晚到 → 按计划模板兜底丢弃，只发正文', () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const line = (content) => 'data:' + JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/iframe', status: 'complete', content }] } });
  const raw = [line('行，给你点了👍'), line(intro)].join('\n');
  assert.equal(parseQianwenSse(raw).text, '行，给你点了👍');
  assert.equal(parseQianwenSse(line(intro)).text, '', '只有引导语 → 沉默，不发群');
});

test('parseQianwenSse：正文开头粘着计划引导语（无元数据）→ 切掉模板前缀', () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const line = (content) => 'data:' + JSON.stringify({ data: { messages: [{ mime_type: 'multi_load/iframe', status: 'complete', content }] } });
  const out = parseQianwenSse(line(intro + '已点赞，下条记得说事。'));
  assert.equal(out.text, '已点赞，下条记得说事。');
});

test('parseQianwenSse：异步轮次（断线信号 + lifecycle_end final_answer）→ 直接取干净答案', () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const raw = [
    'data:' + JSON.stringify({
      error_msg: 'success',
      data: { messages: [{ mime_type: 'multi_load/iframe', status: 'processing', content: intro }] },
      communication: { disconnection_signal: 1, is_async_card: '1' },
    }),
    'data:' + JSON.stringify({
      error_msg: 'success',
      data: { messages: [{ mime_type: 'claw/lifecycle_end', status: 'complete', content: '', meta_data: { final_answer: '\n那链接本来就是404，下载不下来，跟我点几次没关系。' } }] },
      communication: { disconnection_signal: 1, run_id: 'r1' },
    }),
  ].join('\n');
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '那链接本来就是404，下载不下来，跟我点几次没关系。');
  assert.equal(out.disconnected, true);
});

test('parseQianwenSse：异步气泡 content 里的 [(turn_1)] 占位符会被剥掉', () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const raw = 'data:' + JSON.stringify({
    data: { messages: [{ mime_type: 'multi_load/iframe', status: 'complete', content: intro + '\n[(turn_1)]\n\n那链接本来就是404。' }] },
    communication: { disconnection_signal: 1 },
  });
  const out = parseQianwenSse(raw);
  assert.equal(out.text, '那链接本来就是404。');
});

test('QianwenWebClient.chat：异步轮次自动改打 /api/v1/chat/snap 轮询拿完整结果', async () => {
  const intro = '我会先理解你的目标、输入内容和预期结果，再选择合适的方式继续处理。如果信息还不够清楚，我会先向你确认关键细节，避免直接生成不符合预期的结果。';
  const calls = [];
  const stream = (obj) => new Response(
    (Array.isArray(obj) ? obj : [obj]).map((o) => `data:${JSON.stringify(o)}`).join('\n') + '\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream;charset=UTF-8' } },
  );
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), body: JSON.parse(init.body) });
    if (calls.length === 1) {
      return stream({
        error_msg: 'success',
        data: { messages: [{ mime_type: 'multi_load/iframe', status: 'processing', content: intro }] },
        communication: { disconnection_signal: 1 },
      });
    }
    return stream([
      {
        error_msg: 'success',
        data: { messages: [{ mime_type: 'multi_load/iframe', status: 'complete', content: intro + '\n[(turn_1)]\n\n已处理完。' }] },
        communication: { disconnection_signal: 1 },
      },
      {
        error_msg: 'success',
        data: { messages: [{ mime_type: 'claw/lifecycle_end', status: 'complete', content: '', meta_data: { final_answer: '已处理完，给你结果。' } }] },
        communication: { disconnection_signal: 1 },
      },
    ]);
  };
  const c = mkClient(fetchImpl);
  const res = await c.chat({ sessionId: 'sid-async', prompt: '做个复杂任务', parentReqId: '', continueChat: false });
  assert.equal(res.text, '已处理完，给你结果。', '异步轮次要接续到最终答案');
  assert.equal(calls.length, 2, 'chat + 一次 snap（首轮就有答案不再轮询）');
  assert.equal(calls[1].url.pathname, '/api/v1/chat/snap');
  assert.equal(calls[1].body.req_id, calls[0].body.req_id, 'snap 复用同一 req_id');
  assert.equal(calls[1].body.messages.length, 1, 'snap 请求体带原 messages');
});
