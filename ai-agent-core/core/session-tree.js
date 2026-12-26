/**
 * SessionTree：append-only JSONL 会话事件树（批次 4，借鉴 Pi / omp / Claude Code）。
 *
 * - 落盘位置：`<DATA_DIR>/sessions/<sessionId>.jsonl`（一行一个 JSON 节点）。
 * - 节点：`{ id, parentId, type, payload, at }`。
 *   type 取值：'user' | 'assistant' | 'tool' | 'summary' | 'confirm' | 'meta' | 'reset'。
 * - 每个会话有当前叶子指针 `leafId`；下次模型上下文 = 沿 parentId 回溯到根的路径展开。
 * - `summary` 节点只改变「从哪个位置开始展开上下文」（截断 summary 之前的祖先），
 *   原始 user/assistant/tool 节点**永不删除、永不改写**，始终留在树和 JSONL 中供回看与 fork。
 * - `contextMessages()` 在展开时做 OpenAI 工具配对消毒：崩溃或分叉留下的未配对
 *   `tool` / 悬挂 `assistant.tool_calls` 不会把下一轮 LLM 请求搞成 400。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NON_CONTEXT_TYPES = new Set(['confirm', 'meta']);
const VALID_TYPES = new Set(['user', 'assistant', 'tool', 'summary', 'confirm', 'meta', 'reset']);

function assertSafeSessionId(sessionId) {
  const id = String(sessionId || '');
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error(`非法的 sessionId：${JSON.stringify(String(sessionId || '')).slice(0, 60)}（仅允许字母数字、下划线、连字符，最长 128）`);
  }
  return id;
}

function fileForSession(dir, sessionId) {
  return path.join(dir, `${assertSafeSessionId(sessionId)}.jsonl`);
}

function newNodeId() {
  return `n_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeToolCall(tc) {
  return {
    id: String(tc.id || newNodeId()),
    type: 'function',
    function: {
      name: String(tc.function?.name || tc.name || 'tool'),
      arguments: typeof (tc.function?.arguments ?? tc.arguments) === 'string'
        ? (tc.function?.arguments ?? tc.arguments)
        : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
    },
  };
}

/** 消息 → 树节点 type/payload（非上下文消息返回 null） */
function messageToNodeSpec(m) {
  if (!m || typeof m !== 'object') return null;
  if (m.role === 'user') return { type: 'user', payload: { content: String(m.content ?? '') } };
  if (m.role === 'assistant') {
    const toolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls.map(normalizeToolCall) : undefined;
    return { type: 'assistant', payload: { content: String(m.content ?? ''), ...(toolCalls ? { toolCalls } : {}) } };
  }
  if (m.role === 'tool') {
    return { type: 'tool', payload: { toolCallId: String(m.tool_call_id || ''), name: String(m.name || ''), content: String(m.content ?? '') } };
  }
  return null;
}

/** 节点 → LLM 消息（非消息节点返回 null） */
function nodeToMessage(node) {
  const p = node.payload || {};
  if (node.type === 'user') return { role: 'user', content: String(p.content ?? '') };
  if (node.type === 'assistant') {
    return {
      role: 'assistant',
      content: String(p.content ?? ''),
      ...(Array.isArray(p.toolCalls) && p.toolCalls.length ? { tool_calls: p.toolCalls.map(normalizeToolCall) } : {}),
    };
  }
  if (node.type === 'tool') {
    return { role: 'tool', tool_call_id: String(p.toolCallId || ''), name: String(p.name || ''), content: String(p.content ?? '') };
  }
  return null;
}

/** OpenAI 严格配对消毒：保证每个 assistant.tool_calls 后紧跟同序等量的 role:tool */
function sanitizeToolPairing(msgs = []) {
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'tool') continue; // 孤立 tool 消息一律丢弃
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      // 收集紧随其后、属于本批 tool_calls 的 tool 消息（遇到其他类型即停）
      const wanted = new Map(m.tool_calls.map((tc) => [tc.id, tc]));
      const foundById = new Map();
      let j = i + 1;
      while (j < msgs.length && msgs[j].role === 'tool') {
        const id = msgs[j].tool_call_id;
        if (wanted.has(id) && !foundById.has(id)) foundById.set(id, msgs[j]);
        j++;
      }
      const answeredCalls = m.tool_calls.filter((tc) => foundById.has(tc.id));
      if (answeredCalls.length) {
        out.push({ role: 'assistant', content: m.content || '', tool_calls: answeredCalls });
        for (const tc of answeredCalls) out.push(foundById.get(tc.id));
      } else if (String(m.content || '').trim()) {
        // 崩溃留下的悬挂 tool_calls：退化为纯文本 assistant 保留内容，不发出无回执的 tool_calls
        out.push({ role: 'assistant', content: m.content });
      }
      i = j - 1;
      continue;
    }
    if (m.role === 'system') {
      // 摘要系统消息只保留一份；若路径上连续多条只留最后一条
      if (out[out.length - 1]?.role === 'system' && String(out[out.length - 1].content).startsWith('【会话记忆】')) {
        out[out.length - 1] = m;
      } else {
        out.push(m);
      }
      continue;
    }
    out.push({ role: m.role, content: String(m.content ?? '') });
  }
  return out;
}

