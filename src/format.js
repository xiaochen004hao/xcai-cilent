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

export function cleanOutgoingText(text = '') {
  let s = String(text ?? '');
  s = convertMarkdownTables(s);

  // 引用角标：【turn0search6】 / [turn0search6] / 【turn0ref3】 / 【citation:1】
  s = s.replace(/[【\[]\s*turn\s*\d*\s*(?:search|news|ref|source|web|cite|citation)\s*\d+\s*[】\]]/gi, '');
  s = s.replace(/[【\[]\s*(?:citation|ref|source|来源)\s*[:：#]?\s*\d+\s*[】\]]/gi, '');

  // 只删"查了，"这种带标点的独立开头（原来连"查了一下成员名单是空的"也删，
  // 结果发到群里变成"一下成员名单是空的"——真实事故）。
  s = s.replace(/^(?:查了|我查了|搜了|我搜了|搜了下|我搜了下)[，,。.：:、]\s*/, '');
  s = s.replace(/^(?:根据搜索结果|据搜索结果|根据搜索|据搜索)[，,。.：:、\s]*/, '');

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
export function humanizeMessageContent(event = {}) {
  const raw = String(event?.content ?? '');
  const meta = event?.metadata || {};
  const type = String(event?.type || 'text').toLowerCase();
  const extra = [];

  // 1) content 里的消息元素 → 可读标记（保留 URL，模型可以据此判断来源）
  let text = raw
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
    .replace(/<quote\b[^>]*\bid="(\d+)"[^>]*\/?>/gi, (_, id) => `[引用消息#${id}]`)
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

  // 4) 引用/文件等补充信息
  if (meta.quote && meta.quote.id) extra.push(`引用消息#${meta.quote.id}`);
  if (meta.file?.name) extra.push(`文件「${meta.file.name}」`);

  const merged = [text, ...extra].filter(Boolean).join(' ');

  // 5) MessageRead 的其余有用字段：头衔 / 等级 / 表情回应 / 精华 / 已撤回
  const bits = [];
  if (event.sender_title) bits.push(`头衔:${event.sender_title}`);
  if (event.sender_level != null && event.sender_level !== '') bits.push(`Lv.${event.sender_level}`);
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
