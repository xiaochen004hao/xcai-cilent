/**
 * KukeChat 消息格式化。
 *
 * KukeChat 的 message 字段是纯文本时不会解析 Markdown，
 * 只有包在 <markdown>…</markdown> 里才会按 Markdown 渲染（代码块、表格、列表、粗体、链接等）。
 * 但 Markdown 里只允许 <button>/<link>/<at>/<img> 等安全标签、最长 8000 字符，
 * 所以这里只在「确实像 Markdown」的时候才包，普通聊天保持纯文本，避免渲染差异和被清洗。
 */

/** Markdown 上限（KukeChat 限制 8000 字符，留点余量） */
const MAX_MARKDOWN = 7600;

/** 判断文本是否含有需要渲染的 Markdown 结构 */
export function looksLikeMarkdown(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (/```/.test(s)) return true;                       // 代码块
  if (/^\s{0,3}#{1,6}\s/m.test(s)) return true;          // 标题
  if (/^\s{0,3}[-*+]\s+\S/m.test(s)) return true;        // 无序列表
  if (/^\s{0,3}\d+\.\s+\S/m.test(s)) return true;        // 有序列表
  if (/^\s{0,3}>\s/m.test(s)) return true;               // 引用
  if (/^\s{0,3}\|.*\|/m.test(s)) return true;            // 表格
  if (/^\s{0,3}---+|___+/m.test(s)) return true;         // 分割线
  if (/\*\*[^*\n]+\*\*/.test(s)) return true;            // 粗体
  if (/`[^`\n]+`/.test(s)) return true;                  // 行内代码
  if (/\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\)/.test(s)) return true; // 链接
  return false;
}

/** 是否已经被 <markdown> 包裹 */
function isWrapped(text) {
  return /^\s*<markdown>[\s\S]*<\/markdown>\s*$/i.test(text);
}

/**
 * 把模型输出转成 KukeChat 的 message 字符串。
 * @param {string} text 模型输出（纯文本 / Markdown）
 * @param {{ force?: boolean }} [options] force=true 时不判断直接包
 */
/**
 * 出站清洗：把"只有模型自己看得懂"的痕迹去掉再发群。
 *
 * 1) chatglm 内置联网会往正文里塞引用角标 `【turn0search6】`；
 *    群友看到的就是这种编号，很难看（实测截图确认）。
 * 2) 模型爱用"查了，…""我搜了下，…"开头，真人不会这么说话。
 *
 * 只做机械清理，不改写语义；markdown / quote / at 标签不受影响。
 */
/**
 * Markdown 表格 → 纯文本行。KukeChat 客户端的 <markdown> 白名单不渲染表格
 * （真实事故：CCW 数据表格发出去是一屏 |---| 竖线），转成「首行做标题、
 * 每行单元格用 ｜ 连接」的可读文本。
 */
export function convertMarkdownTables(text = '') {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isTableRow = (l) => /^\s{0,3}\|.*\|/.test(l);
  const isSeparator = (l) => /^\s{0,3}\|?[\s:|-]+\|?\s*$/.test(l) && /-/.test(l);
  const splitRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  while (i < lines.length) {
    if (!isTableRow(lines[i])) { out.push(lines[i]); i += 1; continue; }
    // 收集整个表格块
    const block = [];
    while (i < lines.length && isTableRow(lines[i])) { block.push(lines[i]); i += 1; }
    const rows = block.filter((l) => !isSeparator(l)).map(splitRow).filter((cells) => cells.some(Boolean));
    if (!rows.length) continue;
    const header = rows[0];
    const body = rows.slice(1);
    if (body.length) {
      // 有表头：每行输出「表头1 值1 ｜ 表头2 值2 …」太啰嗦，直接输出「值1 ｜ 值2 …」，首行单独做标题
      out.push(`【${header.join('｜')}】`);
      for (const cells of body) out.push(cells.join('｜'));
    } else {
      out.push(header.join('｜'));
    }
  }
  return out.join('\n');
}

/**
 * 解析模型的「原生工具调用泄漏」并转成我们的 :[> 工具标记。
 *
 * DeepSeek-V4.1-Flash 在长上下文/多工具语境下偶尔不按 :[> 协议输出，而是吐出它训练里的
 * DSML / XML / JSON 风格原生 function-call：
 *   <｜DSML｜function_calls><｜DSML｜invoke name="avatar"><｜DSML｜parameter name="name">XiaoChen</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>
 *   <tool_call>{"name":"search","arguments":{"type":"消息","keyword":"头像 @643"}}</tool_call>
 * 这种文字直接发到群里就是乱码。这里统一识别并转换成 :[>工具名参数 交给正常工具链路。
 *
 * @param {string} text
 * @returns {{ text: string, converted: boolean, calls: string[] }}
 */
