import { randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_BASE = 'https://chat2.qianwen.com';
const DEFAULT_MODEL = 'tongyi-qwen38-flash-model';
const DEFAULT_GROUP_ID = 'df34e49afa234454a6a0b683d80fc53b'; // 千问分组「XCAI」
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';

// 千问模型 code → 显示名（qianwen.com /api/v1/model/list）
export const QIANWEN_MODEL_LABELS = {
  'tongyi-qwen38-flash-model': 'Qwen3.8-Flash',
  Qwen: 'Qwen-快速',
};
export function qianwenModelLabel(code) {
  const c = String(code || DEFAULT_MODEL);
  return QIANWEN_MODEL_LABELS[c] ? `${QIANWEN_MODEL_LABELS[c]}` : c;
}

// 常见图片 MIME ↔ 扩展名
const IMAGE_MIMES = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'heic',
};
const EXT_MIMES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic' };

function imageExt(mime, name) {
  const m = String(mime || '').toLowerCase();
  if (IMAGE_MIMES[m]) return IMAGE_MIMES[m];
  const hit = String(name || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return hit ? hit[1] : 'png';
}

function imageMime(mime, name) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (m.startsWith('image/')) return m;
  const ext = imageExt('', name);
  return EXT_MIMES[ext] || 'image/png';
}

/** 从图片字节里读宽高（网页端 image/url 卡片必须带 width/height，否则模型看不到图） */
export function readImageSize(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  try {
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (b.length >= 10 && b.slice(0, 3).toString('latin1') === 'GIF') {
      return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    }
    if (b.length >= 26 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i += 1; continue; }
        let m = b[i + 1];
        while (m === 0xff && i + 2 < b.length) { i += 1; m = b[i + 1]; }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m === 0xd9 || m === 0xda) break;
        if (i + 4 > b.length) break;
        const len = b.readUInt16BE(i + 2);
        const isSof = (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
        if (isSof && i + 9 <= b.length) {
          return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        }
        if (len < 2) break;
        i += 2 + len;
      }
      return { width: 0, height: 0 };
    }
    if (b.length >= 30 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') {
      const type = b.slice(12, 16).toString('latin1');
      if (type === 'VP8X' && b.length >= 30) {
        return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      }
      if (type === 'VP8 ' && b.length >= 30) {
        return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      }
    }
    if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
      return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
    }
  } catch { /* ignore */ }
  return { width: 0, height: 0 };
}

