/**
 * 会话与轮次管理。
 *
 * 一轮 Agent 可能跑几十秒甚至几分钟（本地模型）：HTTP 请求只负责启动任务，
 * 客户端轮询 / SSE 拿进度与结果，避免长连接超时。
 */
const crypto = require('node:crypto');

const MAX_TURNS = 40;

class SessionStore {
  constructor() {
    this.sessions = new Map();
    this.turns = new Map();
  }

  get(id = 'main') {
    if (!this.sessions.has(id)) {
      this.sessions.set(id, {
        id,
        history: [],          // 仅保留 user/assistant 文本（压缩后）
        pending: null,        // 待确认写操作 {messages, toolCallId, providerId, sql, purpose, token, risk}
        providerIds: [],
        turns: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    return this.sessions.get(id);
  }

  reset(id = 'main') {
    const s = this.get(id);
    s.history = [];
    s.pending = null;
    s.turns = 0;
    s.updatedAt = new Date().toISOString();
    return s;
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      turns: s.turns,
      pending: Boolean(s.pending),
      updatedAt: s.updatedAt,
    }));
  }

  runningTurn(sessionId) {
    return [...this.turns.values()].find((t) => t.sessionId === sessionId && t.status === 'running') || null;
  }

  createTurn(sessionId) {
    const turn = {
      id: `turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      sessionId,
      status: 'running',
      progress: { phase: 'queued', text: '', trace: [] },
      startedAt: Date.now(),
      finishedAt: null,
      result: null,
      error: null,
    };
    this.turns.set(turn.id, turn);
    const finished = [...this.turns.values()]
      .filter((t) => t.status !== 'running')
      .sort((a, b) => b.startedAt - a.startedAt);
    for (const t of finished.slice(MAX_TURNS)) this.turns.delete(t.id);
    return turn;
  }

  finishTurn(turn, result) {
    turn.result = result;
    turn.status = 'finished';
    turn.finishedAt = Date.now();
  }

  failTurn(turn, error) {
    turn.error = String(error?.message || error);
    turn.status = 'error';
    turn.finishedAt = Date.now();
  }

  getTurn(id) {
    return this.turns.get(id) || null;
  }

  turnPayload(turn) {
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      elapsedMs: (turn.finishedAt || Date.now()) - turn.startedAt,
      progress: turn.status === 'running' ? turn.progress : undefined,
      result: turn.result,
      error: turn.error,
    };
  }
}

const store = new SessionStore();

module.exports = { SessionStore, store };