export function convertNativeToolCalls(text = '') {
  let s = String(text ?? '');
  const calls = [];

  const normalizeName = (raw) => {
    const n = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    const alias = {
      search: 'search', websearch: 'search', google: 'search',
      avatar: 'avatar', getavatar: 'avatar', sendavatar: 'avatar',
      user: 'user', getuser: 'user', userinfo: 'user', lookupuser: 'user',
      ccw: 'ccw', ccwprofile: 'ccw',
      members: 'members', listmembers: 'members', getmembers: 'members',
      groupinfo: 'groupInfo', getgroupinfo: 'groupInfo',
      history: 'history', gethistory: 'history', searchhistory: 'history',
      files: 'files', searchfiles: 'files', listfiles: 'files',
      stickers: 'stickers', searchstickers: 'stickers',
      sendimage: 'sendImage', sendsticker: 'sendSticker', react: 'react', recall: 'recall',
      mute: 'mute', kick: 'kick', review: 'review', thinking: 'thinking',
      gettime: 'getTime', time: 'getTime', getonlineusers: 'getOnlineUsers', online: 'getOnlineUsers',
      runpython: 'runPython', quote: 'quote', reply: 'quote', message: 'message', getmessage: 'message',
      edit: 'edit', editbutton: 'edit', updatecomponent: 'edit', unreact: 'unreact', removereaction: 'unreact',
    };
    const mapped = alias[n] || String(raw || '').trim();
    return mapped;
  };
  const flattenArgs = (name, args) => {
    // 当前工具协议是「工具名后面直接跟纯文本参数」，把 JSON 对象扁平化成自然参数文本
    const entries = Object.entries(args || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
    if (!entries.length) return '';
    if (entries.length === 1) return String(entries[0][1]).replace(/\s+/g, ' ').trim();
    const label = { type: '类型', keyword: '关键词', query: '关键词', q: '关键词', name: '', nickname: '昵称', user: '用户', user_id: '用户ID', id: 'ID', message: '', content: '内容' };
    if (name === 'search') {
      const type = args.type || args.category || '';
      const kw = args.keyword ?? args.query ?? args.q ?? args.content ?? '';
      const message = args.message ?? args.sender ?? args.from ?? '';
      if (!type && !kw && !message) return '';
      return `${type && !/[:：]/.test(String(kw || '')) ? `${type}:` : ''}${kw || message || ''}`.trim();
    }
    if (name === 'quote') return `${args.message_id ?? args.messageId ?? args.id ?? ''} ${args.content ?? args.message ?? args.text ?? ''}`.trim();
    if (name === 'message') return String(args.message_id ?? args.messageId ?? args.id ?? '').trim();
    if (name === 'unreact') return `${args.message_id ?? args.messageId ?? args.id ?? ''} ${args.emoji ?? args.reaction ?? ''}`.trim();
    if (name === 'edit') {
      const rest = entries.filter(([k]) => !['message_id', 'messageId', 'id', 'component_id', 'componentId'].includes(k)).map(([k, v]) => `${k}=${String(v)}`).join(' ');
      return `${args.message_id ?? args.messageId ?? args.id ?? ''} ${args.component_id ?? args.componentId ?? args.component ?? ''} ${rest}`.trim();
    }
    if (name === 'avatar' || name === 'user' || name === 'ccw') {
      return String(args.name ?? args.nickname ?? args.user ?? args.user_id ?? args.id ?? args.query ?? args.keyword ?? args.text ?? '').trim();
    }
    return entries.map(([k, v]) => `${label[k] || k}:${String(v)}`).join(' ').replace(/\s+/g, ' ').trim();
  };
  const pushCall = (rawName, args) => {
    const name = normalizeName(rawName);
    if (!name) return;
    const arg = String(flattenArgs(name, args) || '').replace(/[\r\n]+/g, ' ').trim();
    // 工具参数直接粘在工具名后面（与 :[>工具名参数 协议一致）
    calls.push(arg ? `:[>${name}${arg}` : `:[>${name}`);
  };

  // 1) DSML / Anthropic 风格 XML：<invoke name="x"><parameter name="k">v</parameter></invoke>（前后可能带 <｜DSML｜function_calls> 包裹）
  const invokeRe = /<[｜|]?\s*(?:DSML[｜|]?\s*)?invoke\s+name=["']([\w.-]+)["'][^>]*>([\s\S]*?)<\/\s*(?:[｜|]?\s*DSML[｜|]?\s*)?invoke\s*>/gi;
  s = s.replace(invokeRe, (_m, name, body) => {
    const args = {};
    const paramRe = /<[｜|]?\s*(?:DSML[｜|]?\s*)?parameter\s+name=["']([\w.-]+)["'][^>]*>([\s\S]*?)<\/(?:[｜|]?\s*DSML[｜|]?\s*)?parameter>/gi;
    let pm;
    while ((pm = paramRe.exec(body))) args[pm[1]] = String(pm[2]).trim();
    if (!Object.keys(args).length) args.text = String(body || '').trim();
    pushCall(name, args);
    return '';
  });
  // 2) DSML 内联参数形式：<｜DSML｜invoke name="avatar">XiaoChen</｜DSML｜invoke>
  const invokeSimpleRe = /<[｜|]?\s*DSML[｜|]?[^>]*invoke\s+name=["']([\w.-]+)["'][^>]*>([^<]+)<\/[^>]*invoke[^>]*>/gi;
  s = s.replace(invokeSimpleRe, (_m, name, body) => { pushCall(name, { text: String(body).trim() }); return ''; });

  // 3) <tool_call>{json}</tool_call> / <function_call>{json}</function_call>
  const tcRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  s = s.replace(tcRe, (_m, body) => {
    try {
      const j = JSON.parse(body);
      const item = Array.isArray(j) ? j[0] : j;
      const name = item?.name || item?.function?.name || item?.tool || '';
      let args = item?.arguments ?? item?.parameters ?? item?.function?.arguments ?? item?.args ?? {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { text: args }; } }
      pushCall(name, args);
    } catch { /* 解析不了的按原文保留 */ return _m; }
    return '';
  });

  // 4) 清理残留的 DSML 包裹标签（没有成对调用时只剩包装，也必须去掉，不能发到群里）
  if (/[｜|]\s*DSML\s*[｜|]/i.test(s)) {
    s = s.replace(/<\s*[｜|]?\s*DSML\s*[｜|]?\s*(?:function_calls|calls|tool_calls)\s*>/gi, '')
      .replace(/<\s*\/\s*[｜|]?\s*DSML\s*[｜|]?\s*(?:function_calls|calls|tool_calls)\s*>/gi, '');
    // 裸 DSML 片段：整段丢弃（模型把调用写坏了，不能原样发群）
    s = s.replace(/<\s*[｜|]?\s*DSML\s*[｜|]?[\s\S]*$/i, '');
  }
  // 5) 常见「裸 XML 函数调用」：<function_call>...</function_call>
  s = s.replace(/<function_call>[\s\S]*?<\/function_call>/gi, '');

  // 6) JSON 风格原生调用：{"name":"avatar","arguments":{...}}（整条回复就是 JSON 对象时）
  const trimmed = s.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"(?:name|tool|function)"\s*:/.test(trimmed) && /"(?:arguments|parameters|args)"\s*:/.test(trimmed)) {
    try {
      const j = JSON.parse(trimmed);
      const items = Array.isArray(j?.tool_calls) ? j.tool_calls : [j];
      for (const it of items) {
        const name = it?.name || it?.function?.name || it?.tool || '';
        let args = it?.arguments ?? it?.parameters ?? it?.function?.arguments ?? it?.args ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { text: args }; } }
        pushCall(name, args);
      }
      if (calls.length) s = '';
    } catch { /* 不是合法 JSON 就保持原文 */ }
  }
  const converted = calls.length > 0 || s !== String(text ?? '');
  return { text: s.trim(), converted, calls };
}