/** 从 Cookie 串里取某个 cookie 的值 */
function readCookie(cookie, name) {
  const m = String(cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;\\s]+)`));
  return m ? m[1] : '';
}

/**
 * 千问国内版（www.qianwen.com）网页对话代理。
 *
 * 和 chat.qwen.ai 不同：这个域名走的是 SSO Cookie（tongyi_sso_ticket）+ XSRF 鉴权，
 * 实测从 Node 直接调用 chat2.qianwen.com 就能通（不需要 x5sec / bx-ua 浏览器票据，也没有滑块），
 * Cookie 有效期以月计（tongyi_sso_ticket 约 10 个月）。
 *
 * 会话：先随机生成 session_id；首轮 scene_param=first_turn、parent_req_id=0，
 * 之后续问用 scene_param=continue_chat、parent_req_id=上一轮请求的 req_id（服务端靠它串上下文）。
 */
export class QianwenWebClient {
  constructor({ cookie = '', xsrfToken = '', userId = '', deviceId = '', groupId = '', base = DEFAULT_BASE, model = DEFAULT_MODEL, timeout = 60000, fetchImpl, log = () => {} } = {}) {
    this.base = String(base || DEFAULT_BASE).replace(/\/+$/, '');
    this.model = String(model || DEFAULT_MODEL);
    this.groupId = String(groupId || '').trim();
    this.timeout = Number(timeout) || 60000;
    this.fetchImpl = fetchImpl || fetch;
    this.log = log;
    this.provider = 'qianwen-web';
    this.setAuth({ cookie, xsrfToken, userId, deviceId });
  }

  setAuth({ cookie = '', xsrfToken = '', userId = '', deviceId = '' } = {}) {
    this.cookie = String(cookie || '').trim();
    this.xsrfToken = String(xsrfToken || '').trim();
    this.userId = String(userId || '').trim();
    this.deviceId = String(deviceId || '').trim();
    if (!this.deviceId && this.cookie) this.deviceId = readCookie(this.cookie, 'b-user-id');
    if (!this.xsrfToken && this.cookie) this.xsrfToken = readCookie(this.cookie, 'XSRF-TOKEN');
  }

  /** 凭证是否齐全（Cookie + 用户 id + 设备 id） */
  get available() {
    return Boolean(this.cookie && this.userId && this.deviceId);
  }

  get lastError() {
    return this._lastError || '';
  }

  _query() {
    const p = new URLSearchParams({
      biz_id: 'ai_qwen',
      fe_version: '1.0.0',
      chat_client: 'h5',
      device: 'pc',
      fr: 'pc',
      pr: 'qwen',
      ut: this.deviceId,
      la: 'zh-CN',
      tz: 'Asia/Shanghai',
    });
    return `?${p.toString()}`;
  }

  _headers(extra = {}) {
    return {
      'User-Agent': DEFAULT_UA,
      cookie: this.cookie,
      origin: 'https://www.qianwen.com',
      referer: 'https://www.qianwen.com/',
      accept: 'text/event-stream',
      'content-type': 'application/json',
      'X-Platform': 'pc_tongyi',
      'X-XSRF-TOKEN': this.xsrfToken,
      'x-user-id': this.userId,
      'X-DeviceId': this.deviceId,
      ...extra,
    };
  }

  /**
   * 发一条消息并等整段 SSE 结束。
   * @param {object} opts
   * @param {string} opts.sessionId 会话 id（自己生成的 uuid，可跨轮复用）
   * @param {string} opts.prompt 用户消息（我们项目里已拼好设定+历史+本轮消息）
   * @param {string} [opts.parentReqId] 上一轮请求的 req_id（仅续问时用）
   * @param {boolean} [opts.continueChat] 是否续问（false=首轮 first_turn）
   * @param {Array<{buffer: Buffer|Uint8Array, mime?: string, name?: string}>} [opts.images]
   *   本轮随消息带的图片。千问国内版实测不用先上传：把图片编成 data URL 放进
   *   image/url 卡片的 meta_data.resource_infos[].url，模型就能直接看图。
   * @returns {Promise<{text: string, reqId: string, sessionId: string}>}
   */
  async chat({ sessionId, prompt, parentReqId = '', continueChat = false, images = [], model = '' } = {}) {
    if (!this.available) throw new Error('千问国内版缺少凭证（Cookie / XSRF / 用户 id / 设备 id）');
    const sid = String(sessionId || '').trim() || randomUUID();
    const reqId = randomUUID().replace(/-/g, '');
    const text = String(prompt ?? '');
    const isContinue = Boolean(continueChat && parentReqId);
    const resourceInfos = (Array.isArray(images) ? images : [])
      .filter((img) => img && img.buffer && img.buffer.length)
      .map((img, idx) => {
        const mime = imageMime(img.mime, img.name);
        const ext = imageExt(mime, img.name);
        // 实测网页端的 image/url 卡片格式：resource_infos 里不能带 mime_type，
        // 必须带 material_download_cdn_url / id / file_size(字符串) / width / height，
        // 否则服务端会当作没收到图（模型直接说“看不到图片”）。
        // url 优先用公网直链（体积小），没有就用 data URL（实测也能识别）。
        const size = img.width && img.height ? { width: Number(img.width), height: Number(img.height) } : readImageSize(img.buffer);
        const publicUrl = typeof img.url === 'string' && /^https?:\/\//i.test(img.url) ? img.url : '';
        const url = publicUrl || `data:${mime};base64,${Buffer.from(img.buffer).toString('base64')}`;
        return {
          url,
          material_download_cdn_url: url,
          id: img.id || randomBytes(16).toString('hex'),
          file_format: ext.toUpperCase(),
          file_name: img.name || `image-${idx + 1}.${ext}`,
          file_size: String(img.buffer.length),
          width: size.width || 0,
          height: size.height || 0,
        };
      });
    const messages = [];
    if (resourceInfos.length) {
      messages.push({
        mime_type: 'image/url',
        content: '',
        meta_data: { resource_infos: resourceInfos },
        status: 'complete',
      });
    }
    messages.push({
      mime_type: 'text/plain',
      content: text,
      meta_data: { ori_query: text },
      status: 'complete',
    });
    const body = {
      req_id: reqId,
      parent_req_id: isContinue ? parentReqId : '0',
      messages,
      scene: 'chat',
      sub_scene: '',
      scene_param: isContinue ? 'continue_chat' : 'first_turn',
      session_id: sid,
      ...(this.groupId ? { group_id: this.groupId } : {}),
      biz_id: 'ai_qwen',
      model: String(model || this.model),
      from: 'default',
      protocol_version: 'v2',
      messages_merge: false,
      chat_client: 'h5',
      deep_search: '0',
      temporary: false,
      params_extra: { supports_cowork: 'true' },
      chat_mode: 'quick',
      is_nu: '0',
      bucket: {},
    };
    const url = `${this.base}/api/v2/chat${this._query()}`;
    let res;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (e) {
      this._lastError = e?.message || String(e);
      throw new Error(`千问国内版网络错误：${this._lastError}`);
    }
    const ct = String(res.headers?.get?.('content-type') || '');
    const raw = await res.text();
    if (!res.ok || !ct.includes('event-stream')) {
      let msg = raw.slice(0, 200);
      try {
        const j = JSON.parse(raw);
        if (j?.msg || j?.code) msg = `${j.code || ''} ${j.msg || ''}`.trim();
        const retArr = Array.isArray(j?.ret) ? j.ret.map(String) : [];
        if (retArr.some((x) => /RGV587|FAIL_SYS_USER_VALIDATE/i.test(x))) {
          msg = `风控校验未通过（${retArr[0] || 'RGV587'}，请求过快被阿里云临时限制）：稍后自动重试；若持续，浏览器打开 www.qianwen.com 过一次验证后再 npm run qianwen:login`;
        }
      } catch { /* ignore */ }
      this._lastError = `HTTP ${res.status} ${msg}`;
      const err = new Error(`千问国内版请求失败（HTTP ${res.status}）：${msg}`);
      err.status = res.status;
      throw err;
    }
    const parsed = parseQianwenSse(raw);
    let finalParsed = parsed;
    // 异步轮次（深度思考被服务端转异步生成）：HTTP 流只推思考帧就断线
    // （disconnection_signal=1，is_turn_thinking=1）。网页端的做法是把同一请求
    // 改打到 /api/v1/chat/snap 轮询直到取回完整结果——这里照搬同一协议。
    if (!parsed.text && parsed.disconnected) {
      finalParsed = await this._pollSnap(url, body, reqId);
    }
    dumpQianwenSse(raw, finalParsed, reqId);
    if (!finalParsed.text) {
      const err = new Error(`千问国内版没有返回正文${finalParsed.error ? `：${finalParsed.error}` : ''}`);
      this._lastError = err.message;
      throw err;
    }
    this._lastError = '';
    return { text: finalParsed.text, reqId, sessionId: sid, media: finalParsed.media };
  }

  /**
   * 异步轮次接续：POST /api/v1/chat/snap（同 body、同 req_id）轮询拿完整结果。
   * 实测：请求体必须带非空 messages（否则 EX013 messages_is_empty），
   * 完成后 lifecycle_end 帧带 meta_data.final_answer（干净答案）。
   */
  async _pollSnap(chatUrl, body, reqId) {
    const snapUrl = chatUrl.replace('/api/v2/chat', '/api/v1/chat/snap');
    // 深度思考的异步轮服务端生成可达 30-60s（实测 CCW 批量查询续问 50s），
    // 轮询要给够：10 次 × 2s ≈ 最多再等 ~30s
    const maxAttempts = 10;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await this.fetchImpl(snapUrl, {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.min(this.timeout, 30000)),
        });
        const ct = String(res.headers?.get?.('content-type') || '');
        const raw = await res.text();
        if (!res.ok || !ct.includes('event-stream')) {
          this._lastError = `chat/snap HTTP ${res.status} ${raw.slice(0, 120)}`;
          continue;
        }
        const p = parseQianwenSse(raw);
        dumpQianwenSse(raw, p, `${reqId}-snap${attempt}`);
        if (p.text) return p;
        if (!p.disconnected) break; // 服务端明确结束且无正文，别再轮询
      } catch { /* 网络抖动，继续轮询 */ }
    }
    return { text: '', error: `异步轮次 chat/snap 轮询 ${maxAttempts} 次未取到正文`, media: {}, disconnected: false };
  }
}

/**
 * 每轮原始 SSE 落盘（.state/qianwen-debug/，保留最近 12 份）：
 * 解析层再出怪毛病时手里就有完整帧数据可复盘。XCAI_QIANWEN_DEBUG=0 关闭。
 */
function dumpQianwenSse(raw, parsed, reqId) {
  try {
    if (String(process.env.XCAI_QIANWEN_DEBUG || '') === '0') return;
    const dir = path.join(process.cwd(), '.state', 'qianwen-debug');
    mkdirSync(dir, { recursive: true });
    const summary = `// text=${JSON.stringify((parsed.text || '').slice(0, 200))} error=${JSON.stringify(parsed.error)} media=${Object.keys(parsed.media || {}).join(',')}\n`;
    writeFileSync(path.join(dir, `${Date.now()}-${reqId}.txt`), summary + raw, 'utf8');
    const files = readdirSync(dir).filter((f) => f.endsWith('.txt')).sort();
    while (files.length > 12) unlinkSync(path.join(dir, files.shift()));
  } catch { /* 落盘失败不影响主流程 */ }
}

