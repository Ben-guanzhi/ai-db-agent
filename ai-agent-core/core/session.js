/**
 * 会话与轮次管理。
 *
 * - 持久会话树（批次 4）：每个会话由 `SessionTree`（data/sessions/<id>.jsonl）追加节点组成；
 *   `session.history` 是从当前叶子展开得到的派生视图；进程重启后再次 `get(id)` 自动加载并恢复未确认挂起态。
 * - 运行态轮次（`turns` Map，`MAX_TURNS = 40`）仍只存内存，与持久会话树解耦。
 *
 * 一轮 Agent 可能跑几十秒甚至几分钟（本地模型）：HTTP 请求只负责启动任务，
 * 客户端轮询 / SSE 拿进度与结果，避免长连接超时。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const configStore = require('../infra/config');
const confirm = require('./confirm');
const { SessionTree, assertSafeSessionId } = require('./session-tree');

const MAX_TURNS = 40;

function countBranchTurns(tree) {
  const { messages } = tree.contextMessages();
  return messages.filter((m) => m.role === 'user' && !String(m.content).startsWith('[系统]')).length;
}

function restoreProviderIds(tree) {
  const pathArr = tree.pathTo();
  for (let i = pathArr.length - 1; i >= 0; i--) {
    const n = pathArr[i];
    if (n.type === 'reset') return [];
    if (Array.isArray(n.payload?.providerIds)) return [...n.payload.providerIds];
  }
  return [];
}

class SessionStore {
  constructor({ dir = path.join(configStore.DATA_DIR, 'sessions') } = {}) {
    this.sessions = new Map();
    this.turns = new Map();
    this.dir = dir;
  }

  _hydrateFromTree(id, tree) {
    const now = new Date().toISOString();
    const s = {
      id,
      history: tree.derivedHistory(),
      pending: null,
      pendingQueue: [],
      deferredCalls: [],
      providerIds: restoreProviderIds(tree),
      turns: countBranchTurns(tree),
      createdAt: tree.order.length ? tree.getNode(tree.order[0]).at : now,
      updatedAt: now,
      _tree: tree,
    };
    const snap = tree.pendingSnapshot();
    if (snap?.pending) {
      Object.assign(s, {
        pending: { ...snap.pending, messages: snap.headMessages || [] },
        pendingQueue: snap.pendingQueue || [],
        deferredCalls: snap.deferredCalls || [],
        allPendingItems: snap.allPendingItems || [],
        allBatchCalls: snap.allBatchCalls || [],
        originalToolCalls: snap.originalToolCalls || [],
      });
      // 重启后内存一次性令牌表已清空；为未消费的挂起项重新签发令牌（SQL/目的/risk 不变，仍受 pipeline 与守卫复核）
      const reissue = (item) => {
        if (!item || !item.sql) return;
        try {
          confirm.revoke(item.token);
          const fresh = confirm.issue({ providerId: item.providerId, sql: item.sql, purpose: item.purpose || '', risk: item.risk || 'medium' });
          item.token = fresh.token;
          item.tokenExpiresAt = fresh.expiresAt;
        } catch { /* 忽略单项重签失败 */ }
      };
      reissue(s.pending);
      for (const q of s.pendingQueue) reissue(q);
      for (const item of s.allPendingItems) {
        // 若 allPendingItems 引用了旧 token 副本，同步为 pending / pendingQueue 中对应项的新 token
        const match = [s.pending, ...s.pendingQueue].find((x) => x && x.toolCallId === item.toolCallId);
        if (match) {
          item.token = match.token;
          item.tokenExpiresAt = match.tokenExpiresAt;
        }
      }
    }
    return s;
  }

  get(id = 'main') {
    const key = String(id || 'main');
    if (!this.sessions.has(key)) {
      let tree = null;
      // 合法文件 ID 才尝试落盘加载；不合法 ID（如特殊字符）退化为纯内存隔离会话，绝不拼路径穿越
      if (/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
        tree = new SessionTree(key, { dir: this.dir, load: true });
      }
      const now = new Date().toISOString();
      const s = tree
        ? this._hydrateFromTree(key, tree)
        : {
          id: key,
          history: [],
          pending: null,
          pendingQueue: [],
          deferredCalls: [],
          providerIds: [],
          turns: 0,
          createdAt: now,
          updatedAt: now,
          _tree: null,
        };
      this.sessions.set(key, s);
    }
    return this.sessions.get(key);
  }

  reset(id = 'main') {
    const s = this.get(id);
    s.history = [];
    s.pending = null;
    s.pendingQueue = [];
    s.deferredCalls = [];
    s.allPendingItems = [];
    s.allBatchCalls = [];
    s.originalToolCalls = [];
    s.turns = 0;
    s.updatedAt = new Date().toISOString();
    if (s._tree) {
      // 非破坏性重置：追加 reset 节点，原分支历史保留在树与 JSONL 中可回看/分叉
      s._tree.append('reset', { reason: 'chat/reset' });
      s._tree.append('confirm', { state: 'cleared' });
    }
    return s;
  }

  list() {
    const known = new Set(this.sessions.keys());
    if (fs.existsSync(this.dir)) {
      for (const f of fs.readdirSync(this.dir)) {
        if (f.endsWith('.jsonl')) known.add(f.slice(0, -6));
      }
    }
    return [...known].sort().map((id) => {
      const s = this.get(id);
      return {
        id: s.id,
        turns: s.turns,
        pending: Boolean(s.pending),
        pendingCount: s.pending ? 1 + (s.pendingQueue?.length || 0) : 0,
        leafId: s._tree?.leafId || null,
        nodeCount: s._tree?.nodes.size || 0,
        persisted: Boolean(s._tree),
        updatedAt: s.updatedAt,
      };
    }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  /** resume：把会话当前叶子切到 nodeId（或新建分支会话），返回加载后的 session 对象 */
  resume(sessionId, nodeId, { targetSessionId = null } = {}) {
    const base = this.get(sessionId);
    if (!base._tree) throw new Error('会话尚未持久化或不存在会话树');
    if (targetSessionId) {
      const targetId = assertSafeSessionId(targetSessionId);
      if (this.sessions.has(targetId) || fs.existsSync(path.join(this.dir, `${targetId}.jsonl`))) {
        throw new Error(`目标 sessionId 已存在：${targetId}`);
      }
      const forked = targetNodeIdOrCurrent(base._tree, nodeId);
      const { tree } = base._tree.fork(forked, targetId, { dir: this.dir });
      const s = this._hydrateFromTree(targetId, tree);
      this.sessions.set(targetId, s);
      return s;
    }
    if (nodeId && !base._tree.has(nodeId)) throw new Error(`目标节点不存在：${nodeId}`);
    if (nodeId) base._tree.checkout(nodeId);
    const refreshed = this._hydrateFromTree(sessionId, base._tree);
    Object.assign(base, refreshed);
    return base;
  }

  /** fork：从 sourceSessionId 的指定历史节点（默认当前叶子）分叉出一个新 sessionId */
  fork(sourceSessionId, nodeId, newSessionId) {
    const base = this.get(sourceSessionId);
    if (!base._tree) throw new Error('源会话尚未持久化，无法分叉');
    const targetId = assertSafeSessionId(newSessionId || `fork_${crypto.randomBytes(4).toString('hex')}`);
    if (this.sessions.has(targetId) || fs.existsSync(path.join(this.dir, `${targetId}.jsonl`))) {
      throw new Error(`目标 sessionId 已存在：${targetId}`);
    }
    const forkPoint = targetNodeIdOrCurrent(base._tree, nodeId);
    const { tree } = base._tree.fork(forkPoint, targetId, { dir: this.dir });
    const s = this._hydrateFromTree(targetId, tree);
    this.sessions.set(targetId, s);
    return s;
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
    const s = this.sessions.get(turn.sessionId);
    if (s) s.updatedAt = new Date().toISOString();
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

function targetNodeIdOrCurrent(tree, nodeId) {
  if (!nodeId) {
    if (!tree.leafId) throw new Error('会话为空，没有可分叉的节点');
    return tree.leafId;
  }
  if (!tree.has(nodeId)) throw new Error(`目标节点不存在：${nodeId}`);
  return nodeId;
}

const store = new SessionStore();

module.exports = { SessionStore, store };
