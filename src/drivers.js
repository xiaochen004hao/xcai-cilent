/**
 * KuKeChat 适配层。
 * Scratch 里用 kukechat 扩展：whenBotEvent / botMessages / botSendMessage / botGroupInfo / kukeInfo。
 * 这里提供两种实现：
 *   - DemoDriver：命令行模拟群聊，无需网络即可跑通完整逻辑
 *   - HttpDriver：对接一个本地 HTTP 桥（把真实机器人的 webhook 转成统一接口）
 */

let seq = 0;
function nextId() { return String(Date.now()) + '-' + (++seq); }

/** 命令行模拟：把用户输入当作群消息，机器人回复打印到 stdout */
export class DemoDriver {
  constructor({ conversationId = 'demo-group', users = ['小明', '张三'] } = {}) {
    this.conversationId = conversationId;
    this.users = users;
    this.messages = [];
    this._handler = null;
  }

  onEvent(fn) { this._handler = fn; }

  /** 模拟群里有人发消息 */
  async userSay(content, name = this.users[0]) {
    const event = {
      id: nextId(),
      event_type: 'message.created',
      conversation_id: this.conversationId,
      sender_display_name: name,
      sender: { nickname: name, is_bot: false },
      content,
      create_time: new Date().toISOString(),
    };
    this.messages.push({
      id: event.id,
      sender_display_name: name,
      sender: { is_bot: false },
      content,
      role: 'user',
    });
    await this._handler?.('message.created', event);
    return event;
  }

  async sendMessage(conversationId, content) {
    console.log(`\n  >>> ${content}\n`);
    this.messages.push({
      id: nextId(), conversation_id: conversationId,
      sender_display_name: 'XCAI', sender: { is_bot: true },
      content, role: 'assistant',
    });
  }

  async getMessages(conversationId, limit = 50) {
    return this.messages.slice(-limit);
  }

  async getGroupTitle() { return '演示群聊'; }
  async getOnlineUsers() {
    return JSON.stringify(this.users.map((name, i) => ({
      id: i + 1, username: `user${i + 1}`, nickname: name,
    })));
  }
}

/**
 * HTTP 桥驱动：约定桥服务提供以下端点（见 README）：
 *   POST /events            注册回调（桥收到机器人事件时 POST 回来）→ 本进程起一个本地 server 更简单
 *   GET  /messages?cid=&limit=
 *   POST /messages          { conversation_id, content }
 *   GET  /group?cid=        -> { title }
 *   GET  /online-users      -> 用户数组
 *
 * 这里实现为：本进程监听一个回调端口，桥把事件 POST 过来；同时通过 API 拉取/发送消息。
 */
import http from 'node:http';

export class HttpDriver {
  constructor({ apiBase, botKey, callbackPath = '/xcai/event', callbackPort = 8323, host = '0.0.0.0', log = () => {} }) {
    this.apiBase = apiBase.replace(/\/$/, '');
    this.botKey = botKey;
    this.callbackPath = callbackPath;
    this.callbackPort = callbackPort;
    this.host = host;
    this.log = log;
    this._handler = null;
    this._server = null;
  }

  onEvent(fn) { this._handler = fn; }

  /** 启动本地 HTTP 服务，接收桥转发过来的事件 */
  listen() {
    if (this._server) return Promise.resolve();
    this._server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === this.callbackPath) {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
          try {
            const data = JSON.parse(body);
            const type = data.event_type || data.type || 'message.created';
            await this._handler?.(type, data);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    return new Promise((resolve) => this._server.listen(this.callbackPort, this.host, () => {
      this.log(`[driver] 事件回调已监听 http://${this.host}:${this.callbackPort}${this.callbackPath}`);
      resolve();
    }));
  }

  async _api(path, options = {}) {
    const res = await fetch(`${this.apiBase}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.botKey}`,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`桥 API ${path} 返回 ${res.status}`);
    return res.json();
  }

  async sendMessage(conversationId, content) {
    // Scratch 的 :[metadata] 约定：正文 + :[metadata]{...} 时把 metadata 拆成独立字段
    const marker = ':[metadata]';
    let message = content, metadata;
    const idx = content.indexOf(marker);
    if (idx !== -1) {
      message = content.slice(0, idx).replace(/[\r\n]+$/, '');
      try { metadata = JSON.parse(content.slice(idx + marker.length)); } catch {}
    }
    await this._api('/messages', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: conversationId, content: message, ...(metadata ? { metadata } : {}) }),
    });
  }

  async getMessages(conversationId, limit = 50) {
    const q = new URLSearchParams({ cid: conversationId, limit: String(limit) });
    const data = await this._api(`/messages?${q}`);
    return Array.isArray(data) ? data : (data.messages || []);
  }

  async getGroupTitle(conversationId) {
    const data = await this._api(`/group?cid=${encodeURIComponent(conversationId)}`);
    return data.title || '';
  }

  async getOnlineUsers() {
    const data = await this._api('/online-users');
    return Array.isArray(data) ? data : (data.users || []);
  }
}