/**
 * 解析 chat2.qianwen.com 的 SSE：答案在 messages[].mime_type 以 multi_load/ 开头的 content 里，
 * 每次推送是「到目前为完整的正文快照」——模型中途重写时新快照不构成旧快照的前缀，
 * 网页端也是整体覆盖渲染，所以这里同样**覆盖**，绝不拼接（拼了就会把重写前的半截话粘出来，
 * 实测出现「核对核对完了」「在呢…在呢…在呢…」三段复读）。
 *
 * 思考卡（multimodal_chat_think）有三种形态都要处理：
 *  - 正文里出现 [(multimodal_chat_think_N)] 占位符（思考正文在 meta_data.multi_load[].content.think_content）；
 *  - 思考文本整体作为一段 multi_load 快照出现（可能和正文流交错推送，思考段还会在正文后补最终快照）；
 *  - 思考文本内联粘在正文流开头（按 think_content 原文剥离，没有元数据时按计划模板兜底切掉）。
 * 剥离后为空 → 视为无正文（沉默），绝不把思考文本发群。
 *
 * 图片卡片（source_seq 如 image_waterfall_1）在同条消息 meta_data.multi_load[] 里，
 * 正文用 [(source_seq)] 引用，抽出放进 media 供 expandQianwenMedia 展开。
 */

