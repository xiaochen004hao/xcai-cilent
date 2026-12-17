import { runPython as pyRun } from './pyrunner.js';

/**
 * 工具系统 —— 对应 Scratch 全局模块 define("ai.调用工具 %s")
 * 工具以 ":[>工具名" 开头，由机器人主循环从模型回复里切分出来。
 */

/** 注册工具并返回执行器 */
export function createToolRunner({
  getOnlineUsers = async () => '[]',
  getGroupInfo = async () => null,
  getMembers = async () => [],
  listGroupFiles = async () => [],
  communityApi = async () => { throw new Error('当前未配置 KukeChat 用户令牌'); },
  runPythonTimeout = 2000,
  timezone = 'Asia/Shanghai',
} = {}) {
  const tools = new Map();

  /**
   * :[>getTime —— 当前时间（本地时区，格式与原版一致：2026-12-12T16:55:57.356）
   * 早期版本返回 UTC ISO，模型据此会答出早 8 小时的时间。
   */
  tools.set('getTime', {
    description: '获取当前时间（本地时区，格式 2026-12-12T16:55:57.356）',
    run: async () => localTimeString(timezone),
  });

  /** :[>getOnlineUsers —— 在线用户（来自 kukechat.kukeInfo("online_users_json")） */
  tools.set('getOnlineUsers', {
    description: '获取当前整个聊天系统中的在线用户（人数 + 名单）',
    run: async () => {
      try {
        const users = await getOnlineUsers();
        // 兼容两种形态：驱动返回对象 {online_count, users:[...]} 或旧测试的 JSON 字符串
        let list = [];
        let count;
        if (typeof users === 'string') {
          try {
            const p = JSON.parse(users);
            list = Array.isArray(p) ? p : p?.users || [];
            count = Array.isArray(p) ? p.length : (p?.online_count ?? list.length);
          } catch { return users; }
        } else {
          list = Array.isArray(users) ? users : users?.users || [];
          count = users?.online_count ?? list.length;
        }
        // 精简成模型关心的字段，省 token
        const brief = list.map((u) => ({ id: u.id, nickname: u.nickname || u.username, bot: u.is_bot || undefined }));
        return `当前在线 ${count} 人: ${JSON.stringify(brief)}`;
      } catch (e) {
        return `获取在线用户失败: ${e.message}`;
      }
    },
  });

  /**
   * :[>user —— 查一个用户的公开资料（含 online 在线状态）
   * 格式：:[>user用户ID。服务端 GET /bot-api/users/{id} 原生带 online 布尔。
   */
  tools.set('user', {
    description: '查一个用户的完整公开资料：昵称、用户名、在线状态、在做什么、账号等级、简介、CCW 绑定信息（ccwid/昵称/粉丝数）等。格式 :[>user用户ID。被问"某某在不在/某某是谁/查某人资料"时用（问全平台谁在线用 getOnlineUsers）。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.getUser !== 'function') return 'Error: 缺少会话上下文';
      const id = Number(String(arg || '').trim());
      if (!Number.isFinite(id) || id <= 0) return 'Error: 格式 :[>user用户ID';
      try {
        const u = await ctx.getUser(id);
        const info = u?.user || u || {};
        return JSON.stringify({
          id: info.id ?? id,
          用户名: info.username || undefined,
          昵称: info.nickname || info.username || '?',
          在线: Boolean(info.online),
          正在做: info.presence_text || undefined,
          账号等级: info.account_level ?? undefined,
          简介: info.bio || undefined,
          头衔: info.profile_title || undefined,
          签名: info.profile_tagline || undefined,
          位置: info.profile_location || undefined,
          兴趣: info.profile_interests || undefined,
          ccwid: info.ccw_student_oid || undefined,
          ccw昵称: info.ccw_name || undefined,
          ccw粉丝: info.ccw_follower_count ?? undefined,
          ccw关注: info.ccw_following_count ?? undefined,
          ccw获赞: info.ccw_like_count ?? undefined,
          ccw作品: info.ccw_creation_count ?? undefined,
          资料获赞: info.profile_like_count ?? undefined,
          心意值: info.charm ?? undefined,
          风纪委员: info.jury_badge || undefined,
          机器人: info.is_bot || undefined,
        });
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /** :[>ccw —— CCW 账户详细资料（社区接口，需要用户令牌；失败时退回 Bot API 的公开资料） */
  tools.set('ccw', {
    description: '查某个用户的 CCW 账户详细资料（CCW 号、昵称、粉丝/关注、作品/获赞、简介等）。格式 :[>ccw用户ID。',
    run: async (arg, ctx = {}) => {
      const id = Number(String(arg || '').trim());
      if (!Number.isFinite(id) || id <= 0) return 'Error: 格式 :[>ccw用户ID';
      try {
        let info = null;
        const api = ctx.communityApi || communityApi;
        try { info = await api('GET', `/users/${id}`); } catch { /* 回退 Bot API */ }
        if (!info && typeof ctx.getUser === 'function') info = await ctx.getUser(id);
        if (!info) return '（没查到这个用户）';
        const u = info?.user || info || {};
        return JSON.stringify(u).slice(0, 4000);
      } catch (e) { return `Error: ${e.message}`; }
    },
  });

  /** :[>files —— 搜当前群文件（Bot API，不需要用户令牌） */
  tools.set('files', {
    description: '搜索当前群聊的文件（文件名关键字）。格式 :[>files关键词，留空列最近 20 个。有人问“群文件里有XX吗/帮我找文件”时用。',
    run: async (arg, ctx = {}) => {
      if (!ctx.conversationId) return 'Error: 缺少会话上下文';
      try {
        const fn = ctx.listGroupFiles || listGroupFiles;
        const data = await fn(ctx.conversationId, { q: String(arg || '').trim(), limit: 20 });
        const arr = Array.isArray(data) ? data : data?.items || data?.files || [];
        if (!arr.length) return '（没有找到群文件）';
        return JSON.stringify(arr.slice(0, 20).map((f) => ({
          id: f.id, 名称: f.name || f.file_name || f.filename || '', 大小: f.size ?? f.file_size,
          上传者: f.uploader_id ?? f.uploader?.id, 时间: f.created_at || f.createdAt,
          链接: f.url || f.download_url || undefined,
        })));
      } catch (e) { return `Error: ${e.message}`; }
    },
  });

  /** :[>teamup —— 在 GameJam 组队中心搜索队友/项目（需要用户令牌） */
  tools.set('teamup', {
    description: '在 KukeChat GameJam 组队中心搜索正在找队友的人或项目，帮群友找搭子。格式 :[>teamup关键词（如 Unity、美术、音效），留空看广场。',
    run: async (arg, ctx = {}) => {
      try {
        const api = ctx.communityApi || communityApi;
        const data = await api('GET', '/teamup/profiles', {
          query: { scope: 'square', search: String(arg || '').trim(), sort: 'hot', limit: 10 },
        });
        const arr = Array.isArray(data) ? data : data?.items || data?.profiles || [];
        if (!arr.length) return '（组队中心没搜到匹配的人）';
        return JSON.stringify(arr.slice(0, 10)).slice(0, 4000);
      } catch (e) { return `Error: ${e.message}`; }
    },
  });

  /** :[>square —— 动态广场（需要用户令牌） */
  tools.set('square', {
    description: '看 KukeChat 动态广场的最新/热门帖子，或按话题搜动态。格式 :[>square话题（留空看热门）。有人问“最近广场有什么/看看XX话题”时用。',
    run: async (arg, ctx = {}) => {
      try {
        const api = ctx.communityApi || communityApi;
        const data = await api('GET', '/posts/feed', {
          query: { scope: 'square', sort: 'hot', limit: 10, topic: String(arg || '').trim() || undefined },
        });
        const arr = Array.isArray(data) ? data : data?.items || data?.posts || [];
        if (!arr.length) return '（广场暂时没有动态）';
        return JSON.stringify(arr.slice(0, 10).map((p) => ({
          id: p.id, 作者: p.author?.nickname || p.author?.username || p.user?.nickname || p.user_id,
          内容: p.content || p.text, 话题: p.topic || p.topic_name,
          赞: p.like_count ?? p.likes, 评论: p.comment_count ?? p.comments,
        }))).slice(0, 4000);
      } catch (e) { return `Error: ${e.message}`; }
    },
  });

  /**
   * :[>stickers —— 搜本群表情包 + 发送者收藏的表情包（KukeChat 群表情功能，需要用户令牌）
   * 服务端源码：GET /conversations/{cid}/emojis（GroupEmojiRead: name+url）、GET /stickers/favorites
   */
  tools.set('stickers', {
    description: '搜本群的自定义表情包和收藏的表情包，按名字/关键词匹配。格式 :[>stickers关键词（留空=全部列出）。返回的 url 配 :[>sendSticker链接 可直接发到群里。想发某个梗图/表情时先用它找。',
    run: async (arg, ctx = {}) => {
      const kw = String(arg || '').trim().toLowerCase();
      try {
        const api = ctx.communityApi || communityApi;
        const parts = [];
        try {
          const emojis = await api('GET', `/conversations/${ctx.conversationId}/emojis`);
          const arr = Array.isArray(emojis) ? emojis : [];
          const hit = arr.filter((e) => !kw || String(e.name || '').toLowerCase().includes(kw));
          parts.push(`【本群表情包 ${hit.length}/${arr.length}】\n${hit.slice(0, 10).map((e) => `${e.name}：${e.url}`).join('\n') || '（无匹配）'}`);
        } catch (e) {
          parts.push(`【本群表情包不可用】${String(e.message).slice(0, 120)}`);
        }
        try {
          const favs = await api('GET', '/stickers/favorites');
          const arr = Array.isArray(favs) ? favs : [];
          parts.push(`【收藏表情包 ${arr.length}】\n${arr.slice(0, 10).map((s) => s.url).join('\n') || '（空）'}`);
        } catch (e) {
          parts.push(`【收藏表情包不可用】${String(e.message).slice(0, 120)}`);
        }
        return parts.join('\n\n').slice(0, 3800);
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>ccwsearch —— CCW 社区开放搜索（community-web.ccw.site，读取无需令牌）
   * 端点来自 open-ccw/ccw-api-api：es_student/search、emoji/all、post/search
   */
  tools.set('ccwsearch', {
    description: '搜 CCW 社区：学生（用户）、表情包、帖子。格式 :[>ccwsearch学生:关键词 / 表情:关键词 / 帖子:关键词，不带前缀就同时搜学生和表情包。表情包结果配 :[>sendSticker链接 能直接发群里（"找个XX表情包"就用它）。',
    run: async (arg, ctx = {}) => {
      const raw = String(arg || '').trim();
      const m = raw.match(/^(学生|表情|帖子)[:：\s]+(.+)$/);
      const type = m ? m[1] : '';
      const kw = (m ? m[2] : raw).trim();
      if (!kw) return 'Error: 格式 :[>ccwsearch[学生|表情|帖子:]关键词';
      const H = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159 Safari/537.36',
        'content-type': 'application/json',
        origin: 'https://www.ccw.site',
        referer: 'https://www.ccw.site/',
      };
      const doFetch = ctx._fetch || fetch;
      const post = async (path, body) => {
        const res = await doFetch(`https://community-web.ccw.site/${path}`, {
          method: 'POST', headers: H, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`CCW ${path} HTTP ${res.status}`);
        return j.body ?? j;
      };
      const parts = [];
      try {
        if (!type || type === '学生') {
          const r = await post('es_student/search', { keyword: kw });
          const arr = Array.isArray(r?.data) ? r.data : [];
          const lines = arr.slice(0, 5).map((s) => `${String(s.name || '').replace(/<\/?em>/g, '')}（CCW号 ${s.studentNumber}）：粉丝${s.followerCount ?? '?'} 作品${s.creationCount ?? '?'} · ${String(s.bio || '').slice(0, 40)}`);
          parts.push(`【CCW 学生 ${arr.length}】\n${lines.join('\n') || '（无匹配）'}`);
        }
        if (!type || type === '表情') {
          const all = await post('emoji/all', {});
          const arr = Array.isArray(all) ? all : [];
          const hit = arr.filter((e) => String(e.name || '').toLowerCase().includes(kw.toLowerCase()));
          parts.push(`【CCW 表情包 ${hit.length}/${arr.length}】\n${hit.slice(0, 8).map((e) => `${e.name}：${e.imageUrl}`).join('\n') || '（无匹配，可换近义关键词）'}`);
        }
        if (type === '帖子') {
          const r = await post('post/search', { keyword: kw });
          const arr = Array.isArray(r?.data) ? r.data : [];
          const lines = arr.slice(0, 5).map((p) => `${p.title || String(p.content || '').slice(0, 30)} · 作者 ${p.author?.name || p.author?.nickname || '?'}`);
          parts.push(`【CCW 帖子 ${arr.length}】\n${lines.join('\n') || '（无匹配）'}`);
        }
        return parts.join('\n\n').slice(0, 3800);
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * 管理员能力（机器人是群管理员时服务端才放行 _require_bot_staff）：
   * 禁言 / 踢人 / 审批入群申请。只该在明确被要求或明显违规时用。
   */
  tools.set('mute', {
    // 真实事故：用户说"禁言0.2"，模型写 :[>mute 694（没带分钟数）→ 服务端当成解禁，把人放了。
    // 所以省略分钟数必须报错，只有显式 0 才是解禁。
    description: '禁言/解禁一个群成员（你是管理员才能用）。禁言 :[>mute用户ID 分钟数（必须带分钟数，如 :[>mute694 10）；解禁 :[>mute用户ID 0。省略分钟数不会执行。只在群主/管理员明确要求或明显刷屏违规时用，别拿来玩笑。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.muteMember !== 'function') return 'Error: 缺少会话上下文';
      const parts = String(arg || '').trim().split(/\s+/);
      const userId = Number(parts[0]);
      const hasMinutes = parts.length >= 2 && parts[1] !== '';
      const minutes = Number(parts[1]);
      if (!Number.isFinite(userId) || userId <= 0) return 'Error: 格式 :[>mute用户ID 分钟数（0=解禁）';
      if (!hasMinutes || !Number.isFinite(minutes)) {
        return `Error: 禁言必须带分钟数（如 :[>mute${userId} 10）；要解禁才写 :[>mute${userId} 0`;
      }
      try {
        if (minutes > 0) {
          const r = await ctx.muteMember(userId, { muted: true, minutes });
          if (typeof r === 'string') return r;
          return `已禁言用户 ${userId} ${minutes} 分钟`;
        }
        const r = await ctx.muteMember(userId, { muted: false });
        if (typeof r === 'string') return r;
        return `已解除用户 ${userId} 的禁言`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  tools.set('kick', {
    description: '把一个成员移出本群（你是管理员才能用，动作很重）。格式 :[>kick用户ID。只在群主明确要求或严重违规时用；拿不准就先问一句。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.kickMember !== 'function') return 'Error: 缺少会话上下文';
      const userId = Number(String(arg || '').trim());
      if (!Number.isFinite(userId) || userId <= 0) return 'Error: 格式 :[>kick用户ID';
      try {
        const r = await ctx.kickMember(userId);
        if (typeof r === 'string') return r;
        return `已将用户 ${userId} 移出本群`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  tools.set('review', {
    description: '审批入群申请。格式：:[>review 列出待审批（含申请ID）；:[>review申请ID 同意 或 :[>review申请ID 拒绝 处理一条。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.listJoinRequests !== 'function' || typeof ctx.reviewJoinRequest !== 'function') {
        return 'Error: 缺少会话上下文';
      }
      const s = String(arg || '').trim();
      if (!s) {
        try {
          const list = await ctx.listJoinRequests();
          if (typeof list === 'string') return list;
          if (!Array.isArray(list) || !list.length) return '目前没有待审批的入群申请';
          return list.map((r) => `申请#${r.id} · 用户${r.user_id ?? r.user?.id ?? '?'}${r.request_note ? ` · 留言:${String(r.request_note).slice(0, 30)}` : ''}`).join('\n');
        } catch (e) {
          return `Error: ${e.message}`;
        }
      }
      const m = s.match(/^(\d+)\s*(同意|拒绝|approve|reject)?/i);
      if (!m) return 'Error: 格式 :[>review申请ID 同意/拒绝（或只写 :[>review 列出待审批）';
      const approved = /同|approve/i.test(m[2] || '');
      try {
        const r = await ctx.reviewJoinRequest(Number(m[1]), approved);
        if (typeof r === 'string') return r;
        return `申请 #${m[1]} 已${approved ? '同意' : '拒绝'}`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /** :[>groupInfo —— 当前群的基本信息（群名/公告/人数/进群方式） */
  tools.set('groupInfo', {    description: '获取当前群的基本信息：群名、简介、群公告、群人数、进群方式。有人问“这个群是干嘛的/群规是什么/多少人”时用。',
    run: async (_arg, ctx = {}) => {
      if (!ctx.conversationId) return 'Error: 缺少会话上下文';
      try {
        const info = await getGroupInfo(ctx.conversationId);
        if (!info) return '获取群信息失败：接口没有返回数据';
        return JSON.stringify({
          群名: info.title || '',
          简介: info.description || '',
          群公告: info.announcement || '',
          群人数: info.memberCount || 0,
          慢速模式秒数: info.slowModeSeconds || 0,
          进群方式: info.joinMode || '',
          进群问题: info.joinQuestion || '',
        });
      } catch (e) {
        return `获取群信息失败: ${e.message}`;
      }
    },
  });

  /** :[>members —— 群成员名单（昵称 + 角色/头衔） */
  tools.set('members', {
    description: '获取当前群的成员名单（id、昵称、群主/管理员、头衔），最多 60 人。有人问“群里都有谁/谁是管理员”，或需要按名字 @ 人时用。',
    run: async (_arg, ctx = {}) => {
      if (!ctx.conversationId) return 'Error: 缺少会话上下文';
      try {
        const list = await getMembers(ctx.conversationId);
        const selfId = ctx.botUserId != null ? Number(ctx.botUserId) : NaN;
        const usable = (Array.isArray(list) ? list : [])
          // 名单里会有机器人自己的账号（有时两个），@ 自己没意义
          .filter((m) => Number(m.user_id ?? m.user?.id) !== selfId)
          .slice(0, 60);
        const arr = usable.map((m) => {
          const u = m.user || {};
          const id = m.user_id ?? u.id ?? '';
          return {
            // id 用来 @ 人：<at id="643"/>；不带 id 的 <at/> 只会 @ 当前跟你说话的人
            id,
            昵称: m.nickname || u.nickname || u.display_name || u.username || `用户${id || '?'}`,
            角色: m.role === 'owner' ? '群主' : m.role === 'admin' ? '管理员' : '成员',
            ...(m.title ? { 头衔: m.title } : {}),
            ...(m.muted ? { 禁言: true } : {}),
          };
        });
        return arr.length ? JSON.stringify(arr) : '成员列表为空（接口没返回数据，别向群友解释这个问题）';
      } catch (e) {
        return `获取成员失败: ${e.message}`;
      }
    },
  });

  /**
   * :[>react —— 给一条消息点/取消表情回应（bot-api PATCH 权限内的能力）
   * 格式：:[>react消息ID 表情（表情留空 = 👍）
   */
  tools.set('react', {
    description: '给某条消息点表情回应（再点一次同一个表情=取消）。格式 :[>react消息ID 表情。消息ID 是记录/转写里 # 后面的那串长数字（如 #1573643），不是用户 id（用户 id 只有几百，点了必 404）。用在"给这条消息点个赞"这类请求上。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.toggleReaction !== 'function') return 'Error: 缺少会话上下文';
      const parts = String(arg || '').trim().split(/\s+/);
      const messageId = Number(parts[0]);
      // 只认 id 后面紧跟的第一个短词当表情；模型常把正文/`<msg/>` 也塞进同一个工具参数里
      // （实测 ":[>react 1573288 👍 <msg/> 傻不傻的…"），整段当表情会让 Kuke PATCH 返回 422。
      // 模型常写英文表情名（实测 ":[>react 1573714 thumbsup" → 服务端 422），统一映射
      const EMOJI_ALIASES = {
        thumbsup: '👍', thumbup: '👍', '+1': '👍', up: '👍',
        thumbsdown: '👎', '-1': '👎', down: '👎',
        heart: '❤️', love: '❤️', joy: '😂', laugh: '😂', fire: '🔥', hot: '🔥',
        clap: '👏', ok: '👌', think: '🤔', thinking: '🤔', cry: '😢', sob: '😭',
        angry: '😡', crown: '👑', party: '🎉', tada: '🎉', eyes: '👀', rose: '🌹',
      };
      const first = parts[1] || '';
      const alias = EMOJI_ALIASES[String(first).toLowerCase()];
      const emoji = alias
        || (first && first.length <= 8 && !/^[<:]/.test(first) ? first : '👍');
      if (!Number.isFinite(messageId) || messageId <= 0) return 'Error: 格式 :[>react消息ID 表情（消息ID 是记录里 # 后面的长数字，不是用户 id）';
      try {
        await ctx.toggleReaction(messageId, emoji);
        return `已回应 ${emoji}（消息 #${messageId}）`;
      } catch (e) {
        const msg = String(e.message || e);
        // 真实事故：模型拿用户 id（643）当消息 id → 404 Message not found，别让它一头雾水
        if (/404|not found|不存在/i.test(msg) && messageId < 10000) {
          return `Error: ${msg}（消息 #${messageId} 不存在——你给的大概率是用户 id；消息 id 是记录里 # 后面的长数字，如 #1573643）`;
        }
        return `Error: ${msg}`;
      }
    },
  });

  /**
   * :[>sendImage —— 下载一张网络图片并作为图片消息发到群里
   * 格式：:[>sendImagehttps://...(图片直链)。比 <img> 标签稳：服务端要求图片必须是本站上传的 url。
   */
  tools.set('sendImage', {
    description: '把一张网络图片发到群里。格式 :[>sendImage图片直链(png/jpg/gif，≤8MB)。写在正文里的外站图片链接客户端不一定渲染，用这个工具才稳。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.sendImageFromUrl !== 'function') return 'Error: 缺少会话上下文';
      const url = String(arg || '').trim();
      if (!/^https?:\/\//i.test(url)) return 'Error: 格式 :[>sendImage图片直链';
      try {
        await ctx.sendImageFromUrl(url);
        return '图片已发出';
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>sendSticker —— 下载网络图片并作为「表情包」发出（<sticker src> 元素，客户端按表情包渲染）
   */
  tools.set('sendSticker', {
    description: '把一张网络图片当表情包发到群里（比 sendImage 更像表情包、显示为小图）。格式 :[>sendSticker图片直链(png/jpg/gif，≤8MB)。有人说“发个表情包/斗图”时用。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.sendStickerFromUrl !== 'function') return 'Error: 缺少会话上下文';
      const url = String(arg || '').trim();
      if (!/^https?:\/\//i.test(url)) return 'Error: 格式 :[>sendSticker图片直链';
      try {
        await ctx.sendStickerFromUrl(url);
        return '表情包已发出';
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>recall —— 撤回自己刚发的一条消息（说错话止损）
   * 格式：:[>recall（撤回最近一条）或 :[>recall消息ID
   */
  tools.set('recall', {
    description: '撤回你自己刚发出的一条消息（发错了/说漏嘴时止损）。格式 :[>recall（撤回你最近发的一条）或 :[>recall消息ID。不能撤回别人的消息。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.recallMessage !== 'function') return 'Error: 缺少会话上下文';
      const s = String(arg || '').trim().replace(/^#/, '');
      let id;
      if (s) {
        id = Number(s);
        if (!Number.isFinite(id) || id <= 0) return 'Error: 格式 :[>recall 或 :[>recall消息ID';
      }
      try {
        const r = await ctx.recallMessage(id);
        if (typeof r === 'string') return r;
        return id ? `已撤回消息 #${id}` : '已撤回最近发出的消息';
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>history —— 翻这个群最近的聊天记录（走 GET /messages 的 before_id 分页能力）
   * 模型平时只能看到"当下这一批"，有了它就能回答"刚才你们聊了什么""谁说过xx"。
   */
  tools.set('history', {
    description: '翻最近群聊记录（默认 15 条，最多 50）。有人问"刚才聊了什么""谁之前说过xx""把上面的话接下去"时用。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.getHistory !== 'function') return 'Error: 缺少会话上下文';
      const n = Math.min(50, Math.max(1, Number(String(arg || '').trim()) || 15));
      const lines = await ctx.getHistory(n);
      return Array.isArray(lines) && lines.length ? lines.join('\n') : '（最近没有聊天记录）';
    },
  });

  /**
   * :[>thinking —— 调整自己的思考强度（fast / deep / max）
   * 结果只回给模型，不发群；只影响本群，不动别人。
   */
  tools.set('thinking', {
    description: '调整你自己下一轮的思考强度，参数只能写 fast / deep / max 之一。用户说“仔细想想/认真分析/别算错”就调 deep 或 max；嫌慢说“快点/简单说”就调回 fast。这是你自己的旋钮，不用告诉群友，也别解释这个工具。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.setThinking !== 'function') return 'Error: 缺少会话上下文';
      // 只取开头那个词：模型会把"已切到最深档"之类粘在参数后面
      const token = String(arg || '').trim().split(/[\s，,。.;；:：！!？?]/)[0];
      const en = token.match(/^(fast|deep|max)/i)?.[1];
      const raw = en || token;
      if (!raw) return 'Error: 缺少档位，格式 :[>thinkingdeep（可选 fast / deep / max）';
      const r = await ctx.setThinking(raw);
      if (!r.ok) return `未知档位“${raw}”，只能写 fast / deep / max`;
      if (r.unchanged) return `思考强度本来就是 ${r.level}`;
      return `思考强度已切到 ${r.level}（只影响你自己，群友看不到这条结果）`;
    },
  });

  /** :[>runPython —— 真正的 Python（Pyodide），复刻 Scratch 的 GandiPython 扩展 + python.py */
  tools.set('runPython', {
    description: '执行 Python 代码。**必须用 print() 输出结果**，只有 stdout 会被捕获返回。代码在受限 Pyodide 环境运行（无网络、无 input()）。',
    run: async (code) => pyRun(code, runPythonTimeout),
  });

  /** 执行形如 ":[>toolName参数" 的指令（ctx 传会话上下文，如 conversationId） */
  async function run(command, ctx = {}) {
    const cmd = String(command).trim();
    if (!cmd.startsWith(':[>')) return `<未定义的工具“${cmd}”>`;
    const rest = cmd.slice(3);
    const known = [...tools.keys()].sort((a, b) => b.length - a.length);
    const name = known.find((n) => rest === n || rest.startsWith(n));
    if (!name) return `<未定义的工具“${cmd}”>`;
    const arg = rest.slice(name.length);
    return tools.get(name).run(arg, ctx);
  }

  return { run, tools };
}

/** 把工具清单格式化成提示词片段（替代 {{TOOL_DEFINITIONS}} 的动态生成方式） */
export function formatToolDefinitions(runner) {
  return [...runner.tools.entries()]
    .map(([name, t]) => `:[>${name}\n${t.description}`)
    .join('\n\n') + '\n\n';
}

/**
 * 本地时区的当前时间字符串，形如 `2026-12-12T16:55:57.356`，
 * 附带星期与时区，避免模型把 UTC 当成当地时间。
 */
export function localTimeString(timezone = 'Asia/Shanghai') {
  const now = new Date();
  let base;
  try {
    // sv-SE 的格式恰好是 YYYY-MM-DD HH:mm:ss
    base = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    }).format(now).replace(' ', 'T');
  } catch {
    base = now.toISOString().slice(0, 19);
  }
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  let weekday = '';
  try {
    weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, weekday: 'long' }).format(now);
  } catch { /* 非法时区时忽略 */ }
  return `${base}.${ms} (${weekday ? weekday + ', ' : ''}${timezone})`;
}
