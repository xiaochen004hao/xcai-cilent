/** 库的错误类型集合 */

export class ChatGLMError extends Error {
  constructor(message, { code, status, rid, response } = {}) {
    super(message);
    this.name = 'ChatGLMError';
    this.code = code;
    this.status = status;
    this.rid = rid;
    this.response = response;
  }
}

/** 业务信封 status != 0 */
export class ApiError extends ChatGLMError {
  constructor(message, meta) {
    super(message, meta);
    this.name = 'ApiError';
  }
}

/** 未登录 / token 失效 */
export class AuthError extends ChatGLMError {
  constructor(message, meta) {
    super(message, meta);
    this.name = 'AuthError';
  }
}

/** 凭证缺失或格式错误 */
export class CredentialError extends ChatGLMError {
  constructor(message, meta) {
    super(message, meta);
    this.name = 'CredentialError';
  }
}

/** SSE 流返回 error 收尾 */
export class StreamError extends ChatGLMError {
  constructor(message, meta) {
    super(message, meta);
    this.name = 'StreamError';
  }
}

/** 参数错误 */
export class ValidationError extends ChatGLMError {
  constructor(message, meta) {
    super(message, meta);
    this.name = 'ValidationError';
  }
}