class SessionTree {
  constructor(sessionId, { dir, load = true } = {}) {
    this.sessionId = assertSafeSessionId(sessionId);
    this.dir = dir;
    this.file = fileForSession(dir, this.sessionId);
    this.nodes = new Map(); // id -> node
    this.order = [];        // 落盘顺序的 id 列表
    this.leafId = null;
    this.discardedTail = 0; // 上次打开时忽略的残缺尾行数

    if (load && fs.existsSync(this.file)) {
      this._loadFromDisk();
    }
  }

  _loadFromDisk() {
    const raw = fs.readFileSync(this.file, 'utf8');
    const lines = raw.split('\n');
    let lastValidByteEnd = 0;
    let offset = 0;
    let lastGoodId = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1; // + '\n'
      const isLast = i === lines.length - 1;
      if (!line.trim()) { offset += lineBytes; continue; }
      let node = null;
      try {
        node = JSON.parse(line);
      } catch {
        node = null;
      }
      const shapeOk = node && typeof node.id === 'string' && VALID_TYPES.has(node.type)
        && (node.parentId === null || this.nodes.has(node.parentId));
      if (!shapeOk) {
        // 非末行损坏也跳过（不阻断后续有效节点），末行残缺则计数并截断不完整尾部，保证后续 append 不粘连
        this.discardedTail++;
        if (!isLast) { offset += lineBytes; continue; }
        break;
      }
      // 深拷贝确保外部修改不污染 Map 中已解析结构
      this.nodes.set(node.id, node);
      this.order.push(node.id);
      lastGoodId = node.id;
      lastValidByteEnd = offset + lineBytes;
      offset += lineBytes;
    }
    if (lastGoodId) this.leafId = lastGoodId;
    // 若文件末尾存在残缺/坏行（文件非空且最后一个有效字节之后仍有内容），截断到最后一行有效换行处
    if (fs.existsSync(this.file)) {
      const stat = fs.statSync(this.file);
      if (stat.size > lastValidByteEnd) {
        try { fs.truncateSync(this.file, lastValidByteEnd); } catch { /* 只读文件时保持原样 */ }
      }
    }
  }

  has(nodeId) {
    return this.nodes.has(String(nodeId || ''));
  }

  getNode(nodeId = this.leafId) {
    return this.nodes.get(String(nodeId || '')) || null;
  }

  /** 追加节点（只允许挂到已存在节点或空树根下），原子单行 append 落盘并更新叶子 */
  append(type, payload = {}, { parentId = this.leafId, id: explicitId, at, originId } = {}) {
    if (!VALID_TYPES.has(type)) throw new Error(`未知会话节点类型：${type}`);
    const pid = parentId === undefined ? null : parentId;
    if (pid !== null && !this.nodes.has(pid)) throw new Error(`parentId 不存在于会话树：${pid}`);
    // 防环：若 pid 沿父链能走到自身（此时自身尚未入树不可能，但显式 id 复用时需防冲突）
    if (explicitId && this.nodes.has(explicitId)) throw new Error(`节点 id 已存在：${explicitId}`);

    const node = {
      id: explicitId || newNodeId(),
      parentId: pid || null,
      type,
      payload: JSON.parse(JSON.stringify(payload ?? {})),
      at: at || new Date().toISOString(),
      ...(originId ? { originId: String(originId) } : {}),
    };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(node)}\n`, 'utf8');
    this.nodes.set(node.id, node);
    this.order.push(node.id);
    this.leafId = node.id;
    return node;
  }

  /** 根 → 指定叶子（默认当前叶子）的路径数组 */
  pathTo(nodeId = this.leafId) {
    const out = [];
    let cur = nodeId ? this.getNode(nodeId) : null;
    const seen = new Set();
    while (cur) {
      if (seen.has(cur.id)) throw new Error(`会话树存在环：${cur.id}`);
      seen.add(cur.id);
      out.push(cur);
      cur = cur.parentId ? this.getNode(cur.parentId) : null;
    }
    return out.reverse();
  }

  /** 当前有效分支起点：最后一个 reset 节点的下一位 */
  _branchStartIndex(pathArr) {
    let start = 0;
    for (let i = 0; i < pathArr.length; i++) {
      if (pathArr[i].type === 'reset') start = i + 1;
    }
    return start;
  }

  /** 当前叶子之前的 memorySummary（最后一个 summary 节点的 text） */
  currentSummary(nodeId = this.leafId) {
    const pathArr = this.pathTo(nodeId);
    const start = this._branchStartIndex(pathArr);
    let summaryNode = null;
    for (let i = start; i < pathArr.length; i++) {
      if (pathArr[i].type === 'summary') summaryNode = pathArr[i];
    }
    return summaryNode ? { nodeId: summaryNode.id, text: String(summaryNode.payload?.text || '') } : null;
  }

  /**
   * 展开当前分支（从 summary/reset 截断点之后）的 LLM 上下文消息（已做配对消毒）。
   * 返回 { messages, summaryText, summaryNodeId }
   */
  contextMessages(nodeId = this.leafId) {
    if (!nodeId) return { messages: [], summaryText: '', summaryNodeId: null };
    const pathArr = this.pathTo(nodeId);
    const branchStart = this._branchStartIndex(pathArr);
    let summaryText = '';
    let summaryNodeId = null;
    let sliceStart = branchStart;
    for (let i = branchStart; i < pathArr.length; i++) {
      if (pathArr[i].type === 'summary') {
        summaryText = String(pathArr[i].payload?.text || '');
        summaryNodeId = pathArr[i].id;
        sliceStart = i + 1;
      }
    }
    const raw = [];
    if (summaryNodeId) {
      raw.push({ role: 'system', content: `【会话记忆】\n${summaryText}` });
      // summary 节点记录的保留尾部起点（tailFromNodeId 是 summary 在树路径上的祖先）：
      // 先展开尾部保留段，再接 summary 节点之后的新对话，保证上下文是 summary + tail + new turns。
      let lastSummaryIdx = sliceStart - 1;
      const tailFromId = pathArr[lastSummaryIdx]?.payload?.tailFromNodeId;
      if (tailFromId) {
        const tailIdx = pathArr.findIndex((n) => n.id === tailFromId);
        if (tailIdx >= branchStart && tailIdx <= lastSummaryIdx) {
          for (let k = tailIdx; k < lastSummaryIdx; k++) {
            pushContextNode(raw, pathArr[k]);
          }
        }
      }
    }
    for (let i = sliceStart; i < pathArr.length; i++) {
      pushContextNode(raw, pathArr[i]);
    }
    return { messages: sanitizeToolPairing(raw), summaryText, summaryNodeId };
  }

  /**
   * 派生 UI / 兼容 history 视图：仅保留最近未压缩段的 user/assistant 纯文本
   * （不含 [系统] 内部提示，不含 tool_calls 与 tool 回执）。
   */
  derivedHistory(nodeId = this.leafId) {
    const { messages } = this.contextMessages(nodeId);
    return messages
      .filter((m) => (m.role === 'user' && !String(m.content).startsWith('[系统]'))
        || (m.role === 'assistant' && String(m.content || '').trim()))
      .map((m) => ({ role: m.role, content: String(m.content) }));
  }

  /**
   * 计算可压缩区（返回摘要节点需覆盖到的 cutNodeId 与保留尾部首个节点 tailFromId）：
   * 只有当前上下文（不含摘要）的 user 轮数达到阈值才需要压缩。
   */
  compressionCandidate(keepTail = 8) {
    if (!this.leafId) return null;
    const pathArr = this.pathTo(this.leafId);
    const branchStart = this._branchStartIndex(pathArr);
    // 从最近一次 summary 之后 + tailFrom 段开始算（与 contextMessages 展开一致）
    let sliceStart = branchStart;
    let tailStart = -1;
    for (let i = branchStart; i < pathArr.length; i++) {
      if (pathArr[i].type === 'summary') {
        const tf = pathArr[i].payload?.tailFromNodeId;
        tailStart = tf ? pathArr.findIndex((n) => n.id === tf) : -1;
        sliceStart = i + 1;
      }
    }
    // 当前上下文中参与计数的「对话消息节点」序列：tail 段（若存在） + summary 之后
    const seqIndices = [];
    if (tailStart >= 0 && tailStart < sliceStart) {
      for (let i = tailStart; i < sliceStart; i++) if (pathArr[i].type === 'user' || pathArr[i].type === 'assistant') seqIndices.push(i);
    }
    for (let i = sliceStart; i < pathArr.length; i++) {
      if (pathArr[i].type === 'user' || pathArr[i].type === 'assistant') seqIndices.push(i);
    }
    const userCount = seqIndices.filter((idx) => pathArr[idx].type === 'user').length;
    if (userCount < 1) return null;
    return { seqIndices, userCount };
  }

  /**
   * 重放当前分支上的 confirm 快照，恢复准确的挂起状态（用于重启或 resume/fork 后）。
   * 返回 null 表示当前叶子不处于挂起态。
   */
  pendingSnapshot(nodeId = this.leafId) {
    if (!nodeId) return null;
    const pathArr = this.pathTo(nodeId);
    const branchStart = this._branchStartIndex(pathArr);
    let snap = null;
    for (let i = branchStart; i < pathArr.length; i++) {
      const n = pathArr[i];
      if (n.type !== 'confirm') continue;
      const p = n.payload || {};
      if (p.state === 'suspended' && p.pending) snap = JSON.parse(JSON.stringify(p));
      else if (p.state === 'resolved' || p.state === 'cleared') snap = null;
    }
    return snap;
  }

  /**
   * 把任意历史节点分叉为新会话：复制根到 targetNodeId 的整条路径（映射新 id、保留 originId 溯源），
   * 返回已加载好的新 SessionTree 实例。
   */
  fork(targetNodeId, newSessionId, { dir = this.dir } = {}) {
    if (!this.has(targetNodeId)) throw new Error(`分叉起点节点不存在：${targetNodeId}`);
    const target = new SessionTree(newSessionId, { dir, load: false });
    const srcPath = this.pathTo(targetNodeId);
    const meta = target.append('meta', { forkedFrom: this.sessionId, forkedAtNode: targetNodeId }, { parentId: null });
    const idMap = new Map();
    let prevId = meta.id;
    for (const n of srcPath) {
      const copy = target.append(n.type, n.payload, { parentId: prevId, at: n.at, originId: n.id });
      idMap.set(n.id, copy.id);
      prevId = copy.id;
    }
    target.leafId = prevId;
    return { tree: target, idMap, metaNodeId: meta.id };
  }

  /**
   * 切换当前会话的活动叶子到 nodeId（用于 resume 某个历史分支点）。
   * 通过追加一个 parentId = nodeId 的 meta 叶子指针节点落盘，使重启后仍落在该分支叶子上，
   * 且不修改原节点任何字段（严格 append-only）。
   */
  checkout(nodeId) {
    if (!this.has(nodeId)) throw new Error(`目标节点不存在：${nodeId}`);
    const from = this.leafId;
    const meta = this.append('meta', { op: 'checkout', fromLeafId: from, targetNodeId: nodeId }, { parentId: nodeId });
    return meta;
  }

  /** 导出树结构（不含大 payload 快照全文，摘要列表供前端/调试） */
  describe({ includePayload = false } = {}) {
    return {
      sessionId: this.sessionId,
      leafId: this.leafId,
      nodeCount: this.nodes.size,
      nodes: this.order.map((id) => {
        const n = this.nodes.get(id);
        const base = { id: n.id, parentId: n.parentId, type: n.type, at: n.at, ...(n.originId ? { originId: n.originId } : {}) };
        if (includePayload) return { ...base, payload: n.payload };
        const p = n.payload || {};
        const preview = n.type === 'tool'
          ? String(p.content || '').slice(0, 120)
          : n.type === 'summary'
            ? String(p.text || '').slice(0, 120)
            : String(p.content ?? p.sql ?? '').slice(0, 120);
        return { ...base, preview };
      }),
    };
  }
}

function pushContextNode(raw, n) {
  if (NON_CONTEXT_TYPES.has(n.type) || n.type === 'summary' || n.type === 'reset') return;
  const m = nodeToMessage(n);
  if (m) raw.push(m);
}

module.exports = {
  SessionTree,
  assertSafeSessionId,
  sanitizeToolPairing,
  messageToNodeSpec,
  nodeToMessage,
  NON_CONTEXT_TYPES,
};
