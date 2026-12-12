import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { SESSION_STORE_FILE } from './constants.js';

/**
 * 会话记录仓库。
 *
 * 只记录"通过本库创建的会话"：conversation_id 由首帧回传后立刻登记，
 * 之后本地保存标题、模型、思考强度、消息数等元数据，方便跨进程继续对话。
 *
 * 存储格式：JSON 文件 { version, sessions: [...] }，原子写。
 */
export class SessionStore {
  constructor({ storageDir = process.cwd(), filePath } = {}) {
    this.storageDir = storageDir;
    this.filePath = filePath || path.join(storageDir, SESSION_STORE_FILE);
    /** @type {Array<object>} */
    this.sessions = [];
    this.loaded = false;
  }

  async load() {
    try {
      const text = await readFile(this.filePath, 'utf8');
      const data = JSON.parse(text);
      this.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    } catch (err) {
      if (err?.code === 'ENOENT') this.sessions = [];
      else throw new Error(`读取会话记录失败: ${err.message}`, { cause: err });
    }
    this.loaded = true;
    return this.sessions;
  }

  async save() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify(
      { version: 1, updatedAt: new Date().toISOString(), sessions: this.sessions },
      null,
      2
    );
    await writeFile(`${this.filePath}.tmp`, payload, 'utf8');
    await rename(`${this.filePath}.tmp`, this.filePath);
  }

  /** 确保已加载 */
  async ensureLoaded() {
    if (!this.loaded) await this.load();
  }

  /** 新增或更新一条会话记录（按 conversation_id 去重） */
  async upsert(meta) {
    await this.ensureLoaded();
    const idx = this.sessions.findIndex((s) => s.conversationId === meta.conversationId);
    const record = {
      ...(idx >= 0 ? this.sessions[idx] : {}),
      ...meta,
      updatedAt: new Date().toISOString(),
      createdAt: (idx >= 0 ? this.sessions[idx].createdAt : null) || new Date().toISOString(),
    };
    if (idx >= 0) this.sessions[idx] = record;
    else this.sessions.push(record);
    await this.save();
    return record;
  }

  /** 按 conversation_id 取记录 */
  async get(conversationId) {
    await this.ensureLoaded();
    return this.sessions.find((s) => s.conversationId === conversationId) || null;
  }

  /** 列出记录，可按 assistantId / model 过滤 */
  async list({ assistantId, model, limit } = {}) {
    await this.ensureLoaded();
    let list = [...this.sessions];
    if (assistantId) list = list.filter((s) => s.assistantId === assistantId);
    if (model) list = list.filter((s) => s.model === model);
    list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    if (limit) list = list.slice(0, limit);
    return list;
  }

  /** 删除一条记录 */
  async remove(conversationId) {
    await this.ensureLoaded();
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.conversationId !== conversationId);
    if (this.sessions.length !== before) await this.save();
    return before !== this.sessions.length;
  }

  /** 清空所有本地记录（不影响服务端会话） */
  async clear() {
    this.sessions = [];
    await this.save();
  }
}
