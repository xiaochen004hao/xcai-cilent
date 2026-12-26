import { runPython as pyRun } from './pyrunner.js';
import { humanizeMessageContent, senderLevelTag } from './format.js';

/**
 * 工具系统 —— 对应 Scratch 全局模块 define("ai.调用工具 %s")
 * 工具以 ":[>工具名" 开头，由机器人主循环从模型回复里切分出来。
 *
 * 设计原则（避免模型被一堆相近工具搞懵）：
 *  - 查人/发头像：user（完整资料，含头像链接）与 avatar（一步发头像）
 *  - 搜索统一入口：search（类型:关键词），覆盖 KukeChat 站内 + CCW 社区
 *  - 群内：members / groupInfo / history / files / getOnlineUsers
 *  - 图片/表情：stickers（找表情）→ sendImage / sendSticker（发）
 *  - 互动/管理：react / recall / mute / kick / review
 *  - 时间/计算/思考：getTime / runPython / thinking
 */

const CCW_WEB = 'https://community-web.ccw.site';
const CCW_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159 Safari/537.36',
  'content-type': 'application/json',
  origin: 'https://www.ccw.site',
  referer: 'https://www.ccw.site/',
};
const CCW_PROFILE_URL = (oid) => (oid ? `https://www.ccw.site/student/${encodeURIComponent(oid)}` : undefined);

