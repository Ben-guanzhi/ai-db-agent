/**
 * AgentClient —— 数据库客户端嵌入 Agent 的 10 行入口（拓扑 B）。
 *
 * ```js
 * import { AgentClient } from '@ai-db-agent/sdk';
 *
 * const agent = new AgentClient({ server: 'http://127.0.0.1:3820' });
 * agent.onExecute(async (req) => {
 *   const ok = await myGuiApp.confirmDialog(req.sql, req.purpose);
 *   if (!ok) return { status: 'rejected' };
 *   return myGuiApp.runSql(req.sql);      // 用客户端自己的连接与权限执行
 * });
 * await agent.connect();
 * const result = await agent.chat('统计各部门平均薪资', { connection: myGuiApp.currentConn });
 * ```
 *
 * 执行权始终在客户端：Agent 只发 SQL + purpose + confirmToken，
 * 客户端可以拦截、确认、改写或用更高权限执行。
 */
import { randomUUID } from 'node:crypto';
import { CallbackServer } from './callback-server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AgentClient {
  /**
   * @param {object} opts
   * @param {string} [opts.server='http://127.0.0.1:3820']
   * @param {string} [opts.id] 客户端 ID（默认随机）
   * @param {string} [opts.name='数据库客户端']
   * @param {object} [opts.policy] { autoApproveReadonly, requireConfirm, custom }
   * @param {number} [opts.callbackPort=0]
   * @param {string} [opts.callbackHost='127.0.0.1']
   * @param {object} [opts.connection] 当前连接上下文（dialect/mode/schema）
   * @param {Function} [opts.onExecute]
   */
  constructor({
    server = 'http://127.0.0.1:3820',
    id = `client_${randomUUID().slice(0, 8)}`,
    name = '数据库客户端',
    policy = { autoApproveReadonly: true, requireConfirm: true },
    callbackPort = 0,
    callbackHost = '127.0.0.1',
    connection = null,
    onExecute = null,
  } = {}) {
    this.server = String(server).replace(/\/$/, '');
    this.id = id;
    this.name = name;
    this.policy = policy;
    this.callbackHost = callbackHost;
    this.callbackPort = callbackPort;
    this.connection = connection;
    this.executeHandler = onExecute;
    this.callback = null;
    this.registered = false;
  }

  onExecute(fn) {
    this.executeHandler = fn;
    return this;
  }

  /** 当前连接上下文：客户端决定给 Agent 看什么（可只给 schema，不给密码） */
  setConnection(connection) {
    this.connection = connection;
    return this;
  }

  async connect() {
    if (this.registered) return this;
    this.callback = new CallbackServer({
      host: this.callbackHost,
      port: this.callbackPort,
      handler: (payload) => this.handleCallback(payload),
    });
    const callbackUrl = await this.callback.start();

    const res = await fetch(`${this.server}/agent/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: this.id, name: this.name, callbackUrl, policy: this.policy }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      await this.callback.stop();
      throw new Error(`注册客户端失败（${res.status}）：${data.error || '未知错误'}`);
    }
    this.registered = true;
    return this;
  }

  async handleCallback(payload) {
    if (payload.method === 'schema') {
      const schema = this.connection?.schema || { tables: [] };
      return { status: 'ok', schema };
    }
    if (payload.method === 'execute') {
      if (!this.executeHandler) {
        return { status: 'rejected', reason: '客户端未注册 onExecute' };
      }
      // 客户端可自行决定是否确认；policy 只是 Agent 侧的默认提示
      return await this.executeHandler({
        ...payload,
        confirmToken: payload.confirmToken || null,
      });
    }
    return { status: 'error', error: `未知回调方法: ${payload.method}` };
  }

  /**
   * 发起一次对话，返回 Agent 结果（阻塞到本轮结束）。
   * @param {string} question
   * @param {object} [opts] { connection, sessionId, timeoutMs, onProgress }
   */
  async chat(question, { connection = this.connection, sessionId, timeoutMs = 300000, onProgress } = {}) {
    await this.connect();
    const startRes = await fetch(`${this.server}/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: this.id,
        question,
        sessionId,
        connectionContext: connection || {
          dialect: 'unknown',
          mode: 'readonly',
          schema: { tables: [] },
        },
      }),
    });
    const start = await startRes.json().catch(() => ({}));
    if (!startRes.ok) throw new Error(`发起对话失败（${startRes.status}）：${start.error || '未知错误'}`);

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (Date.now() > deadline) throw new Error('等待 Agent 结果超时');
      await sleep(600);
      const res = await fetch(`${this.server}/agent/turn/${start.turnId}`);
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`读取结果失败（${res.status}）：${payload.error || '未知错误'}`);
      if (payload.status === 'running') {
        if (onProgress && payload.progress) onProgress(payload.progress);
        continue;
      }
      if (payload.error) throw new Error(payload.error);
      return payload.result;
    }
  }

  /** 订阅某个会话的 SSE 事件（需要自行处理流） */
  async events(sessionId, onEvent) {
    const res = await fetch(`${this.server}/agent/events/${encodeURIComponent(sessionId)}`, {
      headers: { Accept: 'text/event-stream' },
    });
    if (!res.ok) throw new Error(`订阅事件失败（${res.status}）`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          try { onEvent(JSON.parse(dataLine.slice(6))); } catch { /* 忽略心跳 */ }
        }
      }
    }
  }

  async close() {
    if (this.callback) await this.callback.stop();
    if (this.registered) {
      try {
        await fetch(`${this.server}/agent/clients/${encodeURIComponent(this.id)}`, { method: 'DELETE' });
      } catch { /* 服务已关闭 */ }
    }
    this.registered = false;
  }
}

export { CallbackServer };
export default AgentClient;