/** 千问思考阶段的计划引导语模板（没有 think_content 元数据时兜底识别，避免当正文发群） */
export function isQianwenPlanIntro(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 300) return false;
  if (t.includes('我会先理解你的目标') && t.includes('预期结果')) return true;
  if (t.startsWith('我会先') && (t.includes('向你确认') || t.includes('关键细节'))) return true;
  return false;
}

/** 从一段流里剥掉思考原文/占位符；正文开头粘着计划模板时把模板前缀切掉 */
function stripThink(text, thinkTexts) {
  let t = String(text || '');
  for (const th of thinkTexts) if (th && t.includes(th)) t = t.replace(th, '');
  t = t.replace(/\[\(multimodal_chat_think_\d+\)\]/g, '');
  t = t.replace(/\[\(turn_\d+\)\]/g, '');
  const m = t.match(/^我会先理解你的目标[\s\S]*?不符合预期的结果。\s*/);
  if (m) t = t.slice(m[0].length);
  return t.trim();
}
export function parseQianwenSse(raw) {
  const lines = String(raw || '').split('\n');
  const media = {};
  const thinkTexts = [];
  // 每段「正文流」的最终快照（非前缀关系视为新流，取最后一条 = 最终答案）
  const streams = [];
  let error = '';
  let finalAnswer = '';     // claw/lifecycle_end 帧给的干净最终答案（异步轮次才有）
  let disconnected = false; // 服务端发了断线信号（异步轮次：正文稍后经 chat/snap 产出）
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    const data = obj.data || {};
    if (obj.error_msg && obj.error_msg !== 'success' && !data.messages?.length && !error) error = String(obj.error_msg);
    if (String(obj.communication?.disconnection_signal ?? '') === '1') disconnected = true;
    for (const m of data.messages || []) {
      const mt = String(m?.mime_type || '');
      const fa = m?.meta_data?.final_answer;
      if (typeof fa === 'string' && fa.trim()) finalAnswer = fa.trim();
      if (typeof m?.content !== 'string' || !mt.startsWith('multi_load/')) continue;
      // 图片瀑布流/图文列表等卡片（source_seq 如 image_waterfall_1 / image_text_list_1）：正文里用 [(source_seq)] 引用
      const ml = m?.meta_data?.multi_load;
      if (Array.isArray(ml)) {
        for (const entry of ml) {
          const seq = String(entry?.source_seq || '');
          const content = entry?.content || {};
          const think = typeof content.think_content === 'string' ? content.think_content : '';
          if (think && !thinkTexts.includes(think)) thinkTexts.push(think);
          const list = content.list || content.items || content.images;
          if (!seq || !Array.isArray(list) || !list.length) continue;
          const imgs = list
            .filter((it) => it && (it.image_url || it.img_url || it.url))
            .map((it) => {
              const url = String(it.image_url || it.img_url || it.url || '');
              return {
                url,
                title: String(it.title || it.description || it.desc || '').trim(),
                description: String(it.description || it.desc || '').trim(),
                width: Number(it.image_width || it.width) || 0,
                height: Number(it.image_height || it.height) || 0,
              };
            })
            .filter((it) => /^https?:\/\//i.test(it.url));
          if (imgs.length) media[seq] = imgs;
        }
      }
      const c = m.content;
      if (!c) continue;
      // 快照递增判断遍历所有已有流：思考气泡和正文气泡会交错推送（思考段在正文
      // 完成后还会再刷最终快照），只看最后一条流会把每帧都当成新流，最后一条
      // 可能落在思考气泡上（真实事故：把「我会先理解你的目标…」发进群，正文丢了）
      let target = -1;
      for (let i = 0; i < streams.length; i++) {
        if (c === streams[i] || c.startsWith(streams[i])) { target = i; break; } // 快照递增
      }
      if (target >= 0) {
        if (c.length > streams[target].length) streams[target] = c;
        continue;
      }
      if (streams.some((s) => s.startsWith(c))) continue; // 旧快照（乱序/回退），忽略
      streams.push(c); // 模型重写 / 新的一段（思考段、正文段）：新流
    }
  }
  // 每条流剥掉思考卡文本与占位符，得到候选答案
  const candidates = streams.map((s) => stripThink(s, thinkTexts));
  // 取「最后一条有正文」的候选：跳过旧片段（是别的候选的前缀）和纯计划引导语
  let answer = '';
  for (let i = candidates.length - 1; i >= 0; i--) {
    const t = candidates[i];
    if (!t) continue;
    if (candidates.some((o, j) => j !== i && o.startsWith(t) && o.length > t.length)) continue;
    // 千问思考阶段的规划模板（「我会先理解你的目标…」）：没有 think_content 元数据时兜底识别
    if (isQianwenPlanIntro(t)) continue;
    answer = t;
    break;
  }
  // 异步轮次的 lifecycle_end 帧直接给干净最终答案，优先用它
  if (finalAnswer) answer = finalAnswer.replace(/\[\(turn_\d+\)\]/g, '').trim();
  return { text: answer, error, media, disconnected };
}

/**
 * 把千问正文里的 `[(image_waterfall_N)]` 占位符换成标准 Markdown 图片 `![标题](url)`，
 * 机器人出站流程会把 Markdown 图片拆成真正的图片消息；找不到卡片的占位符直接删掉，别把干语法发群里。
 * @param {string} text
 * @param {Record<string, Array<{url:string,title?:string,description?:string}>>} media
 */
export function expandQianwenMedia(text, media) {
  const map = media && typeof media === 'object' ? media : {};
  const cleanAlt = (s) => String(s || '图片').replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '图片';
  // 已知的卡片占位符类型（image_waterfall_1 / image_text_list_1 / video_note_list_1 …）
  const replaced = String(text ?? '').replace(/\[\(([a-z][a-z0-9_]*_\d+)\)\]/g, (_, seq) => {
    const list = Array.isArray(map[seq]) ? map[seq] : [];
    const picks = list.filter((x) => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url)).slice(0, 2);
    if (!picks.length) return '';
    return picks.map((x) => `![${cleanAlt(x.title || x.description)}](${x.url})`).join('\n');
  });
  // 删掉占位符后留下的多余空白/空行
  return replaced.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
