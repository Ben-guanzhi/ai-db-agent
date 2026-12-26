/**
 * Codex App Server 风格 Thread / Turn / Item 事件规范化（批次 5）。
 *
 * 借鉴 OpenAI Codex App Server 的三个核心原语：
 *   - Thread：一次会话线程（对应本仓 sessionId；`thread/started` → `thread/closed`）
 *   - Turn：一次用户提问或恢复（resume）执行（`turn/started` → `turn/completed`）
 *   - Item：Turn 内的原子内容块（`item/started` → `item/delta`（0..n）→ `item/completed`）
 *       item.type：
 *         - `userMessage`：用户输入文本
 *         - `reasoning`：模型思考/阶段说明文本（phase 进度）
 *         - `toolCall`：工具调用与执行结果（item.name / item.arguments / item.result / item.status / item.errorCode）
 *         - `commandExecution`：SQL 语句执行（item.sql / item.exitStatus / item.output）
 *         - `agentMessage`：最终或中间助手回复文本
 *         - `contextCompaction`：摘要/上下文压缩事件（item.summaryPreview）
 *         - `approvalRequest`：写操作确认挂起（item.sql / item.token / item.risk）
 *
 * 本模块为**纯函数 / 纯状态机**（不 require api/ 或 transport/）：
 *   1. PROTOCOL_SCHEMA：协议契约单一事实源（JSON Schema 定义 Thread/Turn/Item 与全部方法帧），
 *      `validateEvent(frame)` 在不引外部 ajv 依赖的前提下按该契约做运行时形状校验；
 *   2. ThreadEventNormalizer：把 `runAgentTurn` 的 trace / phase / result 增量输入转成严格有序的
 *      Codex 风格 JSON-RPC-lite 通知帧（`{ jsonrpc:'2.0', method, params }`），供 SSE 与回放游标消费。
 *   3. compactCompletedToolItem：从结果里提取工具返回的 commandExecution / toolCall Item。
 */

const ITEM_TYPES = Object.freeze([
  'userMessage', 'reasoning', 'toolCall', 'commandExecution', 'agentMessage', 'contextCompaction', 'approvalRequest',
]);

const METHODS = Object.freeze([
  'thread/started', 'thread/closed',
  'turn/started', 'turn/completed',
  'item/started', 'item/delta', 'item/completed',
]);

const THREAD_METHODS = new Set(['thread/started', 'thread/closed']);
const TURN_METHODS = new Set(['turn/started', 'turn/completed']);
const ITEM_METHODS = new Set(['item/started', 'item/delta', 'item/completed']);

/** JSON Schema 单一事实源（外部客户端可直接读取用于代码生成或校验） */
const PROTOCOL_SCHEMA = {
  $id: 'https://ai-db-agent.local/protocol/thread-v1.schema.json',
  title: 'ai-db-agent Thread/Turn/Item protocol v1',
  $defs: {
    Thread: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1 },
        sessionId: { type: 'string' },
        createdAt: { type: 'string' },
      },
    },
    Turn: {
      type: 'object',
      required: ['id', 'threadId', 'status'],
      properties: {
        id: { type: 'string', minLength: 1 },
        threadId: { type: 'string', minLength: 1 },
        status: { enum: ['inProgress', 'completed', 'failed', 'needsConfirmation'] },
        error: { type: ['string', 'null'] },
        startedAt: { type: 'string' },
        finishedAt: { type: ['string', 'null'] },
      },
    },
    Item: {
      type: 'object',
      required: ['id', 'type'],
      properties: {
        id: { type: 'string', minLength: 1 },
        type: { enum: [...ITEM_TYPES] },
        text: { type: 'string' },
        name: { type: 'string' },
        toolCallId: { type: 'string' },
        sql: { type: 'string' },
        status: { enum: ['inProgress', 'completed', 'failed', 'blocked'] },
        result: {},
        errorCode: { type: ['string', 'null'] },
        summaryPreview: { type: 'string' },
      },
    },
    JsonRpcNotification: {
      type: 'object',
      required: ['jsonrpc', 'method', 'params'],
      properties: {
        jsonrpc: { const: '2.0' },
        method: { enum: [...METHODS] },
        params: { type: 'object' },
      },
    },
  },
};