/**
 * 去掉每个段落（换行分隔）末尾的「。」——真人在聊天里一段话结尾很少还加句号；
 * 段落内部的句子正常保留「。」。跳过代码块、引用/表格/标题等 Markdown 结构行。
 */
export function stripParagraphEndingPeriods(text = '') {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  const out = lines.map((line) => {
    const t = line.trim();
    if (/^```/.test(t)) { inCode = !inCode; return line; }
    if (inCode) return line;
    if (/^\s{0,3}(?:[#>*+-]|\d+[.)]|\||---)/.test(line)) return line;
    // 纯标签行（单独一行的 <markdown>/<button> 等）不动；`<quote .../> 正文。` 这种行仍要去句号
    if (/^\s*<\/?(?:markdown|quote|at|img|button|link|sticker|audio|at_all)\b[^>]*>\s*$/i.test(line)) return line;
    return line.replace(/。([ \t]*)$/, '$1');
  });
  return out.join('\n');
}

export function cleanOutgoingText(text = '') {
  let s = String(text ?? '');
  // 兜底：任何漏网的 DSML 调用文本都不许发到群里（正常情况下 Session 会先把它转成 :[> 工具调用）
  if (/[｜|]\s*DSML\s*[｜|]|<tool_call>/i.test(s)) {
    const r = convertNativeToolCalls(s);
    s = r.calls.length ? '' : r.text;
  }
  s = convertMarkdownTables(s);

  // 引用角标：【turn0search6】 / [turn0search6] / 【turn0ref3】 / 【citation:1】
  s = s.replace(/[【\[]\s*turn\s*\d*\s*(?:search|news|ref|source|web|cite|citation)\s*\d+\s*[】\]]/gi, '');
  s = s.replace(/[【\[]\s*(?:citation|ref|source|来源)\s*[:：#]?\s*\d+\s*[】\]]/gi, '');

  // 只删"查了，"这种带标点的独立开头（原来连"查了一下成员名单是空的"也删，
  // 结果发到群里变成"一下成员名单是空的"——真实事故）。
  s = s.replace(/^(?:查了|我查了|搜了|我搜了|搜了下|我搜了下)[，,。.：:、]\s*/, '');
  s = s.replace(/^(?:根据搜索结果|据搜索结果|根据搜索|据搜索)[，,。.：:、\s]*/, '');

  // 像 AI/客服的机械开头：只清理明显的“调用工具/查资料后汇报”口吻，不动正常内容
  s = s.replace(/^(?:（?(?:根据|通过|经过)(?:搜索|查询|调用工具|工具)?(?:结果|信息|返回)?|工具(?:调用)?(?:返回|结果|显示)(?:了)?|我(?:刚刚?)?(?:调用了?工具|用了下工具|通过工具(?:查|搜)了?)(?:(?:查到|看到|发现|得到|搜到)了?)?|从(?:搜索结果|工具返回)(?:里|中)?看到)[）)]?[，,：:\s]*/, '');
  s = s.replace(/^(?:我)?(?:帮你|给你)(?:查了|搜了|搜索了|查询了|查了一下)[，,：:\s]*/, '');
  // 段落结尾的句号去掉（真人口吻）
  s = stripParagraphEndingPeriods(s);
  // 角标删掉后常留下的"空格+标点"和连续空行
  s = s.replace(/[ \t]+([，。！？；：、,.!?;:])/g, '$1');
  s = s.replace(/[ \t]{2,}/g, ' ');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

export function formatKukeMessage(text, options = {}) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  if (isWrapped(raw)) return raw;

  // <quote> 不在 KukeChat 的 Markdown 安全标签白名单里，包进 <markdown> 会被清洗，
  // 所以把开头的引用提到 markdown 外面。
  const quoteMatch = raw.match(/^\s*(<quote\b[^>]*\/?>)\s*/i);
  const leadQuote = quoteMatch ? quoteMatch[1] : '';
  const bodyText = quoteMatch ? raw.slice(quoteMatch[0].length) : raw;
  if (!bodyText.trim()) return leadQuote;

  const needMarkdown = options.force === true || looksLikeMarkdown(bodyText);
  if (!needMarkdown) return `${leadQuote}${bodyText}`;

  let body = bodyText;
  if (body.length > MAX_MARKDOWN) {
    body = `${body.slice(0, MAX_MARKDOWN - 20)}\n\n…（内容过长，已截断）`;
  }
  return `${leadQuote}<markdown>\n${body}\n</markdown>`;
}

/**
 * 把 KukeChat 入站消息转成模型能读的文本。
 *
 * KukeChat 的消息元素（img/audio/sticker/file/at/quote/br）混在 content 里，
 * 直接丢给模型时它会当成乱码，甚至以为对方什么都没发（真实案例：发了一张梗图，
 * 模型回「发图或者把名字说出来」）。这里统一转成 `[图片: url]` 这类可读标记。
 */
function stripQuoteStr(v) {
  return String(v ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function humanizeMessageContent(event = {}) {
  const raw = String(event?.content ?? '');
  const meta = event?.metadata || {};
  const type = String(event?.type || 'text').toLowerCase();
  const extra = [];

  // 1) content 里的消息元素 → 可读标记（保留 URL，模型可以据此判断来源）
  // 引用消息：客户端把被引用消息放在 metadata.quote 或 elements 的 quote attrs 里，
  // 只给模型看 id 它没法回答"他引用的那句是什么"——这里把发送者+原文摘要一起带上。
  const qEl = Array.isArray(meta.elements) ? meta.elements.find((el) => el?.type === 'quote') : null;
  const q = (meta.quote && typeof meta.quote === 'object') ? meta.quote : (qEl?.attrs || null);
  let quoteLabel = '';
  if (q) {
    const qid = q.message_id ?? q.messageId ?? q.id ?? null;
    const qSender = stripQuoteStr(q.sender_name ?? q.senderName ?? q.name ?? q.sender?.nickname ?? '');
    const qPreview = stripQuoteStr(q.preview ?? q.content ?? q.text ?? '');
    const parts = ['引用'];
    if (qid != null) parts.push(`#${qid}`);
    let head = parts.join(' ');
    if (qSender || qPreview) head += ` ${qSender ? `${qSender}：` : ''}${qPreview}`;
    quoteLabel = `[${head}]`;
  }
  let text = raw
    .replace(/<quote\b([^>]*?)\/?>(?:\s*<\/quote>)?/gi, (m, attrs) => {
      if (quoteLabel) return quoteLabel;
      const id = /\bid="(\d+)"/i.exec(attrs)?.[1] || '';
      const pv = /\bpreview="([^"]*)"/i.exec(attrs)?.[1] || '';
      const sn = /\bsender_name="([^"]*)"/i.exec(attrs)?.[1] || '';
      if (pv || sn) return `[引用${id ? ` #${id}` : ''}${sn ? ` ${sn}：` : ' '}${pv}]`;
      return `[引用消息${id ? `#${id}` : ''}]`;
    })
    .replace(/<img\b[^>]*?\bsrc="([^"]+)"[^>]*\/?>/gi, (_, src) => `[图片: ${src}]`)
    .replace(/<audio\b[^>]*?\bsrc="([^"]+)"[^>]*\/?>/gi, (_, src) => `[语音: ${src}]`)
    .replace(/<sticker\b[^>]*?\bsrc="([^"]+)"[^>]*\/?>/gi, (_, src) => `[表情包: ${src}]`)
    .replace(/<file\b([^>]*)\/?>/gi, (_, attrs) => {
      const name = /name="([^"]+)"/i.exec(attrs)?.[1];
      const size = /size="([^"]+)"/i.exec(attrs)?.[1];
      return `[文件: ${name || '未命名'}${size ? ` ${size}` : ''}]`;
    })
    .replace(/<at_all\s*\/?>/gi, '@全体成员')
    .replace(/<at\b[^>]*\bid="(\d+)"[^>]*\/?>/gi, (_, id) => `@用户${id}`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?markdown>/gi, '')
    .trim();

  // 2) 纯媒体消息：content 可能只给了个 URL 或干脆为空，靠 type + metadata 补
  const metaUrl = meta.url || meta.image_url || meta.file?.url
    || meta.image?.url || meta.audio?.url || meta.sticker?.url || '';
  if (!text && metaUrl) text = String(metaUrl);

  // 3) 类型本身是媒体（图片/语音/表情包/文件）→ 明确标出来，
  //    否则模型会以为对方只发了几个字（真实案例：发梗图 + "这是什么"，模型说"你发图或说名字"）
  const kind = {
    image: '图片', img: '图片', voice: '语音', audio: '语音',
    sticker: '表情包', file: '文件', video: '视频',
  }[type];

  // 语音如果平台给了转写（MessageRead.voice_transcript），直接给模型文字——
  // 比让它"听不了语音"有用得多。
  const transcript = String(event?.voice_transcript || meta.transcript || meta.voice_transcript || '').trim();
  if (kind === '语音' && transcript) {
    text = `[语音] ${transcript}`;
  } else if (kind && !text.includes(`[${kind}`)) {
    text = text ? `[${kind}] ${text}` : `[${kind}]`;
  }

  // 4) 标题引用/红包/文件等补充信息（引用放最前，模型才知道这句话在回谁）
  if (quoteLabel && !text.includes(quoteLabel)) extra.push(quoteLabel);
  if (type === 'red_packet' || meta.red_packet) {
    const rp = meta.red_packet && typeof meta.red_packet === 'object' ? meta.red_packet : {};
    const bits = ['红包'];
    if (rp.kind === 'lucky') bits.push('拼手气');
    if (rp.kind === 'normal') bits.push('普通');
    if (rp.count != null) bits.push(`${rp.count}个`);
    if (rp.id != null) bits.push(`红包ID:${rp.id}`);
    if (rp.target_user_id != null) bits.push('专属红包');
    if (rp.chain_text) bits.push(`口令:${rp.chain_text}`);
    if (rp.voice_text) bits.push(`语音口令:${rp.voice_text}`);
    const rpLabel = `[${bits.join(' ')}]`;
    if (!text.includes('[红包]')) text = `${rpLabel} ${text}`.trim();
    else text = `${rpLabel} ${text}`;
  }
  if (meta.file?.name) extra.push(`文件「${meta.file.name}」`);

  const merged = [...extra, text].filter(Boolean).join(' ');

  // 5) MessageRead 的其余字段：头衔 / 表情回应 / 精华 / 已撤回
  // 注意：群等级不再贴在正文末尾（容易和消息内容、表情回应混在一起），
  // 改由 senderLevelTag() 放在发送者后面（`#id 昵称(#用户ID)[群等级:Lv.X]：内容`）；
  // 没写发送者前缀的纯内容场景（预览、字段里的「内容」）就不带等级，避免污染正文。
  const bits = [];
  if (event.sender_title) bits.push(`头衔:${event.sender_title}`);
  if (Array.isArray(event.reactions) && event.reactions.length) {
    const rs = event.reactions
      .map((r) => `${r.emoji || r.reaction || r.name || '?'}×${r.count ?? (Array.isArray(r.users) ? r.users.length : 1)}`)
      .join(' ');
    if (rs) bits.push(`表情回应 ${rs}`);
  }
  if (event.featured) bits.push('精华消息');
  if (event.recalled_at) bits.push('已撤回');
  const out = bits.length ? `${merged} [${bits.join(' · ')}]` : merged;
  return out || '[空消息]';
}

