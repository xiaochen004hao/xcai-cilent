/** chatglm-web-client —— 智谱清言网页端 GLM-5.4 JS 封装 */

export { ChatGLMClient } from './client.js';
export { Conversation } from './conversation.js';
export { Credentials, CredentialStore, CredentialSources } from './credentials.js';
export { SessionStore } from './store.js';
export { HttpClient } from './http.js';
export {
  ChatGLMError,
  ApiError,
  AuthError,
  CredentialError,
  StreamError,
  ValidationError,
} from './errors.js';
export { parseSSE, aggregateFrames, consumeStream } from './sse.js';
export { computeSign, signHeaders, decodeJwtPayload, parseCookieString } from './utils.js';
export {
  BASE_URL,
  SIGN_SECRET,
  ASSISTANT_MAIN,
  DEFAULT_MODEL,
  THINKING_LEVELS,
  ENDPOINTS,
} from './constants.js';

/** 默认导出主客户端 */
export { ChatGLMClient as default } from './client.js';