/** 轻量运行时校验（对齐 PROTOCOL_SCHEMA 的核心约束，返回 { valid, errors: [] }） */
function validateEvent(frame) {
  const errors = [];
  if (!frame || typeof frame !== 'object') return { valid: false, errors: ['frame 不是对象'] };
  if (frame.jsonrpc !== '2.0') errors.push('jsonrpc 必须为 "2.0"');
  if (!METHODS.includes(frame.method)) errors.push(`未知 method：${String(frame.method)}`);
  const params = frame.params;
  if (!params || typeof params !== 'object') {
    errors.push('params 必须为对象');
    return { valid: false, errors };
  }
  if (THREAD_METHODS.has(frame.method)) {
    const th = params.thread;
    if (!th || typeof th.id !== 'string' || !th.id) errors.push('thread.id 缺失');
    if (frame.method === 'thread/started' && params.thread && typeof params.thread.sessionId !== 'string' && !params.thread.id) {
      errors.push('thread/started 需要 thread.sessionId 或 thread.id');
    }
  } else if (TURN_METHODS.has(frame.method)) {
    if (typeof params.threadId !== 'string' || !params.threadId) errors.push('threadId 缺失');
    const t = params.turn;
    if (!t || typeof t.id !== 'string') errors.push('turn.id 缺失');
    else if (!['inProgress', 'completed', 'failed', 'needsConfirmation'].includes(t.status)) errors.push(`非法 turn.status: ${t.status}`);
  } else if (ITEM_METHODS.has(frame.method)) {
    if (typeof params.threadId !== 'string' || !params.threadId) errors.push('threadId 缺失');
    if (typeof params.turnId !== 'string' || !params.turnId) errors.push('turnId 缺失');
    if (frame.method === 'item/delta') {
      if (typeof params.itemId !== 'string' || !params.itemId) errors.push('item/delta 缺少字符串 itemId');
      if (typeof params.delta !== 'string') errors.push('item/delta 缺少字符串 delta');
    } else {
      const it = params.item;
      if (!it || typeof it.id !== 'string' || !it.id) errors.push('item.id 缺失');
      else if (!ITEM_TYPES.includes(it.type)) errors.push(`非法 item.type: ${it.type}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * 把单轮 runAgentTurn 的 progress.onChange（phase/trace）与最终结果规范化为 Codex 风格事件序列。
 * 用法：
 *   const norm = new ThreadEventNormalizer({ threadId: sessionId, turnId, emit: (frame) => ... });
 *   norm.start(userQuestion);                 // thread/started（首帧，或复用已有 thread）+ turn/started + userMessage item
 *   progress.onChange = (p) => norm.onProgress(p); // 解析新增 trace 项 → item/started [+ item/delta] + item/completed
 *   norm.finish(result);                      // 剩余未完成 item 收尾 + turn/completed（或保持挂起标记）
 */
class ThreadEventNormalizer {
  constructor({ threadId, turnId, emit, includeThreadStarted = true }) {
    this.threadId = String(threadId || 'main');
    this.turnId = String(turnId || `turn_${Date.now()}`);
    this.emitFn = typeof emit === 'function' ? emit : () => {};
    this.includeThreadStarted = includeThreadStarted !== false;
    this.frames = [];
    this.seenTrace = 0;
    this.lastPhase = null;
    this.activeReasoningId = null;
    this._reasoningAccum = '';
    this.pendingToolStack = []; // 等待下一个 query/execute 结果 trace 的 toolCall itemId
    this.closedToolCallIds = new Set(); // 已完成过的工具调用 itemId，避免重复收尾
    this.itemSeq = 0;
    this.started = false;
    this.finished = false;
  }

  _emit(method, params) {
    const frame = { jsonrpc: '2.0', method, params };
    this.frames.push(frame);
    this.emitFn(frame);
    return frame;
  }

  _itemId(prefix) {
    return `${prefix}_${this.turnId.slice(-8)}_${++this.itemSeq}`;
  }

  start(question = '') {
    if (this.started) return;
    this.started = true;
    if (this.includeThreadStarted) {
      this._emit('thread/started', {
        thread: { id: this.threadId, sessionId: this.threadId, createdAt: new Date().toISOString() },
      });
    }
    this._emit('turn/started', {
      threadId: this.threadId,
      turn: { id: this.turnId, threadId: this.threadId, status: 'inProgress', startedAt: new Date().toISOString() },
    });
    if (question) {
      const id = this._itemId('u');
      const item = { id, type: 'userMessage', text: String(question), status: 'completed' };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item });
    }
  }

  _emitReasoning(text) {
    const content = String(text || '').trim();
    if (!content) return;
    if (!this.activeReasoningId) {
      const id = this._itemId('r');
      this.activeReasoningId = id;
      this._emit('item/started', {
        threadId: this.threadId, turnId: this.turnId,
        item: { id, type: 'reasoning', text: '', status: 'inProgress' },
      });
    }
    this._reasoningAccum += content;
    this._emit('item/delta', {
      threadId: this.threadId, turnId: this.turnId, itemId: this.activeReasoningId, delta: content,
    });
  }

  _closeReasoning() {
    if (!this.activeReasoningId) return;
    const id = this.activeReasoningId;
    this.activeReasoningId = null;
    this._emit('item/completed', {
      threadId: this.threadId, turnId: this.turnId,
      item: { id, type: 'reasoning', text: this._reasoningAccum || '', status: 'completed' },
    });
    this._reasoningAccum = '';
  }

  _traceToItems(entry) {
    // 将一条现有 trace 项映射为 0 或 1 个规范化 Item 完成序列
    const type = entry.type || 'info';
    const title = String(entry.title || '');
    const payload = typeof entry.payload === 'string' ? entry.payload : JSON.stringify(entry.payload ?? '');
    if (type === 'route') {
      return { kind: 'reasoning', text: `[路由] ${title}${payload ? `（${payload}）` : ''}\n` };
    }
    if (type === 'info' || type === 'schema' || type === 'tools') {
      return { kind: 'reasoning', text: `[${title}] ${payload}\n` };
    }
    if (type === 'tool') {
      // 工具调用发起：创建 toolCall item（inProgress），把 name 与参数摘要入栈
      const name = title.replace(/^调用\s*/, '').trim() || 'tool';
      const itemId = this._itemId('tc');
      const toolCallItem = {
        id: itemId, type: 'toolCall', name, text: payload.slice(0, 500), status: 'inProgress',
      };
      this._closeReasoning();
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: toolCallItem });
      if (payload) {
        this._emit('item/delta', { threadId: this.threadId, turnId: this.turnId, itemId, delta: payload.slice(0, 500) });
      }
      this.pendingToolStack.push({ itemId, name, startedPayload: payload });
      return null; // 已发 started，completed 在结果 trace 到达时配对
    }
    if (type === 'query' || type === 'execute') {
      // SQL 执行结果：优先回填到对应的未闭合 toolCall item 的 result，同时发 commandExecution 便于 UI 直接展示 SQL 块
      this._closeReasoning();
      const pending = this.pendingToolStack.shift();
      const isError = Boolean(entry.error || entry.errorCode);
      if (pending) {
        this.closedToolCallIds.add(pending.itemId);
        const completedItem = {
          id: pending.itemId, type: 'toolCall', name: pending.name, status: isError ? 'failed' : 'completed',
          result: { sql: payload, summary: payload, rowCount: entry.rowCount ?? undefined },
          ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
        };
        this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item: completedItem });
      }
      const execId = this._itemId('sql');
      const sqlText = String(entry.sql || entry.payload || '').split('\n')[0].slice(0, 400);
      const execItem = {
        id: execId,
        type: 'commandExecution',
        sql: String(entry.sql || '').slice(0, 2000) || undefined,
        text: title,
        status: isError ? 'failed' : 'completed',
        result: payload.slice(0, 2000),
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: { ...execItem, status: 'inProgress', text: sqlText || title } });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item: execItem });
      return null;
    }
    if (type === 'confirm') {
      this._closeReasoning();
      const itemId = this._itemId('ap');
      const item = { id: itemId, type: 'approvalRequest', text: title, sql: String(entry.sql || ''), status: 'completed' };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: { ...item, status: 'inProgress' } });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item });
      return null;
    }
    // error / blocked / check / handoff 等：以 reasoning（失败文本）或 agentMessage 结尾前文本呈现
    if (type === 'error' || type === 'blocked') {
      this._closeReasoning();
      // 若有等待中的 toolCall 栈，将其标记 failed 结束
      const pending = this.pendingToolStack.shift();
      if (pending && !this.closedToolCallIds.has(pending.itemId)) {
        this.closedToolCallIds.add(pending.itemId);
        this._emit('item/completed', {
          threadId: this.threadId, turnId: this.turnId,
          item: {
            id: pending.itemId, type: 'toolCall', name: pending.name, status: 'failed',
            text: payload.slice(0, 500), ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
          },
        });
      }
      const errItemId = this._itemId('e');
      const errItem = {
        id: errItemId, type: 'reasoning', text: `[${title}] ${payload}\n`, status: 'completed',
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: { ...errItem, status: 'inProgress' } });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item: errItem });
      return null;
    }
    return { kind: 'reasoning', text: `[${title}] ${payload}\n` };
  }

  onProgress(progress = {}) {
    if (!this.started) this.start('');
    if (progress.phase && progress.phase !== this.lastPhase) {
      this.lastPhase = progress.phase;
      const labelMap = { schema: '读取表结构', thinking: '模型思考中', execute: '执行工具', format: '整理结论', done: '完成' };
      if (labelMap[progress.phase]) this._emitReasoning(`${labelMap[progress.phase]}…\n`);
    }
    const traceArr = Array.isArray(progress.trace) ? progress.trace : [];
    while (this.seenTrace < traceArr.length) {
      const entry = traceArr[this.seenTrace++];
      const mapped = this._traceToItems(entry);
      if (mapped?.kind === 'reasoning') this._emitReasoning(mapped.text);
    }
  }

  finish(result = {}, { error = null } = {}) {
    if (this.finished) return;
    if (!this.started) this.start('');
    // 先把传入的最终 trace 中未消费部分补齐（兼容 finish 一次性给 result.trace 的调用方）
    if (Array.isArray(result.trace)) this.onProgress({ trace: result.trace });
    this._closeReasoning();

    // 兜底关闭所有未回执 toolCall item（例如 tool 结果由非标准 trace 类型返回）
    while (this.pendingToolStack.length) {
      const pending = this.pendingToolStack.shift();
      if (this.closedToolCallIds.has(pending.itemId)) continue;
      this._emit('item/completed', {
        threadId: this.threadId, turnId: this.turnId,
        item: { id: pending.itemId, type: 'toolCall', name: pending.name, status: error ? 'failed' : 'completed', result: result.status || 'done' },
      });
    }

    let status = 'completed';
    let finalError = error ? String(error.message || error) : null;
    if (result.status === 'needs_confirmation') {
      status = 'needsConfirmation';
      // 输出 approvalRequest item 携带挂起确认详情
      const apId = this._itemId('ap');
      const apItem = {
        id: apId, type: 'approvalRequest', status: 'completed',
        sql: String(result.sql || ''), text: result.purpose || '写操作等待确认', result: { risk: result.risk, pendingCount: result.pendingCount },
      };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: { ...apItem, status: 'inProgress' } });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item: apItem });
    } else if (error || result.status === 'error') {
      status = 'failed';
      finalError = finalError || String(result.answer || 'turn failed');
    }

    if (result.answer) {
      const msgId = this._itemId('m');
      const msgItem = { id: msgId, type: 'agentMessage', text: String(result.answer), status: 'completed' };
      this._emit('item/started', { threadId: this.threadId, turnId: this.turnId, item: { ...msgItem, status: 'inProgress' } });
      this._emit('item/delta', { threadId: this.threadId, turnId: this.turnId, itemId: msgId, delta: String(result.answer) });
      this._emit('item/completed', { threadId: this.threadId, turnId: this.turnId, item: msgItem });
    }

    this._emit('turn/completed', {
      threadId: this.threadId,
      turn: {
        id: this.turnId,
        threadId: this.threadId,
        status,
        ...(finalError ? { error: finalError } : {}),
        finishedAt: new Date().toISOString(),
      },
    });
    this.finished = true;
  }
}

module.exports = { PROTOCOL_SCHEMA, ITEM_TYPES, METHODS, ThreadEventNormalizer, validateEvent };