/** 统一的 CCW 开放接口 POST（无需 token 的公开搜索） */
async function ccwOpenPost(path, body, doFetch = fetch) {
  const res = await doFetch(`${CCW_WEB}/${path}`, {
    method: 'POST', headers: CCW_HEADERS, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`CCW ${path} HTTP ${res.status}`);
  return j.body ?? j;
}

function stripHtml(s) {
  return String(s ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/** 按上游接口长度上限截断（各接口 limit 不同：组队 search 80、用户/群/消息 100…），避免 422 */
function clampStr(s, max) {
  const str = String(s ?? '');
  const n = Number(max) > 0 ? Number(max) : 0;
  return n && str.length > n ? str.slice(0, n) : str;
}

const CCW_DETAIL_URL = (oid) => (oid ? `https://www.ccw.site/detail/${encodeURIComponent(oid)}` : undefined);

function shortTime(iso, timezone = 'Asia/Shanghai') {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d).replace(/\//g, '-');
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function putIf(obj, key, val) {
  if (val !== undefined && val !== null && val !== '') obj[key] = val;
}

/** 把 Bot API / 社区接口返回的用户对象整理成模型好读的中文资料卡 */
export function userCard(raw, fallbackId = null) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const u = r.user && typeof r.user === 'object' ? { ...r.user } : r;
  const online = r.online !== undefined ? Boolean(r.online)
    : (u.online !== undefined ? Boolean(u.online)
      : (u.presence_status ? u.presence_status === 'online' : undefined));
  const id = u.id ?? u.user_id ?? fallbackId ?? undefined;
  const out = {};
  putIf(out, 'id', id);
  putIf(out, '昵称', u.nickname || u.display_name || u.name);
  putIf(out, '用户名', u.username);
  putIf(out, '在线', online);
  putIf(out, '正在做', u.presence_text || (u.presence_status === 'busy' ? '忙碌' : undefined));
  putIf(out, '账号等级', u.account_level);
  putIf(out, '简介', u.bio);
  putIf(out, '头衔', u.profile_title);
  putIf(out, '签名', u.profile_tagline);
  putIf(out, '位置', u.profile_location);
  putIf(out, '兴趣', u.profile_interests);
  // 头像：要头像/发头像就用这两个链接
  putIf(out, '头像', u.avatar_url);
  putIf(out, 'CCW头像', u.ccw_avatar_url && u.ccw_avatar_url !== u.avatar_url ? u.ccw_avatar_url : undefined);
  const oid = u.ccw_student_oid || u.ccwid;
  putIf(out, 'ccwid', oid);
  putIf(out, 'CCW主页', CCW_PROFILE_URL(oid));
  putIf(out, 'ccw昵称', u.ccw_name);
  putIf(out, 'ccw粉丝', u.ccw_follower_count);
  putIf(out, 'ccw关注', u.ccw_following_count);
  putIf(out, 'ccw获赞', u.ccw_like_count);
  putIf(out, 'ccw收藏', u.ccw_favorite_count);
  putIf(out, 'ccw评论', u.ccw_comment_count);
  putIf(out, 'ccw作品', u.ccw_creation_count);
  putIf(out, 'ccw浏览', u.ccw_view_count);
  putIf(out, '资料获赞', u.profile_like_count);
  putIf(out, '心意值', u.charm);
  putIf(out, '风纪委员', u.jury_badge);
  putIf(out, '生日', u.birthday);
  if (u.is_birthday_today) out.今天生日 = true;
  putIf(out, '注册时间', u.created_at ? String(u.created_at).slice(0, 10) : undefined);
  if (u.is_bot) out.机器人 = true;
  if (u.platform_role && u.platform_role !== 'user') out.平台角色 = u.platform_role;
  return out;
}

/** KukeChat 社区接口错误的人话解释（没有用户令牌时给出可执行提示） */
function explainCommunityError(e) {
  const msg = String(e?.message || e || '');
  if (/未配置|令牌|token|401|403/i.test(msg)) {
    return '（需要 KukeChat 用户令牌，当前不可用：请配置 XCAI_KUKE_USERNAME/XCAI_KUKE_PASSWORD 或 XCAI_KUKE_USER_TOKEN）';
  }
  return `（${msg.slice(0, 160)}）`;
}

/** 注册工具并返回执行器 */
export function createToolRunner({
  getOnlineUsers = async () => '[]',
  getGroupInfo = async () => null,
  getMembers = async () => [],
  getUser = null,
  listGroupFiles = async () => [],
  communityApi = async () => { throw new Error('当前未配置 KukeChat 用户令牌'); },
  runPythonTimeout = 2000,
  timezone = 'Asia/Shanghai',
} = {}) {
  const tools = new Map();

  /** 调 KukeChat 用户态社区接口（GET） */
  async function kukeGet(ctx, path, query) {
    const api = ctx.communityApi || communityApi;
    return api('GET', path, query ? { query } : {});
  }

  /** 查单用户：先 Bot API getUser（含完整公开资料），失败再退社区 /users/{id} */
  async function fetchUserById(ctx, id) {
    const getUserFn = ctx.getUser || getUser;
    if (typeof getUserFn === 'function') {
      try {
        const r = await getUserFn(id);
        if (r && (r.user || r.id != null || r.nickname)) return { user: r.user || r, online: r.online, raw: r };
      } catch { /* 回退社区接口 */ }
    }
    try {
      const r = await kukeGet(ctx, `/users/${id}`);
      if (r) return { user: r.user || r, online: (r.user || r).presence_status === 'online', raw: r };
    } catch { /* 查不到 */ }
    return null;
  }

  /**
   * 把「用户ID / 昵称 / 用户名 / @昵称 / CCW号」解析成一个完整用户。
   * 顺序：CCW oid → 用户ID → 本群成员里按昵称/用户名/群昵称查 → 全站用户搜索 → 本群成员搜索接口
   */
  async function resolveUser(rawArg, ctx = {}, { allowOid = false } = {}) {
    const s = String(rawArg ?? '').trim().replace(/^[@＠]/, '').replace(/[，,。.!！?？;；~～]+$/, '').trim();
    if (!s) return { notFound: true, query: '' };
    // 1) CCW oid（24 位十六进制）
    if (allowOid && /^[0-9a-f]{24}$/i.test(s)) {
      try {
        const card = await kukeGet(ctx, `/ccw/users/${s}`);
        if (card) return { ccwCard: card, user: card.user || null, online: card.online, via: 'ccw-oid', oid: s, id: card.user?.id };
      } catch { /* 继续 */ }
    }
    // 2) 纯数字：用户 ID（少数人会把 CCW 学生号/QQ 号写进来，先按用户 ID 查，失败再全站搜）
    if (/^\d+$/.test(s)) {
      const id = Number(s);
      const hit = await fetchUserById(ctx, id);
      if (hit) return { ...hit, id, via: 'id' };
    }
    // 3) 本群成员（Bot API，无需用户令牌）：先精确再模糊
    let members = [];
    try {
      if (ctx.conversationId != null) members = await getMembers(ctx.conversationId);
    } catch { /* 忽略 */ }
    const norm = s.toLowerCase();
    const memberNameOf = (m) => {
      const u = m.user || {};
      return [m.nickname, m.remark, u.nickname, u.username, u.display_name, m.nickname || ''].filter(Boolean).map((x) => String(x).trim());
    };
    if (Array.isArray(members) && members.length) {
      const exactM = members.find((m) => memberNameOf(m).some((x) => x.toLowerCase() === norm));
      const fuzzyM = exactM || members.find((m) => memberNameOf(m).some((x) => x.toLowerCase().includes(norm)));
      if (fuzzyM) {
        const uid = fuzzyM.user_id ?? fuzzyM.user?.id ?? fuzzyM.id;
        const got = uid != null ? await fetchUserById(ctx, uid) : null;
        const merged = { ...(fuzzyM.user || {}), ...((got && got.user) || {}) };
        if (uid != null) merged.id = merged.id ?? uid;
        return { user: merged, online: got?.online ?? (merged.presence_status === 'online'), raw: got?.raw, id: uid, member: fuzzyM, via: 'member' };
      }
    }
    // 4) 全站用户搜索（用户令牌接口）
    let list = [];
    let searchErr = null;
    try {
      list = await kukeGet(ctx, '/users/search', { q: s });
    } catch (e) { searchErr = e; }
    if (Array.isArray(list) && list.length) {
      const exact = list.find((u) => [u.nickname, u.username, u.name, u.ccw_name].some((x) => String(x || '').trim().toLowerCase() === norm));
      const fuzzy = exact || list.find((u) => [u.nickname, u.username, u.name, u.ccw_name].some((x) => String(x || '').trim().toLowerCase().includes(norm)));
      const pick = fuzzy || list[0];
      const uid = pick.id;
      let full = pick;
      const got = uid != null ? await fetchUserById(ctx, uid) : null;
      if (got?.user) full = { ...pick, ...got.user };
      return {
        user: full, online: pick.presence_status === 'online' || got?.online, raw: got?.raw, id: uid, via: exact ? 'search-exact' : 'search',
        candidates: exact ? undefined : list.slice(0, 6).map((u) => ({ id: u.id, 昵称: u.nickname || u.name, 用户名: u.username })),
        weakMatch: !exact && !fuzzy,
      };
    }
    // 5) 社区成员搜索兜底（有些群成员只在成员接口里）
    try {
      if (ctx.conversationId != null) {
        const ms = await kukeGet(ctx, `/conversations/${ctx.conversationId}/members/search`, { q: s, limit: 5 });
        if (Array.isArray(ms) && ms.length) {
          const m = ms[0];
          const uid = m.user_id ?? m.user?.id;
          const got = uid != null ? await fetchUserById(ctx, uid) : null;
          const merged = { ...(m.user || {}), ...((got && got.user) || {}) };
          if (uid != null) merged.id = merged.id ?? uid;
          return { user: merged, online: got?.online ?? (merged.presence_status === 'online'), id: uid, member: m, via: 'member-search', candidates: ms.length > 1 ? ms.slice(1, 5).map((x) => ({ id: x.user_id ?? x.user?.id, 昵称: x.nickname || x.user?.nickname })) : undefined };
        }
      }
    } catch { /* 忽略 */ }
    // 6) 模型把整句说明粘在参数后（:[>user小明 帮我查一下）：整串查不到时退回第一个词再找一次
    const first = s.split(/\s+/)[0];
    if (first && first !== s) return resolveUser(first, ctx, { allowOid });
    return { notFound: true, query: s, searchErr };
  }

  /**
   * :[>getTime —— 当前时间（本地时区，格式与原版一致：2026-12-12T16:55:57.356）
   */
  tools.set('getTime', {
    description: '获取当前时间（本地时区，格式 2026-12-12T16:55:57.356）',
    run: async () => localTimeString(timezone),
  });

  /** :[>getOnlineUsers —— 全平台在线用户（人数 + 名单） */
  tools.set('getOnlineUsers', {
    description: '获取当前整个聊天系统（全平台）的在线用户：人数 + 名单（id、昵称、用户名、头衔、正在做什么、是否机器人）',
    run: async () => {
      try {
        const users = await getOnlineUsers();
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
        const brief = list.map((u) => {
          const o = {};
          putIf(o, 'id', u.id);
          putIf(o, 'nickname', u.nickname || u.username);
          putIf(o, 'username', u.username);
          putIf(o, 'title', u.profile_title);
          putIf(o, 'status', u.presence_text);
          putIf(o, '账号等级', u.account_level);
          putIf(o, 'ccwid', u.ccw_student_oid);
          if (u.is_bot) o.bot = true;
          return o;
        });
        return `当前在线 ${count} 人: ${JSON.stringify(brief)}`;
      } catch (e) {
        return `获取在线用户失败: ${e.message}`;
      }
    },
  });

  /**
   * :[>user —— 查一个人的完整资料（ID / 昵称 / 用户名都行）
   * 关键：返回里带「头像」「CCW头像」链接——要发头像可以直接把链接交给 :[>sendImage，或用 :[>avatar 一步到位。
   */
  tools.set('user', {
    description: '查一个人（昵称/用户名/用户ID 都行）的完整资料：昵称、ID、用户名、头像链接（头像/CCW头像）、在线状态、正在做什么、账号等级、简介/头衔/签名/位置/兴趣、CCW 号与粉丝/作品/获赞/浏览、资料获赞、心意值、风纪委员、注册时间。要把某人的头像发到群里：用 :[>avatar昵称或ID 一步到位，或 :[>user昵称得到 头像 链接后 :[>sendImage头像链接。',
    run: async (arg, ctx = {}) => {
      const raw = String(arg || '').trim();
      if (!raw) return 'Error: 格式 :[>user昵称或用户ID（昵称/用户名/ID 都行）';
      try {
        const r = await resolveUser(raw, ctx);
        if (r.notFound || !r.user) {
          const hint = r.searchErr ? `；全站搜索不可用${explainCommunityError(r.searchErr)}` : '';
          return `没找到用户「${raw}」${hint}。可以先用 :[>search用户${raw} 搜一下昵称或用户名。`;
        }
        const card = userCard({ user: r.user, online: r.online }, r.id);
        if (r.member) {
          putIf(card, '群内角色', r.member.role === 'owner' ? '群主' : r.member.role === 'admin' ? '管理员' : r.member.role === 'member' ? '成员' : r.member.role);
          putIf(card, '群内头衔', r.member.title);
          putIf(card, '群等级', r.member.level);
          putIf(card, '群昵称', r.member.nickname || r.member.remark);
          if (r.member.muted) card.已禁言 = true;
        }
        if (r.candidates && r.candidates.length) {
          card.其他同名候选 = r.candidates;
          card.提示 = r.weakMatch
            ? '没有昵称/用户名完全匹配的人，上面只是全站搜索返回的第一个（可能不是同一个人）；要用候选里的用户ID 再查才准。'
            : '昵称没有完全匹配，上面是相似度最高的一个；要精确查某个人请用候选里的用户ID。';
        }
        return JSON.stringify(card);
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>avatar —— 把某人的头像直接发到群里（查资料 → 取头像 → 发图片，一步到位）
   */
  tools.set('avatar', {
    description: '把某个人的头像直接发到群里（自动按昵称/用户名/用户ID/CCW号找头像并发送）。格式 :[>avatar昵称或用户ID。群友说"把XX头像发出来/发一下他的头像"时用这个，一步到位，不用自己拼链接。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.sendImageFromUrl !== 'function') return 'Error: 缺少会话上下文';
      const raw = String(arg || '').trim();
      if (!raw) return 'Error: 格式 :[>avatar昵称或用户ID';
      try {
        const r = await resolveUser(raw, ctx);
        if (r.notFound || !r.user) {
          // 退一步：直接把 raw 当作图片直链/站内头像地址发
          if (/^https?:\/\//i.test(raw)) {
            await ctx.sendImageFromUrl(raw);
            return `已把头像图片发到群里：${raw}`;
          }
          return `没找到用户「${raw}」，发不了头像（可以先用 :[>search用户${raw} 搜一下）`;
        }
        const card = userCard({ user: r.user, online: r.online }, r.id);
        const url = card.头像 || card.CCW头像;
        if (!url) return `查到了「${card.昵称 || raw}」（ID ${card.id ?? '?'}），但资料里没有头像链接`;
        if (r.weakMatch) {
          // 只搜到不相关的人：别把别人的头像发出去
          const cands = (r.candidates || []).map((c) => `「${c.昵称}」#${c.id}`).join('、');
          return `没有找到叫「${raw}」的人（全站搜索只返回了：${cands || '无'}）。确认一下昵称或用户ID；要发别人的头像请说准确名字。`;
        }
        await ctx.sendImageFromUrl(url);
        return `已把「${card.昵称 || raw}」（ID ${card.id ?? '?'}）的头像发到群里：${url}`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /** :[>ccw —— 某人的 CCW 名片（正在玩/创作什么、好友关系、共同好友/群） */
  tools.set('ccw', {
    description: '查某人的 CCW 社区名片：CCW 号、CCW 昵称、头像、正在玩/正在创作什么（activity）、好友关系、共同好友数、共同群数、CCW 粉丝/作品数据。格式 :[>ccw昵称/用户ID/CCW号。',
    run: async (arg, ctx = {}) => {
      const raw = String(arg || '').trim();
      if (!raw) return 'Error: 格式 :[>ccw昵称或用户ID或CCW号';
      try {
        const r = await resolveUser(raw, ctx, { allowOid: true });
        if (r.notFound) return `没找到用户「${raw}」`;
        let oid = r.oid || r.ccwCard?.ccw_oid;
        if (!oid && r.user) oid = r.user.ccw_student_oid || r.user.ccwid;
        if (!oid) {
          const name = r.user?.nickname || raw;
          return `${name} 没有绑定 CCW 账号（CCW 号为空）`;
        }
        let card = r.ccwCard;
        if (!card) {
          try { card = await kukeGet(ctx, `/ccw/users/${oid}`); } catch (e) {
            return `查不到 CCW 名片${explainCommunityError(e)}`;
          }
        }
        const u = r.user || card?.user || {};
        const out = {
          ccw_name: u.ccw_name || u.nickname || r.user?.ccw_name || card?.user?.nickname,
          CCW号: oid,
          昵称: u.nickname || r.user?.ccw_name || card?.user?.nickname,
          用户ID: r.id ?? u.id,
          用户名: u.username,
          CCW主页: CCW_PROFILE_URL(oid),
          头像: u.avatar_url || u.avatar,
          CCW头像: u.ccw_avatar_url,
          CCW昵称: u.ccw_name,
          CCW粉丝: u.ccw_follower_count,
          CCW作品: u.ccw_creation_count,
          CCW获赞: u.ccw_like_count,
          简介: u.bio || u.ccw_bio,
        };
        const c = card || {};
        putIf(out, '有没有CCW账号', c.has_account);
        putIf(out, '在线', c.online ?? (u.presence_status === 'online'));
        if (c.activity) {
          out.正在做 = {
            类型: { play: '在玩', create: '在创作', read: '在看' }[c.activity.kind] || c.activity.kind,
            内容: c.activity.title,
            链接: c.activity.ccw_oid ? `https://www.ccw.site/detail/${c.activity.ccw_oid}` : undefined,
            封面: c.activity.cover_url || undefined,
          };
        }
        putIf(out, '好友关系', { self: '自己', friend: '好友', outgoing: '已发送申请', incoming: '对方申请中', none: '不是好友' }[c.friendship] || c.friendship);
        putIf(out, '共同好友数', c.mutual_friend_count);
        putIf(out, '共同群数', c.mutual_group_count);
        return JSON.stringify(out);
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>search —— 统一搜索入口（KukeChat 站内 + CCW 社区）
   * 格式：:[>search类型:关键词（冒号/空格可省略）
   * 类型：用户 | 成员 | 群 | 消息 | 动态 | 话题 | 机器人 | 组队 | 学生 | 帖子 | 表情 | 作品 | 创作者 | 热词 | 社区
   * 不带类型：同时搜 站内用户 + 站内动态 + CCW 学生 + CCW 帖子 + CCW 作品
   */
  tools.set('search', {
    description: '统一搜索（KukeChat 站内 + CCW 社区）。格式 :[>search类型:关键词，类型可省略（省略时同时搜站内用户、动态、CCW 学生/帖子/作品）。类型：用户、成员、群、消息、动态、话题、机器人、组队(GameJam 组队中心，留空还带当前活动/技能分布)、学生(CCW 用户)、帖子(CCW 帖子)、表情(CCW 表情包直链)、作品(CCW 作品按标题搜；留空=热门；作品作者:昵称=某作者作品；作品精选/作品潜力=CCW 榜单)、作品详情(作品号→全资料+热门评论)、创作者/大佬(CCW 创作者榜)、推荐作者(CCW 官方推荐创作者)、星球(CCW 话题圈)、热词、社区(社区速览)、动态详情(动态ID→全文+评论)、上下文(消息ID→前后文)、精华(本群精华)、公告(群公告列表)、站公告(全站官方公告)、排行榜(群活跃/等级/发言/签到)、账号等级(账号等级榜/某人账号等级，和群等级不同)、任务(群任务/待办)、收藏(本群收藏消息)、礼物、商品、签到(本群打卡)、文件(群文件)、群表情(本群表情包)、聊天记录(跨群全局搜聊天记录)。关键词只写词本身，别在参数后接解释。例：:[>search用户小明 / :[>search作品联机枪战 / :[>search作品详情6295fa855831fa49f7fa592a / :[>search动态详情1752 / :[>search上下文1637082 / :[>search排行榜发言 / :[>search社区',
    run: async (arg, ctx = {}) => {
      const raw = String(arg || '').trim();
      if (!raw) return 'Error: 格式 :[>search类型:关键词（类型：用户/成员/群/消息/聊天记录/动态/话题/机器人/组队/学生/帖子/表情/作品/作品详情/创作者/推荐作者/星球/热词/社区/动态详情/上下文/精华/公告/站公告/排行榜/账号等级/任务/收藏/礼物/商品/签到/文件/群表情；不带类型则综合搜索）';
      const tm = raw.match(/^(聊天记录|账号等级|站公告|作品评论|作品详情|推荐作者|动态详情|排行榜|创作者|大佬|机器人|作品|群表情|用户|成员|群|消息|动态|话题|组队|学生|帖子|表情|星球|热词|社区|上下文|精华|公告|任务|收藏|礼物|商品|签到|文件)[:：\s]*([\s\S]*)$/);
      const type = tm ? (tm[1] === '大佬' ? '创作者' : tm[1]) : '综合';
      const body = (tm ? tm[2] : raw).trim();
      const doFetch = ctx._fetch || fetch;
      const safe = async (fn) => {
        try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: e }; }
      };

      /**
       * 提取「纯关键词」：模型常把整句解释/括号备注粘在参数后面
       * （实测 :[>search组队:GameJam （刚才搜到的放着）广场上还挂着… → 422 String at most 80 chars）。
       * 规则：只取第一行 → 引号包裹取引号内 → 去掉（…）/(...) 备注 → 截到第一个空白或句读标点。
       */
      const cleanKeyword = (text, maxLen = 40) => {
        let s = String(text || '').split(/\r?\n/)[0].trim();
        if (!s) return '';
        const q = s.match(/^[「『“"'‘]([^」』”"'’]+)[」』”"'’]/);
        if (q) return clampStr(q[1].trim(), maxLen);
        s = s.replace(/[（(][^）)]*[）)]/g, ' ').trim();
        s = s.split(/[\s。！？!?；;，,、]/)[0].trim();
        return clampStr(s.replace(/^[:：]+/, '').replace(/[.。!！?？~～]+$/, ''), maxLen);
      };

      const fmtUserHit = (u) => {
        const o = { id: u.id, 昵称: u.nickname || u.name, 用户名: u.username };
        putIf(o, '头像', u.avatar_url);
        putIf(o, 'CCW号', u.ccw_student_oid);
        putIf(o, 'CCW粉丝', u.ccw_follower_count);
        putIf(o, 'CCW作品', u.ccw_creation_count);
        putIf(o, '在线', u.presence_status === 'online' ? true : undefined);
        putIf(o, '简介', u.bio ? String(u.bio).slice(0, 40) : undefined);
        return o;
      };
      const searchKukeUsers = async (kw, limit = 6) => {
        const q = clampStr(kw, 100);
        try {
          const list = await kukeGet(ctx, '/users/search', { q });
          const arr = Array.isArray(list) ? list : (list?.items || list?.users || []);
          if (!arr.length) return `（没有找到昵称/用户名包含「${q}」的用户）`;
          return JSON.stringify(arr.slice(0, limit).map(fmtUserHit));
        } catch (e) {
          // 没有用户令牌时退化：在本群成员里按昵称/用户名/群昵称匹配
          if (ctx.conversationId == null) throw e;
          const all = await getMembers(ctx.conversationId);
          const n = String(q || '').toLowerCase();
          const hits = (Array.isArray(all) ? all : []).filter((m) => {
            const u = m.user || {};
            return [m.nickname, m.remark, u.nickname, u.username, u.bio].some((x) => String(x || '').toLowerCase().includes(n));
          }).slice(0, limit);
          if (!hits.length) return `（全站用户搜索不可用${explainCommunityError(e)}；本群成员里也没有匹配「${q}」的）`;
          return JSON.stringify(hits.map((m) => fmtUserHit(m.user || { id: m.user_id, nickname: m.nickname })));
        }
      };
      const searchKukeGroups = async (kw) => {
        const q = clampStr(kw, 100);
        const list = await kukeGet(ctx, '/conversations/groups/search', { q });
        const arr = Array.isArray(list) ? list : (list?.items || []);
        if (!arr.length) return `（没有搜到包含「${q}」的群）`;
        return JSON.stringify(arr.slice(0, 8).map((g) => {
          const o = { 群号: g.id, 群名: g.display_title || g.title || g.name };
          putIf(o, '简介', g.description ? String(g.description).slice(0, 60) : undefined);
          putIf(o, '人数', g.member_count);
          putIf(o, '已加入', g.joined);
          putIf(o, '进群方式', g.join_mode);
          return o;
        }));
      };
      const searchMembers = async (kw) => {
        const limit = 12;
        const q = clampStr(kw, 100);
        let arr = null;
        try {
          const ms = await kukeGet(ctx, `/conversations/${ctx.conversationId}/members/search`, { q, limit });
          if (Array.isArray(ms)) arr = ms;
        } catch { /* Bot API 成员表兜底 */ }
        if (!arr) {
          const all = await getMembers(ctx.conversationId);
          const n = String(q || '').toLowerCase();
          arr = (Array.isArray(all) ? all : []).filter((m) => {
            const u = m.user || {};
            return !n || [m.nickname, m.remark, m.title, u.nickname, u.username, u.bio].some((x) => String(x || '').toLowerCase().includes(n));
          }).slice(0, limit);
        }
        if (!arr.length) return `（本群没有匹配「${kw}」的成员）`;
        const selfId = ctx.botUserId != null ? Number(ctx.botUserId) : NaN;
        return JSON.stringify(arr.slice(0, limit).map((m) => {
          const u = m.user || {};
          const uid = m.user_id ?? u.id ?? m.id;
          const o = { 用户ID: uid, 昵称: u.nickname || m.nickname || m.remark || `用户${uid ?? '?'}` };
          putIf(o, '群昵称', m.nickname || undefined);
          putIf(o, '备注', m.remark);
          putIf(o, '用户名', u.username);
          putIf(o, '角色', m.role === 'owner' ? '群主' : m.role === 'admin' ? '管理员' : '成员');
          putIf(o, '头衔', m.title);
          putIf(o, '群等级', m.level);
          putIf(o, '账号等级', u.account_level);
          putIf(o, 'CCW号', u.ccw_student_oid);
          putIf(o, 'CCW粉丝', u.ccw_follower_count);
          putIf(o, '简介', u.bio ? String(u.bio).slice(0, 40) : undefined);
          putIf(o, '头像', u.avatar_url);
          if (m.muted) o.禁言中 = true;
          if (Number(uid) === selfId) o.是机器人自己 = true;
          return o;
        }));
      };
      const searchMessages = async (kw, extra = '') => {
        // 语法：[类别:]关键词 [@用户ID|@昵称]；没有关键词时按发送者/类别列出
        // 只取第一行、去括号备注、截到句末标点：模型常把整段正文粘在参数后面
        let rest = String(kw || '').split(/\r?\n/)[0]
          .replace(/[（(][^）)]*[）)]/g, ' ')
          .split(/[。！？!?；;]/)[0].trim();
        let category = 'all';
        const catMap = { 图片: 'image', 图: 'image', 表情: 'sticker', 语音: 'voice', 链接: 'link', 文本: 'text' };
        const cm = rest.match(/^(图片|图|表情|语音|链接|文本)[:：\s]+([\s\S]+)$/);
        if (cm) { category = catMap[cm[1]]; rest = cm[2].trim(); }
        let senderId = null;
        // 发送者过滤写法：[>search消息关键词 @643]、[>search消息头像 @XiaoChen002Hao]、[>search消息@643 关键词]
        const parseSender = (tok) => {
          const w = String(tok).replace(/^[@＠]/, '');
          if (/^\d+$/.test(w)) return Promise.resolve(Number(w));
          return resolveUser(w, ctx).then((r) => (r && !r.notFound && r.id != null ? Number(r.id) : null)).catch(() => null);
        };
        const lead = rest.match(/^[@＠]([^\s]+)\s+([\s\S]+)$/);
        if (lead) {
          const got = await parseSender(lead[1]);
          if (got != null) { senderId = got; rest = lead[2].trim(); }
        } else {
          const only = rest.match(/^[@＠]([^\s]+)$/);
          if (only) {
            const got = await parseSender(only[1]);
            if (got != null) { senderId = got; rest = ''; }
          } else {
            // @发送者可以出现在末尾，也可以被后面粘上的说明文字包住（取第一个 @token 尝试解析）
            const sm = rest.match(/\s+[@＠]([^\s，,。！？!?；;]+)/);
            if (sm) {
              const got = await parseSender(sm[1]);
              if (got != null) {
                senderId = got;
                rest = `${rest.slice(0, sm.index)} ${rest.slice(sm.index + sm[0].length)}`.trim();
              }
            }
          }
        }
        // 去掉 @ 之后剩下的说明文字：关键词只取第一个词（模型常把整句正文接在参数后面）
        rest = clampStr(String(rest).split(/\s+/)[0] || '', 100).replace(/[，,。.!！?？~～]+$/, '');
        let senderName = '';
        if (senderId != null) {
          const hit = await fetchUserById(ctx, senderId).catch(() => null);
          const u = hit?.user || {};
          senderName = u.nickname || u.username || '';
        }
        void extra;
        if (!rest && !senderId && category === 'all') {
          return 'Error: 格式 :[>search消息关键词 [@用户ID或@昵称]（也可以加前缀 图片:/表情:/语音:/链接:）';
        }
        const query = { q: rest || undefined, category, limit: 10 };
        if (senderId != null) query.sender_id = senderId;
        const fmtHit = (m) => {
          const sender = m.sender_display_name || m.sender?.nickname || `用户${m.sender_id ?? '?'}`;
          const body = humanizeMessageContent(m).replace(/\s+/g, ' ').slice(0, 160);
          const o = { id: m.id, 时间: shortTime(m.created_at, timezone), 发送者: sender, 发送者ID: m.sender_id, 内容: body };
          putIf(o, '发送者头衔', m.sender_title);
          putIf(o, '群等级', m.sender_level);
          putIf(o, '账号等级', m.sender?.account_level);
          return o;
        };
        try {
          const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/messages/search`, query);
          const items = Array.isArray(data?.items) ? data.items : [];
          if (!items.length) return `（本群没有找到匹配的消息${rest ? `：${rest}` : ''}${senderId ? `（发送者 ${senderId}）` : ''}）`;
          const lines = items.map((it) => fmtHit(it.message || it));
          return JSON.stringify({ 匹配总数: data?.total ?? lines.length, 还有更多: Boolean(data?.has_more), 结果: lines }).slice(0, 3800);
        } catch (e) {
          // 没有用户令牌时退化：优先用 Bot API 拉最近 100 条消息（能拿到类型/引用/红包），
          // 再不行才退到 ctx.getHistory 的文本行本地筛选
          if (typeof ctx.getMessages === 'function') {
            try {
              const rawMsgs = await ctx.getMessages(100);
              if (Array.isArray(rawMsgs)) {
                const n = String(rest || '').toLowerCase();
                const catTest = (m) => {
                  if (category === 'all') return true;
                  const t = String(m.type || 'text').toLowerCase();
                  const body = String(m.content || '');
                  if (category === 'text') return (t === 'text' || t === 'markdown') && !/<(img|sticker|audio|file)\b/i.test(body);
                  if (category === 'sticker') return t === 'sticker' || Boolean(m.metadata?.sticker) || /<sticker\b/i.test(body);
                  if (category === 'image') return t === 'image' || /<img\b/i.test(body);
                  if (category === 'voice') return t === 'voice' || /<audio\b/i.test(body);
                  if (category === 'link') return /https?:\/\//.test(body);
                  return true;
                };
                const hit = rawMsgs.filter((m) => {
                  if (!m || m.recalled_at) return false;
                  if (senderId != null && Number(m.sender_id ?? m.sender?.id) !== Number(senderId)) return false;
                  if (!catTest(m)) return false;
                  if (!n) return true;
                  return `${m.content || ''} ${m.sender_display_name || ''}`.toLowerCase().includes(n) || humanizeMessageContent(m).toLowerCase().includes(n);
                }).slice(-15).map((m) => {
                  const o = {
                    id: m.id,
                    时间: shortTime(m.created_at, timezone),
                    发送者: m.sender_display_name || m.sender?.nickname || `用户${m.sender_id ?? '?'}`,
                    内容: stripHtml(humanizeMessageContent(m)).slice(0, 180),
                  };
                  putIf(o, '群等级', m.sender_level);
                  return o;
                });
                if (hit.length) return JSON.stringify({ 来源: 'Bot API 最近 100 条本地筛选', 结果: hit }).slice(0, 3600);
                return `（消息搜索接口不可用${explainCommunityError(e)}；最近 100 条消息里也没找到匹配的）`;
              }
            } catch { /* 继续退到文本行 */ }
          }
          if (typeof ctx.getHistory !== 'function') throw e;
          const lines = [];
          const seen = new Set();
          for (const n of [100, 50]) {
            const hist = await ctx.getHistory(n).catch(() => []);
            for (const line of (Array.isArray(hist) ? hist : [])) {
              const idm = String(line).match(/^#(\d+)\s/);
              const id = idm ? idm[1] : '';
              if (id && seen.has(id)) continue;
              if (id) seen.add(id);
              if (rest && !String(line).toLowerCase().includes(rest.toLowerCase())) continue;
              if (senderId != null) {
                const uidTag = `[用户${senderId}]`;
                const nameTag = senderName ? `${senderName}：` : null;
                if (!String(line).includes(uidTag) && !(nameTag && String(line).includes(nameTag)) && !String(line).includes(`(${senderId})`)) continue;
              }
              if (category !== 'all') {
                const mark = { image: '[图片', sticker: '[表情包', voice: '[语音', link: 'http', text: null }[category];
                if (category === 'text' ? /\[(图片|表情包|语音|文件)/.test(line) : (mark && !String(line).includes(mark))) continue;
              }
              lines.push({ 内容: String(line).slice(0, 200) });
            }
            if (lines.length) break;
          }
          if (!lines.length) return `（消息搜索接口不可用${explainCommunityError(e)}；最近 100 条消息里也没找到匹配的）`;
          return JSON.stringify({ 来源: '最近消息本地筛选', 结果: lines.slice(-15) }).slice(0, 3600);
        }
      };
      const searchPosts = async (kw) => {
        const q = clampStr(kw, 60);
        const [hotR, latestR, topicR] = await Promise.all([
          safe(() => kukeGet(ctx, '/posts/feed', { scope: 'square', sort: 'hot', limit: 30 })),
          safe(() => kukeGet(ctx, '/posts/feed', { scope: 'square', sort: 'latest', limit: 30 })),
          q ? safe(() => kukeGet(ctx, '/posts/topics/search', { q, limit: 5 })) : Promise.resolve({ ok: true, value: [] }),
        ]);
        if (!hotR.ok && !latestR.ok && !topicR.ok) throw hotR.error || latestR.error || topicR.error;
        const seen = new Map();
        const add = (arr) => { for (const p of (Array.isArray(arr) ? arr : [])) if (p?.id != null && !seen.has(p.id)) seen.set(p.id, p); };
        add(hotR.ok ? hotR.value : []);
        add(latestR.ok ? latestR.value : []);
        const topics = (topicR.ok && Array.isArray(topicR.value)) ? topicR.value : [];
        for (const t of topics.slice(0, 2)) {
          const r = await safe(() => kukeGet(ctx, '/posts/feed', { scope: 'square', sort: 'hot', limit: 10, topic: t.name }));
          if (r.ok) add(r.value);
        }
        let posts = [...seen.values()];
        if (q) {
          const n = q.toLowerCase();
          const topicNames = new Set(topics.map((t) => String(t.name || '').toLowerCase()));
          posts = posts.filter((p) => {
            const text = `${p.content || ''} ${p.title || ''} ${stripHtml(p.excerpt || '')} ${(p.topics || p.tags || []).map((t) => typeof t === 'string' ? t : (t.name || '')).join(' ')}`.toLowerCase();
            return text.includes(n) || (p.topics || []).some((t) => topicNames.has(String((typeof t === 'string' ? t : t.name) || t || '').toLowerCase()));
          });
          if (!posts.length) return `（动态广场没有找到包含「${q}」的帖子；可换关键词或去掉类型看热门：:[>search动态）`;
        } else {
          posts.sort((a, b) => (Number(b.like_count) || 0) - (Number(a.like_count) || 0) || (Number(b.comment_count) || 0) - (Number(a.comment_count) || 0));
        }
        if (!posts.length) return '（动态广场暂时没有帖子）';
        return JSON.stringify(posts.slice(0, 8).map((p) => {
          const o = {
            动态ID: p.id,
            作者: p.author?.nickname || p.author?.name || `用户${p.author_id ?? '?'}`,
            作者ID: p.author_id,
            内容: stripHtml(String(p.content || p.title || '').replace(/<em>|<\/em>/g, '')).slice(0, 140),
          };
          const topicList = (p.topics || []).map((t) => typeof t === 'string' ? t : (t.name || '')).filter(Boolean);
          putIf(o, '话题', topicList.length ? topicList : undefined);
          putIf(o, '赞', p.like_count);
          putIf(o, '评论', p.comment_count);
          const imgs = (p.image_urls || []).filter(Boolean);
          putIf(o, '图片', imgs.length ? imgs.slice(0, 3) : undefined);
          const ccw = (p.ccw_creations || []).filter(Boolean);
          if (ccw.length) o.附带CCW作品 = ccw.length;
          putIf(o, '时间', shortTime(p.created_at, timezone));
          return o;
        }));
      };
      const searchTopics = async (kw) => {
        // 注意：/posts/topics/trending 的 limit 上限是 5（search 上限 8）
        const q = clampStr(kw, 40);
        const list = q
          ? await kukeGet(ctx, '/posts/topics/search', { q, limit: 8 })
          : await kukeGet(ctx, '/posts/topics/trending', { limit: 5 });
        const arr = Array.isArray(list) ? list : (list?.items || []);
        if (!arr.length) return `（没有找到${q ? `包含「${q}」的` : ''}话题）`;
        return JSON.stringify(arr.slice(0, 8).map((t) => ({ 话题: t.name, 帖子数: t.post_count })));
      };
      const searchBots = async (kw) => {
        const q = clampStr(kw, 40);
        const data = await kukeGet(ctx, '/bots/square', { q: q || undefined, limit: 6 });
        const items = Array.isArray(data) ? data : (data?.items || []);
        const out = {};
        if (data?.stats) out.机器人广场统计 = data.stats;
        out.结果 = items.slice(0, 6).map((b) => {
          const o = { 机器人ID: b.id, 名称: b.name };
          putIf(o, '简介', b.description ? String(b.description).replace(/\s+/g, ' ').slice(0, 60) : undefined);
          putIf(o, '评分', b.rating_average);
          putIf(o, '评价数', b.review_count);
          putIf(o, '安装数', b.install_count);
          putIf(o, '在线', b.online);
          return o;
        });
        if (!out.结果.length) return `（机器人广场没有找到匹配「${q || ''}」的机器人）`;
        return JSON.stringify(out).slice(0, 3600);
      };
      const searchTeamup = async (kw) => {
        // 组队接口 search 上限 80 字符，超了会 422；这里兜底截断
        const q = clampStr(kw, 80);
        const [listR, statsR, eventR, skillsR] = await Promise.all([
          safe(() => kukeGet(ctx, '/teamup/profiles', { scope: 'square', search: q || undefined, sort: 'hot', limit: 8 })),
          q ? Promise.resolve({ ok: false }) : safe(() => kukeGet(ctx, '/teamup/stats')),
          q ? Promise.resolve({ ok: false }) : safe(() => kukeGet(ctx, '/teamup/event/current')),
          q ? Promise.resolve({ ok: false }) : safe(() => kukeGet(ctx, '/teamup/skills')),
        ]);
        if (!listR.ok) throw listR.error;
        const arr = Array.isArray(listR.value) ? listR.value : (listR.value?.items || []);
        if (!arr.length) return `（组队中心没有找到${q ? `匹配「${q}」的` : ''}招募）`;
        const out = {};
        if (statsR.ok && statsR.value) out.组队中心统计 = statsR.value;
        if (eventR.ok && eventR.value) out.当前活动 = eventR.value;
        if (skillsR.ok && Array.isArray(skillsR.value) && skillsR.value.length) out.技能分布 = skillsR.value.slice(0, 8);
        const skillName = (s) => (typeof s === 'string' ? s : (s?.skill || s?.name || ''));
        out.结果 = arr.slice(0, 8).map((p) => {
          const o = {
            作者: p.author?.nickname || p.author?.name || `用户${p.user_id ?? '?'}`,
            作者ID: p.user_id,
            标题: String(p.headline || '').replace(/\s+/g, ' ').slice(0, 60),
          };
          putIf(o, '简介', p.intro ? stripHtml(p.intro).slice(0, 80) : undefined);
          const skills = (p.skills || []).map(skillName).filter(Boolean);
          const want = (p.looking_for || []).map(skillName).filter(Boolean);
          putIf(o, '会的', skills.join('、') || undefined);
          putIf(o, '想找', want.join('、') || undefined);
          putIf(o, '状态', p.status === 'recruiting' ? '招募中' : p.status === 'closed' ? '已关闭' : p.status);
          putIf(o, '联系备注', p.contact_note);
          return o;
        });
        return JSON.stringify(out).slice(0, 3600);
      };
      const searchCcwStudents = async (kw) => {
        const q = clampStr(kw, 60);
        const r = await ccwOpenPost('es_student/search', { keyword: q }, doFetch);
        const arr = Array.isArray(r?.data) ? r.data : [];
        if (!arr.length) return `（CCW 社区没有找到学生「${q}」）`;
        return JSON.stringify(arr.slice(0, 8).map((s) => {
          const o = {
            CCW号: s.oid,
            昵称: stripHtml(s.name),
            CCW主页: CCW_PROFILE_URL(s.oid),
          };
          putIf(o, '学生号', s.studentNumber);
          putIf(o, '粉丝', s.followerCount);
          putIf(o, '作品', s.creationCount);
          putIf(o, '关注', s.followingCount);
          putIf(o, '简介', s.bio ? stripHtml(s.bio).slice(0, 50) : undefined);
          putIf(o, '头像', s.avatar);
          return o;
        }));
      };
      const searchCcwPosts = async (kw) => {
        const q = clampStr(kw, 60);
        const r = await ccwOpenPost('post/search', { keyword: q }, doFetch);
        const arr = Array.isArray(r?.data) ? r.data : [];
        if (!arr.length) return `（CCW 社区没有找到帖子「${q}」）`;
        return JSON.stringify(arr.slice(0, 6).map((p) => {
          const o = {
            CCW帖子号: p.oid || p.id,
            标题: stripHtml(p.title || p.excerpt || p.content || '').slice(0, 60),
            作者: stripHtml(p.author?.name || '?'),
          };
          putIf(o, '作者CCW号', p.author?.oid);
          putIf(o, '摘要', stripHtml(p.excerpt || p.content || '').slice(0, 90));
          putIf(o, '赞', p.likeCount);
          putIf(o, '评论', p.commentCount);
          putIf(o, '标签', Array.isArray(p.tags) && p.tags.length ? p.tags.map(stripHtml).filter(Boolean).join('、') : undefined);
          putIf(o, '时间', p.createdAt ? shortTime(p.createdAt, timezone) : undefined);
          return o;
        }));
      };
      const searchCcwEmojis = async (kw) => {
        const q = clampStr(kw, 20);
        const all = await ccwOpenPost('emoji/all', {}, doFetch);
        const arr = Array.isArray(all) ? all : [];
        const n = q.toLowerCase();
        const hit = arr.filter((e) => String(e.name || '').toLowerCase().includes(n));
        if (!hit.length) return `（CCW 表情包里没有名字包含「${q}」的，可换个近义词）`;
        return hit.slice(0, 12).map((e) => `${e.name}：${e.imageUrl}`).join('\n') + '\n（把图片直链交给 :[>sendSticker图片直链 就能发到群里）';
      };

      /** 把 CCW 作品对象整理成模型好读的条目（公开接口 creation/* 与 creation/recommend 字段一致） */
      const ccwWorkItem = (c) => {
        const o = {
          标题: stripHtml(c.title || '').slice(0, 60),
          作品号: c.oid,
        };
        putIf(o, '链接', CCW_DETAIL_URL(c.oid));
        putIf(o, '作者', c.student?.name ? stripHtml(c.student.name) : undefined);
        putIf(o, '作者CCW号', c.student?.oid || c.studentOid);
        putIf(o, '赞', c.likeCount);
        putIf(o, '浏览', c.viewCount);
        putIf(o, '收藏', c.favoriteCount);
        putIf(o, '评论', c.commentCount);
        putIf(o, '二创数', c.remixedCount);
        const tags = [...(Array.isArray(c.tags) ? c.tags : []), ...(Array.isArray(c.hashTags) ? c.hashTags : [])]
          .map((t) => stripHtml(typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean);
        putIf(o, '标签', tags.length ? [...new Set(tags)].slice(0, 4).join('、') : undefined);
        putIf(o, '简介', c.description ? stripHtml(c.description).slice(0, 80) : undefined);
        putIf(o, '封面', c.latestCoverLink || c.creationRelease?.coverLink || undefined);
        putIf(o, '时间', c.createdAt ? shortTime(c.createdAt, timezone) : undefined);
        return o;
      };

      /**
       * CCW 作品搜索（community-web.ccw.site 公开 POST 接口，无需 token；GET 才要 token）：
       *  - 带关键词：creation/search/page {title} 按点赞排序（title 返回干净标题，keyword 会带 <em> 高亮）
       *  - 空关键词：creation/recommend = 热门/推荐作品
       *  - 作者：先 es_student/search 解析 CCW 号，再 creation/page_by_student 列该作者作品
       */
      const searchCcwWorks = async (kw, { author = '', authorOid = '' } = {}) => {
        if (author) {
          let oid = authorOid;
          if (!oid && /^[0-9a-f]{16,32}$/i.test(author)) oid = author;
          if (!oid) {
            const sr = await ccwOpenPost('es_student/search', { keyword: clampStr(author, 40) }, doFetch).catch(() => null);
            const list = Array.isArray(sr?.data) ? sr.data : [];
            const hit = list.find((s) => stripHtml(s.name) === author) || list[0];
            oid = hit?.oid || '';
          }
          if (!oid) return `（CCW 社区没有找到作者「${author}」；可以先用 :[>search学生${author} 找 CCW 号）`;
          const b = await ccwOpenPost('creation/page_by_student', {
            page: 1, perPage: 8, sortField: 'likeCount', sortType: 'DESC', studentOids: [oid],
          }, doFetch);
          const arr = Array.isArray(b?.data) ? b.data : [];
          if (!arr.length) return `（作者「${author}」在 CCW 还没有公开作品）`;
          return JSON.stringify({
            作者: author, 作者CCW号: oid, 作品数: b.totalNum ?? arr.length, 结果: arr.slice(0, 6).map(ccwWorkItem),
          }).slice(0, 3600);
        }
        if (!kw) {
          const r = await ccwOpenPost('creation/recommend', { num: 15 }, doFetch);
          const arr = Array.isArray(r?.data) ? r.data : [];
          if (!arr.length) return '（CCW 社区暂时没拿到推荐作品，可换 :[>search作品关键词 按标题搜）';
          return JSON.stringify({
            说明: 'CCW 热门/推荐作品（不带关键词时）；按主题搜用 :[>search作品关键词，看某作者用 :[>search作品作者:昵称',
            结果: arr.slice(0, 8).map(ccwWorkItem),
          }).slice(0, 3600);
        }
        const q = clampStr(kw, 40);
        const b = await ccwOpenPost('creation/search/page', {
          page: 1, perPage: 20, sortField: 'likeCount', sortType: 'DESC', title: q,
        }, doFetch);
        const arr = Array.isArray(b?.data) ? b.data : [];
        if (!arr.length) return `（CCW 作品库没有找到标题包含「${q}」的作品；换个短点的关键词，或 :[>search作品 看热门）`;
        return JSON.stringify({ 匹配总数: b.totalNum ?? arr.length, 结果: arr.slice(0, 8).map(ccwWorkItem) }).slice(0, 3600);
      };

      /** CCW 创作者榜（/users/ccw-creators，按粉丝数，来自 Kuke 社区接口；可带关键词本地筛） */
      const searchCcwCreators = async (kw) => {
        const q = clampStr(kw, 20);
        const r = await kukeGet(ctx, '/users/ccw-creators', { limit: q ? 50 : 10, offset: 0 });
        const arr = Array.isArray(r?.items) ? r.items : (Array.isArray(r) ? r : []);
        if (!arr.length) return '（创作者榜暂时没有数据）';
        const n = q.toLowerCase();
        const ranked = arr.map((u, i) => ({ u, rank: i + 1 }));
        const hit = q
          ? ranked.filter(({ u }) => [u.nickname, u.ccw_name, u.username, u.ccw_bio, u.bio].some((x) => String(x || '').toLowerCase().includes(n)))
          : ranked;
        if (!hit.length) return `（创作者榜前 ${arr.length} 里没有名字/简介含「${q}」的；不带关键词看完整榜单：:[>search创作者）`;
        return JSON.stringify({
          说明: 'CCW 创作者榜（按粉丝数，Kuke 社区整理）',
          结果: hit.slice(0, 8).map(({ u, rank }) => {
            const o = { 排名: rank, 昵称: stripHtml(u.nickname || u.ccw_name), CCW昵称: u.ccw_name ? stripHtml(u.ccw_name) : undefined };
            putIf(o, 'CCW号', u.ccw_student_oid);
            putIf(o, '主页', CCW_PROFILE_URL(u.ccw_student_oid));
            putIf(o, '粉丝', u.ccw_follower_count);
            putIf(o, '作品', u.ccw_creation_count);
            putIf(o, '获赞', u.ccw_like_count);
            putIf(o, '浏览', u.ccw_view_count);
            putIf(o, '简介', u.ccw_bio ? stripHtml(u.ccw_bio).slice(0, 50) : undefined);
            return o;
          }),
        }).slice(0, 3600);
      };

      /** CCW 搜索热词（公开 POST search/hot_words，body 是字符串数组） */
      const searchCcwHotWords = async () => {
        const r = await ccwOpenPost('search/hot_words', {}, doFetch);
        const arr = Array.isArray(r) ? r : (Array.isArray(r?.data) ? r.data : (Array.isArray(r?.words) ? r.words : []));
        const words = arr.map((x) => stripHtml(typeof x === 'string' ? x : (x?.word || x?.name || ''))).filter(Boolean);
        if (!words.length) return '（暂时没拿到 CCW 搜索热词）';
        return JSON.stringify({ 说明: 'CCW 搜索热词（可拿去 :[>search作品关键词 / :[>search帖子关键词）', 热词: words.slice(0, 12) });
      };

      /** CCW 社区速览：热词 + 热门作品 + 创作者榜 + 动态广场（有人问“社区有什么/最近有啥新鲜事”时一次给全） */
      const searchCcwCommunity = async () => {
        const [hotR, recR, creatorR, postR] = await Promise.all([
          safe(() => ccwOpenPost('search/hot_words', {}, doFetch)),
          safe(() => ccwOpenPost('creation/recommend', { num: 15 }, doFetch)),
          safe(() => kukeGet(ctx, '/users/ccw-creators', { limit: 6, offset: 0 })),
          safe(() => searchPosts('')),
        ]);
        const parts = [];
        if (hotR.ok) {
          const arr = Array.isArray(hotR.value) ? hotR.value : (hotR.value?.data || []);
          const words = arr.map((x) => stripHtml(typeof x === 'string' ? x : (x?.word || x?.name || ''))).filter(Boolean);
          if (words.length) parts.push(`热门搜索词：${words.slice(0, 10).join('、')}`);
        }
        if (recR.ok) {
          const arr = Array.isArray(recR.value?.data) ? recR.value.data : [];
          if (arr.length) parts.push(`热门作品（可用 :[>search作品关键词 继续按主题搜）：\n${JSON.stringify(arr.slice(0, 5).map(ccwWorkItem))}`);
        }
        if (creatorR.ok) {
          const arr = Array.isArray(creatorR.value?.items) ? creatorR.value.items : [];
          const lines = arr.slice(0, 5).map((u, i) => `${i + 1}. ${stripHtml(u.ccw_name || u.nickname)}（粉丝 ${u.ccw_follower_count ?? '?'}，作品 ${u.ccw_creation_count ?? '?'}，CCW号 ${u.ccw_student_oid || '?'}）`);
          if (lines.length) parts.push(`创作者榜前 5：\n${lines.join('\n')}`);
        }
        if (postR.ok && typeof postR.value === 'string' && !/^（/.test(postR.value)) {
          let brief = postR.value;
          try {
            const arr = JSON.parse(postR.value);
            if (Array.isArray(arr)) brief = arr.slice(0, 4).map((p) => `- ${p.作者}：${String(p.内容 || '').slice(0, 50)}（赞 ${p.赞 ?? 0}）`).join('\n');
          } catch { /* 保持原文 */ }
          parts.push(`动态广场热门：\n${brief}`);
        }
        if (!parts.length) return '（CCW 社区信息暂时都拿不到，稍后再试，或改用 :[>search作品 / :[>search动态）';
        return parts.join('\n\n');
      };

      // ------------------------------------------------------------------ 更深一层的查询（来自 ccw-api-api / KukeChat-Server 的公开接口）

      /** CCW 作品详情（creation/detail + 评论区高赞 comment/page_by_topic） */
      const searchCcwWorkDetail = async (rawOid) => {
        const text = String(rawOid || '').trim();
        const oid = text.match(/[0-9a-f]{16,32}/i)?.[0] || '';
        if (!oid) return '（需要作品号：:[>search作品详情作品号；作品号可从 :[>search作品关键词 结果的「作品号」拿到）';
        const [dR, cR] = await Promise.all([
          safe(() => ccwOpenPost('creation/detail', { oid, accessKey: '', mode: '' }, doFetch)),
          safe(() => ccwOpenPost('comment/page_by_topic', { sectionType: 'COMMENT', subjectOid: oid, subjectType: 'CREATION' }, doFetch)),
        ]);
        if (!dR.ok) throw dR.error;
        const d = dR.value && typeof dR.value === 'object' ? dR.value : {};
        if (!d.title && !d.oid) return `（CCW 没有找到作品 ${oid}）`;
        const base = ccwWorkItem(d);
        putIf(base, '更新时间', d.updatedAt ? shortTime(d.updatedAt, timezone) : undefined);
        if (d.description) base.简介全文 = stripHtml(d.description).slice(0, 400);
        const rel = d.creationRelease;
        if (rel && typeof rel === 'object') {
          const bits = [];
          if (rel.version) bits.push(`版本 ${rel.version}`);
          if (rel.customVersion) bits.push(`自定义版本 ${rel.customVersion}`);
          if (rel.updatedAt || rel.createdAt) bits.push(`发布 ${shortTime(rel.updatedAt || rel.createdAt, timezone)}`);
          putIf(base, '当前发布', bits.join(' · ') || undefined);
          putIf(base, '更新说明', rel.description ? stripHtml(rel.description).slice(0, 100) : undefined);
        }
        const members = Array.isArray(d.teamMemberRespList)
          ? d.teamMemberRespList.map((m) => stripHtml(m?.nickname || m?.name || m?.user?.nickname || '')).filter(Boolean)
          : [];
        putIf(base, '团队成员', members.length ? members.slice(0, 8) : undefined);
        putIf(base, '评论总数', d.commentCount);
        if (cR.ok) {
          const all = Array.isArray(cR.value?.data) ? cR.value.data : [];
          const top = all.slice().sort((a, b) => (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0)).slice(0, 4).map((c) => {
            const co = {
              评论者: stripHtml(c.commenter?.name || c.commenter?.nickname || '?'),
              内容: stripHtml(c.content || '').slice(0, 120),
            };
            putIf(co, '赞', c.likeCount);
            putIf(co, '回复数', c.replyCount);
            return co;
          }).filter((c) => c.内容);
          if (top.length) base.热门评论 = top;
        }
        return JSON.stringify(base).slice(0, 3600);
      };

      /** CCW 星球（hash_tag，作品话题圈）搜索 */
      const searchCcwHashTags = async (kw) => {
        const q = clampStr(kw, 30);
        const b = await ccwOpenPost('hash_tag/search/v2', { keyword: q }, doFetch);
        const arr = Array.isArray(b?.data) ? b.data : [];
        if (!arr.length) return `（CCW 星球里没有找到「${q}」；星球是 CCW 的作品话题圈，比如 游戏、动画、教程）`;
        return JSON.stringify({
          说明: 'CCW 星球（作品话题圈）',
          结果: arr.slice(0, 8).map((h) => {
            const o = { 星球: stripHtml(h.identifier || h.name || ''), 星球ID: h.id };
            putIf(o, '简介', h.description ? stripHtml(h.description).slice(0, 80) : undefined);
            putIf(o, '作品数', h.creationCount);
            putIf(o, '成员数', h.memberCount);
            putIf(o, '收藏数', h.favoritedStudentCount);
            return o;
          }),
        }).slice(0, 3600);
      };

      /** CCW 官方推荐创作者（recommend_creator/list：精选/潜力） */
      const searchCcwRecommendedCreators = async () => {
        const r = await ccwOpenPost('recommend_creator/list', { excellentCount: 6, potentialCount: 6 }, doFetch);
        const list = Array.isArray(r) ? r : [];
        if (!list.length) return '（暂时没拿到 CCW 推荐创作者）';
        return JSON.stringify({
          说明: 'CCW 官方推荐创作者（精选 / 潜力）',
          结果: list.slice(0, 10).map((c) => {
            const o = {
              昵称: stripHtml(c.name || ''),
              类型: c.creatorType === 'POTENTIAL' ? '潜力创作者' : '精选创作者',
              CCW号: c.studentOid,
            };
            putIf(o, '粉丝', c.followerCount);
            putIf(o, '作品', c.creationCount);
            putIf(o, '简介', c.bio ? stripHtml(c.bio).slice(0, 60) : undefined);
            putIf(o, '主页', CCW_PROFILE_URL(c.studentOid));
            return o;
          }),
        }).slice(0, 3600);
      };

      /** CCW 精选/潜力作品列表（creation/excellent/list | creation/potential/list） */
      const searchCcwCuratedWorks = async (listName) => {
        const r = await ccwOpenPost(listName, { num: 12 }, doFetch);
        const list = Array.isArray(r) ? r : [];
        if (!list.length) return '（暂时没拿到这类作品）';
        return JSON.stringify({
          说明: listName === 'creation/excellent/list' ? 'CCW 精选作品' : 'CCW 潜力作品',
          结果: list.slice(0, 8).map(ccwWorkItem),
        }).slice(0, 3600);
      };

      /** CCW 作品评论（comment/page_by_topic） */
      const searchCcwWorkComments = async (rawOid) => {
        const oid = String(rawOid || '').match(/[0-9a-f]{24}/i)?.[0] || '';
        if (!oid) return '（需要 CCW 作品号（24位十六进制）：先 :[>search作品关键词 拿「作品号」，再用 :[>search作品评论作品号）';
        const r = await ccwOpenPost('comment/page_by_topic', { sectionType: 'COMMENT', subjectOid: oid, subjectType: 'CREATION' }, doFetch);
        const arr = Array.isArray(r?.data) ? r.data : (Array.isArray(r) ? r : []);
        if (!arr.length) return `（作品 ${oid} 还没有评论）`;
        return JSON.stringify({
          作品号: oid,
          评论数: r?.totalNum ?? arr.length,
          评论: arr.slice(0, 10).map((c) => {
            const o = {
              评论者: stripHtml(c.commenter?.name || c.commenter?.nickname || c.author?.name || '?'),
              内容: stripHtml(c.content ?? c.text ?? '').slice(0, 180),
            };
            putIf(o, '赞', c.likeCount);
            putIf(o, '回复数', c.replyCount);
            putIf(o, '时间', c.createdAt ? shortTime(c.createdAt, timezone) : undefined);
            return o;
          }),
        }).slice(0, 3200);
      };

      /** Kuke 动态（帖子）详情 + 评论摘录 */
      const searchPostDetail = async (rawId) => {
        const id = String(rawId || '').match(/\d+/)?.[0];
        if (!id) return '（需要动态ID（数字）：先 :[>search动态关键词 或 :[>search动态 拿「动态ID」，再用 :[>search动态详情动态ID）';
        const [pR, cR] = await Promise.all([
          safe(() => kukeGet(ctx, `/posts/${id}`)),
          safe(() => kukeGet(ctx, `/posts/${id}/comments`, { limit: 10 })),
        ]);
        if (!pR.ok) throw pR.error;
        const p = pR.value || {};
        const o = {
          动态ID: p.id ?? Number(id),
          作者: p.author?.nickname || p.author?.name || `用户${p.author_id ?? '?'}`,
          作者ID: p.author_id,
          内容: stripHtml(String(p.content || '')).slice(0, 400),
        };
        putIf(o, '作者简介', p.author?.bio ? stripHtml(p.author.bio).slice(0, 50) : undefined);
        const topicList = (p.topics || []).map((t) => stripHtml(typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean);
        putIf(o, '话题', topicList.length ? topicList : undefined);
        putIf(o, '赞', p.like_count);
        putIf(o, '评论数', p.comment_count);
        putIf(o, '图片', Array.isArray(p.image_urls) && p.image_urls.length ? p.image_urls.slice(0, 4) : undefined);
        putIf(o, '时间', p.created_at ? shortTime(p.created_at, timezone) : undefined);
        if (p.repost_of) o.转发自 = p.repost_of.id ?? p.repost_of_id ?? true;
        if (cR.ok) {
          const cls = Array.isArray(cR.value) ? cR.value : (cR.value?.items || []);
          const comments = cls.slice(0, 8).map((c) => {
            const co = {
              作者: c.author?.nickname || c.author?.name || `用户${c.author_id ?? '?'}`,
              内容: stripHtml(String(c.content || c.text || '')).slice(0, 120),
            };
            putIf(co, '赞', c.like_count);
            putIf(co, '时间', c.created_at ? shortTime(c.created_at, timezone) : undefined);
            return co;
          }).filter((c) => c.内容);
          if (comments.length) o.评论摘录 = comments;
        }
        return JSON.stringify(o).slice(0, 3600);
      };

      /** 某条消息的前后文（当前群；GET /conversations/{cid}/messages/{id}/context） */
      const searchMessageContext = async (rawId) => {
        const id = String(rawId || '').match(/\d+/)?.[0];
        if (!id) return '（需要消息ID（# 后面的数字）：如 :[>search上下文1637082）';
        const list = await kukeGet(ctx, `/conversations/${ctx.conversationId}/messages/${id}/context`, { before: 6, after: 6 });
        const arr = Array.isArray(list) ? list : (list?.items || []);
        if (!arr.length) return `（没找到消息 #${id} 附近的上下文）`;
        const myId = ctx.botUserId;
        const myName = ctx.botName || 'XCAI';
        const lines = arr.map((m) => {
          const name = m.sender_display_name || m.sender?.nickname || `用户${m.sender_id}`;
          const isMe = myId != null && Number(m.sender_id) === Number(myId);
          const who = isMe ? myName : `${name}(#${m.sender_id})`;
          const lvTag = isMe ? '' : senderLevelTag(m);
          return `#${m.id} ${shortTime(m.created_at, timezone)} ${who}${lvTag}：${humanizeMessageContent(m).replace(/\s+/g, ' ').slice(0, 160)}`;
        });
        return JSON.stringify({ 锚点消息: Number(id), 共: lines.length, 上下文: lines }).slice(0, 3600);
      };

      /** 本群精华消息 */
      const searchFeatured = async () => {
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/featured-messages`);
        const arr = Array.isArray(data) ? data : (data?.items || []);
        if (!arr.length) return '（本群还没有设精华消息）';
        return JSON.stringify({
          精华消息: arr.slice(0, 12).map((f) => {
            const m = f.message || {};
            const o = { id: f.message_id ?? m.id, 设为精华: shortTime(f.created_at, timezone) };
            putIf(o, '设精人', f.set_by?.nickname || f.set_by?.name);
            putIf(o, '发送者', m.sender_display_name || m.sender?.nickname);
            putIf(o, '群等级', m.sender_level);
            putIf(o, '内容', stripHtml(humanizeMessageContent(m)).slice(0, 160));
            if (f.recalled) o.已撤回 = true;
            return o;
          }),
        }).slice(0, 3200);
      };

      /** 本群群公告列表 */
      const searchAnnouncements = async () => {
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/announcements`);
        const arr = Array.isArray(data) ? data : (data?.items || []);
        if (!arr.length) return '（本群没有群公告）';
        return JSON.stringify({
          群公告: arr.slice(0, 8).map((a) => {
            const o = { 公告ID: a.id, 内容: stripHtml(a.content || '').slice(0, 300) };
            putIf(o, '发布者', a.author_display_name || a.author?.nickname);
            if (a.pinned) o.置顶 = true;
            putIf(o, '时间', a.created_at ? shortTime(a.created_at, timezone) : undefined);
            putIf(o, '已确认人数', a.confirmed_count || undefined);
            return o;
          }),
        }).slice(0, 3200);
      };

      /** 本群排行榜（活跃/等级/发言/签到） */
      const searchLeaderboard = async (kw) => {
        const s = String(kw || '');
        const type = /等级|level/i.test(s) ? 'level' : /发言|消息|message/i.test(s) ? 'message' : /签到|checkin/i.test(s) ? 'checkin_streak' : 'activity';
        const period = /今日|今天|today/i.test(s) ? 'today' : /本周|这周|week/i.test(s) ? 'week' : /本月|这个月|month/i.test(s) ? 'month' : 'all';
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/leaderboard`, { type, period, limit: 10 });
        const items = Array.isArray(data?.items) ? data.items : [];
        if (!items.length) return '（暂时没有排行榜数据）';
        const typeLabel = { activity: '活跃', level: '等级', message: '发言', checkin_streak: '签到' }[type] || type;
        const periodLabel = { today: '今日', week: '本周', month: '本月', all: '总榜' }[period] || period;
        return JSON.stringify({
          榜单: `${periodLabel}${typeLabel}榜`,
          结果: items.slice(0, 10).map((it) => {
            const o = { 排名: it.rank, 昵称: it.user?.nickname || `用户${it.user_id}`, 用户ID: it.user_id };
            putIf(o, '等级', it.level);
            putIf(o, '活跃分', it.activity_score);
            putIf(o, '发言数', it.message_count);
            putIf(o, '签到次数', it.checkin_count ?? it.total_checkins);
            putIf(o, '连续签到', it.current_checkin_streak);
            return o;
          }),
        }).slice(0, 3600);
      };

      /** 全局聊天记录搜索（跨群/私聊，Kuke 客户端「搜索结果」分页） */
      const searchChatHistory = async (kw) => {
        const q = clampStr(kw, 100);
        if (!q) return 'Error: 格式 :[>search聊天记录关键词（要写关键词）';
        const data = await kukeGet(ctx, '/search/messages', { q, limit: 12 });
        const items = Array.isArray(data?.items) ? data.items : [];
        if (!items.length) return `（最近聊天记录里没有找到「${q}」）`;
        return JSON.stringify({
          匹配总数: data.total ?? items.length,
          结果: items.slice(0, 10).map((it) => {
            const m = it.message || {};
            const conv = it.conversation || {};
            const o = {
              群: conv.display_title || conv.title || conv.id || m.conversation_id,
              群号: conv.id ?? m.conversation_id,
              消息ID: m.id,
              发送者: m.sender_display_name || m.sender?.nickname || `用户${m.sender_id ?? '?'}`,
              发送者ID: m.sender_id,
              时间: shortTime(m.created_at, timezone),
              内容: stripHtml(it.snippet || humanizeMessageContent(m)).slice(0, 140),
            };
            putIf(o, '类别', it.category && it.category !== 'text' ? it.category : undefined);
            putIf(o, '群等级', m.sender_level);
            return o;
          }),
        }).slice(0, 3600);
      };

      /** 账号等级（和群等级是两套！）：/users/{id}/level、/levels/leaderboard、/levels/rules */
      const searchAccountLevel = async (kw) => {
        const q = clampStr(kw, 100);
        if (/规则|公式|怎么算|说明/.test(q)) {
          const rules = await kukeGet(ctx, '/levels/rules');
          return JSON.stringify(rules).slice(0, 2400);
        }
        // 具体某人：纯数字用户ID / @昵称
        if (q) {
          let uid = /^\d+$/.test(q) ? Number(q) : null;
          if (!uid) {
            const r = await resolveUser(q, ctx);
            uid = r?.id ?? r?.user?.id ?? null;
          }
          if (uid) {
            const card = await kukeGet(ctx, `/users/${uid}/level`);
            const u = await fetchUserById(ctx, uid).catch(() => null);
            return JSON.stringify({
              用户ID: uid,
              昵称: u?.user?.nickname || undefined,
              账号等级: card?.level ?? card?.account_level,
              说明: '这是账号等级（全站通用），不是本群等级',
              ...card,
            }).slice(0, 2000);
          }
        }
        const period = /本月|这个月|month/i.test(q) ? 'month' : 'all';
        const data = await kukeGet(ctx, '/levels/leaderboard', { period, limit: 10 });
        let items = Array.isArray(data?.items) ? data.items : [];
        if (q) {
          const n = q.toLowerCase();
          items = items.filter((it) => `${it.user?.nickname || ''} ${it.user?.username || ''} ${it.user_id || it.user?.id || ''}`.toLowerCase().includes(n));
        }
        if (!items.length) return `（账号等级榜没有匹配「${q}」的，可试 :[>search账号等级 看总榜）`;
        return JSON.stringify({
          榜单: period === 'month' ? '本月账号等级榜' : '账号等级总榜',
          说明: '账号等级（全站）与群等级是两套独立等级',
          结果: items.slice(0, 10).map((it) => ({
            排名: it.rank,
            昵称: it.user?.nickname || `用户${it.user_id ?? it.user?.id}`,
            用户ID: it.user_id ?? it.user?.id,
            账号等级: it.level,
            活跃天数: it.active_days,
            新增经验: it.gained ?? it.level_exp_gained,
          })),
        }).slice(0, 3000);
      };

      /** 群任务/待办（/tasks） */
      const searchTasks = async (kw) => {
        const q = clampStr(kw, 40);
        const data = await kukeGet(ctx, '/tasks', { conversation_id: ctx.conversationId, include_completed: true, limit: 50 });
        let arr = Array.isArray(data) ? data : (data?.items || []);
        if (q) {
          const n = q.toLowerCase();
          arr = arr.filter((t) => `${t.title || ''} ${t.description || ''} ${t.status || ''}`.toLowerCase().includes(n));
        }
        if (!arr.length) return `（本群没有${q ? `匹配「${q}」的` : ''}任务/待办）`;
        return JSON.stringify(arr.slice(0, 15).map((t) => {
          const o = { 任务ID: t.id, 标题: t.title, 状态: t.status };
          putIf(o, '优先级', t.priority);
          putIf(o, '截止', t.due_at);
          putIf(o, '负责人', Array.isArray(t.assignees) ? t.assignees.map((u) => u.nickname || u.username || u.id).join('、') : undefined);
          putIf(o, '说明', t.description ? stripHtml(t.description).slice(0, 100) : undefined);
          putIf(o, '创建者', t.creator?.nickname || t.creator?.username);
          return o;
        })).slice(0, 3000);
      };

      /** 本群收藏的消息（/conversations/{cid}/bookmarks） */
      const searchBookmarks = async (kw) => {
        const q = clampStr(kw, 40);
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/bookmarks`);
        let arr = Array.isArray(data) ? data : (data?.items || []);
        if (q) {
          const n = q.toLowerCase();
          arr = arr.filter((m) => `${humanizeMessageContent(m)} ${m.sender_display_name || ''}`.toLowerCase().includes(n));
        }
        if (!arr.length) return `（本群没有${q ? `匹配「${q}」的` : ''}收藏消息）`;
        return JSON.stringify(arr.slice(0, 12).map((m) => {
          const o = {
            消息ID: m.id,
            发送者: m.sender_display_name || m.sender?.nickname,
            时间: shortTime(m.created_at, timezone),
            内容: stripHtml(humanizeMessageContent(m)).slice(0, 160),
          };
          putIf(o, '群等级', m.sender_level);
          return o;
        })).slice(0, 2800);
      };

      /** 站内官方公告（/announcements，所有用户可见） */
      const searchSiteAnnouncements = async (kw) => {
        const q = clampStr(kw, 40);
        const data = await kukeGet(ctx, '/announcements');
        let arr = Array.isArray(data) ? data : (data?.items || []);
        if (q) {
          const n = q.toLowerCase();
          arr = arr.filter((a) => `${a.title || ''} ${a.content || ''}`.toLowerCase().includes(n));
        }
        if (!arr.length) return `（没有${q ? `匹配「${q}」的` : ''}站内公告）`;
        return JSON.stringify(arr.slice(0, 8).map((a) => {
          const o = { 公告ID: a.id, 标题: a.title || '' };
          putIf(o, '内容', stripHtml(a.content || '').slice(0, 300));
          putIf(o, '置顶', a.pinned ? true : undefined);
          putIf(o, '时间', a.created_at || a.published_at ? shortTime(a.created_at || a.published_at, timezone) : undefined);
          return o;
        })).slice(0, 3200);
      };

      /** 礼物图鉴（/gifts/catalog） */
      const searchGifts = async (kw) => {
        const q = clampStr(kw, 30);
        const data = await kukeGet(ctx, '/gifts/catalog');
        const all = Array.isArray(data?.gifts) ? data.gifts : (Array.isArray(data) ? data : []);
        const n = q.toLowerCase();
        const hit = q ? all.filter((g) => `${g.name || ''} ${g.key || ''} ${g.description || ''}`.toLowerCase().includes(n)) : all;
        if (!hit.length) return `（礼物图鉴里没有${q ? `「${q}」` : '礼物'}）`;
        return JSON.stringify({
          说明: data?.charm_label ? `心意值：${data.charm_label}` : undefined,
          礼物: hit.slice(0, 20).map((g) => ({ 名称: g.name, key: g.key, 价格: g.price, 档位: g.tier })),
        }).slice(0, 2600);
      };

      /** 商店（/shop，只读看商品） */
      const searchShop = async (kw) => {
        const q = clampStr(kw, 30);
        const data = await kukeGet(ctx, '/shop');
        const all = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
        const n = q.toLowerCase();
        const hit = q ? all.filter((it) => `${it.name || it.title || ''} ${it.key || it.sku || ''} ${it.description || ''} ${it.category || ''}`.toLowerCase().includes(n)) : all;
        if (!hit.length) return `（商店里没有匹配「${q || '商品'}」的）`;
        return JSON.stringify({
          分类: Array.isArray(data?.categories) ? data.categories.map((c) => c.name || c.title || c).slice(0, 12) : undefined,
          商品: hit.slice(0, 20).map((it) => {
            const o = { 名称: it.name || it.title, sku: it.sku || it.key };
            putIf(o, '价格', it.price ?? it.cost);
            putIf(o, '分类', it.category || it.category_name);
            putIf(o, '说明', it.description ? stripHtml(it.description).slice(0, 80) : undefined);
            return o;
          }),
        }).slice(0, 3000);
      };

      /** 本群打卡/签到状态（/conversations/{cid}/checkin/me） */
      const searchCheckin = async () => {
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/checkin/me`);
        return JSON.stringify(data || {}).slice(0, 1600);
      };

      /** 群文件（Bot API；按文件名筛选） */
      const searchGroupFiles = async (kw) => {
        const q = clampStr(kw, 60);
        const fn = ctx.listGroupFiles || listGroupFiles;
        const data = await fn(ctx.conversationId, { q, limit: 20 });
        const arr = Array.isArray(data) ? data : (data?.items || data?.files || []);
        if (!arr.length) return `（群文件里没有${q ? `匹配「${q}」的` : '文件'}）`;
        return JSON.stringify(arr.slice(0, 20).map((f) => ({
          文件ID: f.id,
          名称: f.name || f.file_name || f.filename || '',
          大小: f.size ?? f.file_size,
          上传者ID: f.uploader_id ?? f.uploader?.id,
          时间: f.created_at || f.createdAt,
        }))).slice(0, 2600);
      };

      /** 本群自定义表情（/conversations/{cid}/emojis） */
      const searchGroupEmojis = async (kw) => {
        const q = clampStr(kw, 30);
        const data = await kukeGet(ctx, `/conversations/${ctx.conversationId}/emojis`);
        const arr = Array.isArray(data) ? data : (data?.items || []);
        const n = q.toLowerCase();
        const hit = q ? arr.filter((e) => String(e.name || '').toLowerCase().includes(n)) : arr;
        if (!hit.length) return `（本群没有${q ? `名字含「${q}」的` : ''}表情包）`;
        return hit.slice(0, 16).map((e) => `${e.name || '表情'}：${e.url}`).join('\n');
      };

      const label = { 用户: '站内用户', 成员: '本群成员', 群: '站内群', 消息: '本群消息', 聊天记录: '站内聊天记录', 账号等级: '账号等级', 站公告: '站内公告', 任务: '群任务', 收藏: '本群收藏消息', 礼物: '礼物图鉴', 商品: '商店商品', 签到: '本群签到', 文件: '群文件', 群表情: '本群表情', 动态: '动态广场', 话题: '动态话题', 机器人: '机器人广场', 组队: '组队中心', 学生: 'CCW 学生', 帖子: 'CCW 帖子', 表情: 'CCW 表情包', 作品: 'CCW 作品', 创作者: 'CCW 创作者榜', 热词: 'CCW 搜索热词', 社区: 'CCW 社区', 作品详情: 'CCW 作品详情', 星球: 'CCW 星球', 推荐作者: 'CCW 推荐作者', 动态详情: '动态详情', 上下文: '消息上下文', 精华: '群精华消息', 公告: '群公告', 排行榜: '群排行榜' };
      const TYPE_LIST = '用户/成员/群/消息/聊天记录/动态/话题/机器人/组队/学生/帖子/表情/作品/作品详情/创作者/推荐作者/星球/热词/社区/动态详情/上下文/精华/公告/站公告/排行榜/账号等级/任务/收藏/礼物/商品/签到/文件/群表情';
      try {
        const wrap = (prefix, out) => (String(out).startsWith('Error:') ? String(out) : `${prefix}\n${out}`);
        // 关键词统一走 cleanKeyword：去掉模型粘在参数后的整句解释/括号备注，避免上游 422
        const kw = cleanKeyword(body);
        if (type === '用户') {
          if (!kw) return 'Error: 格式 :[>search用户关键词';
          return wrap('【站内用户】', await searchKukeUsers(kw));
        }
        if (type === '群') {
          if (!kw) return 'Error: 格式 :[>search群关键词';
          return wrap('【站内群】', await searchKukeGroups(kw));
        }
        if (type === '成员') {
          return wrap('【本群成员】', await searchMembers(kw));
        }
        if (type === '消息') {
          return wrap('【本群消息】', await searchMessages(body));
        }
        if (type === '动态') {
          return wrap('【动态广场】', await searchPosts(kw));
        }
        if (type === '话题') {
          return wrap('【动态话题】', await searchTopics(kw));
        }
        if (type === '机器人') {
          return wrap('【机器人广场】', await searchBots(kw));
        }
        if (type === '组队') {
          return wrap('【GameJam 组队中心】', await searchTeamup(kw));
        }
        if (type === '学生') {
          if (!kw) return 'Error: 格式 :[>search学生关键词';
          return wrap('【CCW 学生】', await searchCcwStudents(kw));
        }
        if (type === '帖子') {
          if (!kw) return 'Error: 格式 :[>search帖子关键词';
          return wrap('【CCW 帖子】', await searchCcwPosts(kw));
        }
        if (type === '表情') {
          if (!kw) return 'Error: 格式 :[>search表情关键词';
          return wrap('【CCW 表情包】', await searchCcwEmojis(kw));
        }
        if (type === '作品') {
          // 作品作者:昵称 → 列该作者的作品；作品精选 / 作品潜力 → CCW 榜单；作品关键词 → 按标题搜；作品（空）→ 热门推荐
          const am = body.match(/^作者[:：\s]*([\s\S]*)$/);
          if (am) {
            const author = cleanKeyword(am[1], 30);
            if (!author) return 'Error: 格式 :[>search作品作者:昵称（看某位作者的作品）';
            return wrap('【CCW 作品】', await searchCcwWorks('', { author }));
          }
          const curated = body.match(/^(精选|优秀|潜力|新作)[:：\s]*([\s\S]*)$/);
          if (curated) {
            const listName = /潜力|新作/.test(curated[1]) ? 'creation/potential/list' : 'creation/excellent/list';
            return wrap('【CCW 作品】', await searchCcwCuratedWorks(listName));
          }
          return wrap('【CCW 作品】', await searchCcwWorks(cleanKeyword(body, 40)));
        }
        if (type === '作品详情') {
          return wrap('【CCW 作品详情】', await searchCcwWorkDetail(kw || body));
        }
        if (type === '作品评论') {
          return wrap('【CCW 作品评论】', await searchCcwWorkComments(kw || body));
        }
        if (type === '星球') {
          if (!kw) return 'Error: 格式 :[>search星球关键词（CCW 星球/作品话题圈）';
          return wrap('【CCW 星球】', await searchCcwHashTags(kw));
        }
        if (type === '推荐作者') {
          return wrap('【CCW 推荐创作者】', await searchCcwRecommendedCreators());
        }
        if (type === '动态详情') {
          return wrap('【动态详情】', await searchPostDetail(body));
        }
        if (type === '上下文') {
          return wrap('【消息上下文】', await searchMessageContext(body));
        }
        if (type === '精华') {
          return wrap('【群精华消息】', await searchFeatured());
        }
        if (type === '公告') {
          return wrap('【群公告】', await searchAnnouncements());
        }
        if (type === '排行榜') {
          return wrap('【群排行榜】', await searchLeaderboard(kw));
        }
        if (type === '聊天记录') {
          return wrap('【站内聊天记录】', await searchChatHistory(kw));
        }
        if (type === '账号等级') {
          return wrap('【账号等级】', await searchAccountLevel(kw));
        }
        if (type === '任务') {
          return wrap('【群任务/待办】', await searchTasks(kw));
        }
        if (type === '收藏') {
          return wrap('【本群收藏消息】', await searchBookmarks(kw));
        }
        if (type === '站公告') {
          return wrap('【站内公告】', await searchSiteAnnouncements(kw));
        }
        if (type === '礼物') {
          return wrap('【礼物图鉴】', await searchGifts(kw));
        }
        if (type === '商品') {
          return wrap('【商店商品】', await searchShop(kw));
        }
        if (type === '签到') {
          return wrap('【本群签到】', await searchCheckin());
        }
        if (type === '文件') {
          return wrap('【群文件】', await searchGroupFiles(kw));
        }
        if (type === '群表情') {
          return wrap('【本群表情】', await searchGroupEmojis(kw));
        }
        if (type === '创作者') {
          return wrap('【CCW 创作者榜】', await searchCcwCreators(kw));
        }
        if (type === '热词') {
          return wrap('【CCW 热词】', await searchCcwHotWords());
        }
        if (type === '社区') {
          return wrap('【CCW 社区】', await searchCcwCommunity());
        }
        // 综合：站内用户 + 站内动态 + CCW 学生 + CCW 帖子 + CCW 作品
        if (!kw) return `Error: 说明要搜什么：:[>search关键词（综合），或 :[>search类型:关键词（${TYPE_LIST}）`;
        const allKw = kw;
        const [uR, pR, sR, cR, wR] = await Promise.all([
          safe(() => searchKukeUsers(allKw, 4)),
          safe(() => searchPosts(allKw)),
          safe(() => searchCcwStudents(allKw)),
          safe(() => searchCcwPosts(allKw)),
          safe(() => searchCcwWorks(allKw)),
        ]);
        const parts = [];
        parts.push(`【站内用户】\n${uR.ok ? uR.value : '不可用' + explainCommunityError(uR.error)}`);
        parts.push(`【动态广场】\n${pR.ok ? pR.value : '不可用' + explainCommunityError(pR.error)}`);
        parts.push(`【CCW 学生】\n${sR.ok ? sR.value : '不可用：' + String(sR.error?.message || sR.error).slice(0, 100)}`);
        parts.push(`【CCW 帖子】\n${cR.ok ? cR.value : '不可用：' + String(cR.error?.message || cR.error).slice(0, 100)}`);
        parts.push(`【CCW 作品】\n${wR.ok ? wR.value : '不可用：' + String(wR.error?.message || wR.error).slice(0, 100)}`);
        return parts.join('\n\n').slice(0, 3800);
      } catch (e) {
        return `搜索「${type}」失败${explainCommunityError(e)}`;
      }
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

  /**
   * :[>stickers —— 找表情包（本群自定义表情 + 收藏表情 + CCW 社区表情）
   * 统一入口：找到 url 配 :[>sendSticker链接 发到群里
   */
  tools.set('stickers', {
    description: '找表情包：搜本群自定义表情包 + 收藏表情 + CCW 社区表情包（按名字/关键词匹配）。格式 :[>stickers关键词（留空=列出本群与收藏全部）。返回的 url 配 :[>sendSticker图片直链 可直接发到群里。想发某个梗图/表情时先用它找。',
    run: async (arg, ctx = {}) => {
      const kw = String(arg || '').trim();
      const low = kw.toLowerCase();
      const parts = [];
      try {
        if (ctx.conversationId != null) {
          const emojis = await kukeGet(ctx, `/conversations/${ctx.conversationId}/emojis`);
          const arr = Array.isArray(emojis) ? emojis : [];
          const hit = arr.filter((e) => !low || String(e.name || '').toLowerCase().includes(low));
          parts.push(`【本群表情包 ${hit.length}/${arr.length}】\n${hit.slice(0, 10).map((e) => `${e.name}：${e.url}`).join('\n') || '（无匹配）'}`);
        }
      } catch (e) {
        parts.push(`【本群表情包不可用】${explainCommunityError(e)}`);
      }
      try {
        const favs = await kukeGet(ctx, '/stickers/favorites');
        const arr = Array.isArray(favs) ? favs : [];
        parts.push(`【收藏表情包 ${arr.length}】\n${arr.slice(0, 10).map((s) => s.url).join('\n') || '（空）'}`);
      } catch (e) {
        parts.push(`【收藏表情包不可用】${explainCommunityError(e)}`);
      }
      if (kw) {
        try {
          const doFetch = ctx._fetch || fetch;
          const all = await ccwOpenPost('emoji/all', {}, doFetch);
          const arr = Array.isArray(all) ? all : [];
          const hit = arr.filter((e) => String(e.name || '').toLowerCase().includes(low));
          parts.push(`【CCW 表情包 ${hit.length}/${arr.length}】\n${hit.slice(0, 10).map((e) => `${e.name}：${e.imageUrl}`).join('\n') || '（CCW 里没有同名表情，可换近义关键词）'}`);
        } catch (e) {
          parts.push(`【CCW 表情包不可用】${String(e.message).slice(0, 100)}`);
        }
      }
      return parts.join('\n\n').slice(0, 3800);
    },
  });

  /**
   * 管理员能力（机器人是群管理员时服务端才放行 _require_bot_staff）：
   * 禁言 / 踢人 / 审批入群申请。只该在明确被要求或明显违规时用。
   */
  tools.set('mute', {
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
    description: '审批入群申请。格式：:[>review 列出待审批（含申请ID、申请人昵称/资料和留言）；:[>review申请ID 同意 或 :[>review申请ID 拒绝 处理一条。',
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
          const lines = [];
          for (const r of list.slice(0, 10)) {
            const uid = r.user_id ?? r.user?.id ?? r.applicant_id;
            let who = '';
            if (r.user?.nickname) who = r.user.nickname;
            else if (r.nickname) who = r.nickname;
            else if (uid != null && typeof (ctx.getUser || getUser) === 'function') {
              try {
                const got = await (ctx.getUser || getUser)(uid);
                const u = got?.user || got;
                if (u) who = u.nickname || '';
              } catch { /* 查不到 */ }
            }
            let extra = '';
            if (uid != null && typeof (ctx.getUser || getUser) === 'function') {
              try {
                const got = await (ctx.getUser || getUser)(uid);
                const u = got?.user || got;
                const bits = [];
                if (u?.username) bits.push(`@${u.username}`);
                if (u?.account_level != null) bits.push(`账号等级Lv.${u.account_level}`);
                if (u?.ccw_name || u?.ccw_student_oid) bits.push(`CCW：${u.ccw_name || u.ccw_student_oid}`);
                if (u?.bio) bits.push(`简介：${String(u.bio).slice(0, 30)}`);
                if (bits.length) extra = `（${bits.join('，')}）`;
              } catch { /* 忽略 */ }
            }
            lines.push(`申请#${r.id} · 用户${uid ?? '?'}${who ? `「${who}」` : ''}${extra}${r.request_note ? ` · 留言:${String(r.request_note).slice(0, 40)}` : ''}`);
          }
          return lines.join('\n');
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
  tools.set('groupInfo', {
    description: '获取当前群的基本信息：群名、简介、群公告、群人数、慢速模式、进群方式。有人问“这个群是干嘛的/群规是什么/多少人”时用。',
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

  /** :[>members —— 群成员名单（id、昵称、用户名、角色、头衔、等级、CCW 号） */
  tools.set('members', {
    description: '获取当前群的成员名单（用户ID、昵称、用户名、群主/管理员/成员、头衔、等级、CCW 号/粉丝），最多 60 人。有人问“群里都有谁/谁是管理员”，或需要按名字 @ 人或找某个人的用户ID 时用；按关键词找人用 :[>search成员关键词 更准。',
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
          const o = {
            // id 用来 @ 人：<at id="643"/>；不带 id 的 <at/> 只会 @ 当前跟你说话的人
            id,
            昵称: m.nickname || m.remark || u.nickname || u.display_name || u.username || `用户${id || '?'}`,
            角色: m.role === 'owner' ? '群主' : m.role === 'admin' ? '管理员' : '成员',
          };
          putIf(o, '用户名', u.username);
          putIf(o, '头衔', m.title);
          putIf(o, '群等级', m.level);
          putIf(o, '账号等级', u.account_level);
          putIf(o, 'CCW号', u.ccw_student_oid);
          putIf(o, 'CCW粉丝', u.ccw_follower_count);
          putIf(o, '简介', u.bio ? String(u.bio).slice(0, 30) : undefined);
          if (m.muted) o.禁言 = true;
          return o;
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
    description: '把一张网络图片发到群里。格式 :[>sendImage图片直链(png/jpg/gif，≤8MB)。写在正文里的外站图片链接客户端不一定渲染，用这个工具才稳。发某人头像建议直接用 :[>avatar昵称或ID。',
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
    description: '把一张网络图片当表情包发到群里（比 sendImage 更像表情包、显示为小图）。格式 :[>sendSticker图片直链(png/jpg/gif，≤8MB)。有人说“发个表情包/斗图”时用；先用 :[>stickers关键词 找表情链接。',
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

  /** :[>quote —— 发一条带引用的消息（引用指定消息的原话或刚回复的那条） */
  tools.set('quote', {
    description: '发一条引用回复：引用某条消息并说一句话。格式 :[>quote消息ID 内容（消息ID 来自记录里的 #数字；不写ID = 引用你正在回的那条）。例：:[>quote1648674 我同意。只在需要明确回应某句话时用；普通回复不需要引用。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.quoteMessage !== 'function') return 'Error: 缺少会话上下文';
      const raw = String(arg || '').trim();
      if (!raw) return 'Error: 格式 :[>quote消息ID 内容';
      const m = raw.match(/^(?:#?)(\d+)\s+([\s\S]+)$/);
      const messageId = m ? Number(m[1]) : undefined;
      const content = (m ? m[2] : raw).trim();
      if (!content) return 'Error: 格式 :[>quote消息ID 内容（要写引用后说的话）';
      try {
        const r = await ctx.quoteMessage(messageId, content);
        return r || `已发出引用回复（消息 #${messageId ?? '当前'}）`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /** :[>unreact —— 取消自己给某条消息点的表情回应（Bot API DELETE reactions/{emoji}） */
  tools.set('unreact', {
    description: '取消自己给某条消息点的表情回应（不是切换，没有就忽略）。格式 :[>unreact消息ID 表情（表情留空=👍）。消息ID 是 # 后面的长数字。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.deleteReaction !== 'function') return 'Error: 当前驱动不支持取消回应';
      const parts = String(arg || '').trim().split(/\s+/);
      const messageId = Number(parts[0]);
      const emoji = (parts[1] && parts[1].length <= 8 && !/^[<:]/.test(parts[1])) ? parts[1] : '👍';
      if (!Number.isFinite(messageId) || messageId <= 0) return 'Error: 格式 :[>unreact消息ID 表情';
      try {
        await ctx.deleteReaction(messageId, emoji);
        return `已取消 ${emoji}（消息 #${messageId}）`;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>edit —— 修改机器人自己消息里的按钮状态（Bot API 唯一支持的消息内容修改入口：
   * PATCH /bot-api/conversations/{cid}/messages/{mid}/components/{cid}）
   * 机器人不能用这个改文本/删别人的消息；改文本只能 recall 后重发。
   */
  tools.set('edit', {
    description: '修改你自己发过的消息里的按钮状态（仅 Bot API 支持：改文案/样式/禁用；不能改普通文本，文本说错了用 :[>recall撤回重发）。格式 :[>edit消息ID 按钮ID label=新文案 variant=success|danger|warning|primary|default disabled=true border_color=#RRGGBB text_color=#RRGGBB background_color=#RRGGBB [user=用户ID]（加 user= 表示只对该用户单独更新）。例：:[>edit1648000 checkin label=已签到 disabled=true variant=success。只改你自己发的、带 <button id="..."> 的消息。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.updateComponent !== 'function') return 'Error: 当前驱动不支持更新按钮';
      const raw = String(arg || '').trim();
      const parts = raw.split(/\s+/);
      const messageId = Number(parts[0]);
      const componentId = parts[1];
      if (!Number.isFinite(messageId) || messageId <= 0 || !componentId) {
        return 'Error: 格式 :[>edit消息ID 按钮ID label=新文案 disabled=true variant=success（只支持修改机器人自己消息里的按钮）';
      }
      const patch = {};
      for (const kv of parts.slice(2)) {
        const m = kv.match(/^([a-z_]+)=(.*)$/i);
        if (!m) continue;
        const k = m[1].toLowerCase();
        let v = m[2];
        if (k === 'disabled') v = /^(true|1|yes|on)$/i.test(v);
        else if (k === 'scope') v = v === 'user' ? 'user' : 'global';
        else if (k === 'user' || k === 'user_id') { patch.scope = 'user'; v = Number(v); }
        else if (/color$/i.test(k)) { /* keep */ } else if (!['label', 'variant'].includes(k)) continue;
        patch[k === 'user' || k === 'user_id' ? 'user_id' : k] = v;
      }
      if (!Object.keys(patch).length) return 'Error: 至少给一个要改的字段，如 label=已签到 disabled=true variant=success';
      try {
        const r = await ctx.updateComponent(messageId, componentId, patch);
        return `已更新消息 #${messageId} 的按钮 ${componentId}${r?.scope === 'user' ? '（仅对该用户）' : ''}`;
      } catch (e) {
        const msg = String(e.message || e);
        if (/404|not found|不存在/i.test(msg)) return `Error: 修改失败：只能修改你自己发过的消息里的按钮（${msg.slice(0, 120)}）。文本内容 Bot API 不支持编辑，需用 :[>recall撤回后重发。`;
        return `Error: ${msg}`;
      }
    },
  });

  /** :[>message —— 查单条消息详情（Bot API 拉取；群聊上下文搜索用 :[>search消息） */
  tools.set('message', {
    description: '按消息ID 查看某条消息的详情（发送者、时间、内容/引用/红包等）。格式 :[>message消息ID。消息ID 是聊天记录里 # 后面的长数字。',
    run: async (arg, ctx = {}) => {
      if (typeof ctx.getMessage !== 'function') return 'Error: 缺少会话上下文';
      const id = String(arg || '').match(/\d+/)?.[0];
      if (!id) return 'Error: 格式 :[>message消息ID';
      try {
        const m = await ctx.getMessage(Number(id));
        if (!m) return `（没有找到消息 #${id}，可能已撤回或不在本群）`;
        return JSON.stringify({
          id: m.id,
          发送者: m.sender_display_name || m.sender?.nickname || `用户${m.sender_id ?? '?'}`,
          发送者ID: m.sender_id,
          群等级: m.sender_level ?? undefined,
          内容: humanizeMessageContent(m),
          时间: m.created_at,
          引用: m.metadata?.quote?.preview ? String(m.metadata.quote.preview).slice(0, 120) : undefined,
        });
      } catch (e) {
        return `Error: ${e.message}`;
      }
    },
  });

  /**
   * :[>history —— 翻这个群最近的聊天记录（走 GET /messages 的分页能力）
   */
  tools.set('history', {
    description: '翻最近群聊记录（默认 15 条，最多 50）。有人问"刚才聊了什么""谁之前说过xx""把上面的话接下去"时用；要按关键词/发送者找更早的消息用 :[>search消息关键词。',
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
