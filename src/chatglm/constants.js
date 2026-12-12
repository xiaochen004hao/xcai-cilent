/**
 * chatglm.cn 网页端私有接口常量
 *
 * 来源：2026-09-29 Fiddler 抓包实证（511 个会话），see docs/PROTOCOL.md
 * 这些值可能随前端版本更新而变化；集中放在这里便于维护。
 */

export const BASE_URL = 'https://chatglm.cn';

/** 签名密钥：网页端 JS 中硬编码的共享协议指纹 */
export const SIGN_SECRET = '8a1317a7468aa3ad86e997d08f3f31cb';

/** 主对话助手 ID（ChatGLM），一个"会话"= (assistant_id, conversation_id) 二元组 */
export const ASSISTANT_MAIN = '65940acff94777010aa6b796';

/** 默认模型：GLM-5.4 (2026-11-23 上线) */
export const DEFAULT_MODEL = 'glm-5.4';

/**
 * 思考强度。chatglm.cn 界面三档 ↔ 请求字段映射。
 *
 * 2026-12-12 用户在网页端分别用 快速/深度/极致 三档抓包（同一会话、同一条"？"），
 * 三个请求逐字段对比，唯一变化的是 chat_mode，reasoning_effort 恒为 "high"：
 *   快速：chat_mode: ""             reasoning_effort: "high"
 *   深度：chat_mode: "thinking"     reasoning_effort: "high"
 *   极致：chat_mode: "deep_thinking" reasoning_effort: "high"
 * 旧结论（effort: ''/high/max 区分档位）是抓包不全导致的误判，已废弃。
 */
export const THINKING_LEVELS = Object.freeze({
  fast: Object.freeze({ name: '快速', effort: 'high', chatMode: '' }),
  deep: Object.freeze({ name: '深度', effort: 'high', chatMode: 'thinking' }),
  max: Object.freeze({ name: '极致', effort: 'high', chatMode: 'deep_thinking' }),
});

/** 端点路径（统一前缀 BASE_URL，全部需要签名头） */
export const ENDPOINTS = Object.freeze({
  refresh: '/chatglm/user-api/user/refresh',
  userInfo: '/chatglm/user-api/user/info',
  availableModels: '/chatglm/agent-api/operation/detail?tag=available_models',
  recentList: '/chatglm/mainchat-api/conversation/recent_list',
  messages: '/chatglm/mainchat-api/conversation/messages',
  stream: '/chatglm/backend-api/assistant/stream',
  chatUpload: '/chatglm/productivity-api/file/chat_upload',
  stopStream: '/chatglm/mainchat-api/stream/stop_stream',
  deleteConversations: '/chatglm/mainchat-api/conversation/bulk_delete',
  modifyTitle: '/chatglm/mainchat-api/conversation/modify_title',
  getTitle: '/chatglm/mainchat-api/conversation/title',
});

/** 业务头（非鉴权，伪装成 pc 网页端） */
export const APP_HEADERS = Object.freeze({
  'App-Name': 'chatglm',
  'X-App-Platform': 'pc',
  'X-App-Version': '0.0.1',
  'X-App-fr': 'default',
  'X-Lang': 'zh',
  'X-Device-Model': '',
  'X-Device-Brand': '',
  Origin: 'https://chatglm.cn',
  Referer: 'https://chatglm.cn/main/alltoolsdetail',
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
});

/** 默认会话记录文件名（保存在用户传入的 storageDir 下） */
export const SESSION_STORE_FILE = 'chatglm-sessions.json';
/** 默认凭证缓存文件名 */
export const CREDENTIAL_FILE = 'chatglm-credentials.json';