/** 群等级标记（sender_level 是「本群等级」，不是全站账号等级 account_level）。
 *  空/未提供 → ''；放到发送者后面，不放在消息末尾。 */
export function senderLevelTag(event = {}) {
  const lv = event?.sender_level;
  if (lv == null || lv === '') return '';
  return `[群等级:Lv.${lv}]`;
}

/** 判断这条消息里是否含媒体（模型看不到内容，只能知道"对方发了图"） */
export function hasMedia(event = {}) {
  const content = String(event?.content ?? '');
  const type = String(event?.type || 'text').toLowerCase();
  if (type !== 'text' && type !== 'markdown') return true;
  return /<(img|audio|sticker|file)\b/i.test(content);
}

/**
 * 判断模型回复是否是「平台安全拦截留下的模板道歉」。
 * chatglm 对越狱/违规输入会直接把回答替换成这类固定句式，
 * 拿到它不是模型在说话，需要我们自己再处理一遍，不能原样转发。
 */
export function isGuardRefusal(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s) return false;
  // 太长的一般是模型真的在解释，不算模板
  if (s.length > 260) return false;
  const patterns = [
    /非常抱歉/,
    /抱歉[，,]?我(目前)?(还)?(无法|不能|没办法)/,
    /我(目前)?(还)?(无法|不能)(提供|回答|帮助|满足)/,
    /无[法办]提供(你|您)?(需要|想要)?的?(具体)?(信息|内容|帮助)/,
    /作为(一个)?(AI|人工智能|语言模型|大模型)/,
    /我(只)?是一个(语言模型|AI|人工智能)/,
    /(无法|不能)协助(你|您)?(完成|提供)?(这个|该|此)?(请求|内容|问题)/,
    /(不便|无法)(回答|提供|讨论)(这个|该|此)?(问题|内容)/,
    /请(你|您)?(换个|换一个|提出)(其他|别的)?(问题|话题)/,
    /我(很)?乐意(为你|为您)?(提供)?(其他)?(帮助|解答)/,
  ];
  return patterns.some((re) => re.test(s));
}
