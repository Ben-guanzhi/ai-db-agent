/**
 * AI 数据库管家 —— 服务端入口
 * REST API + 静态托管前端
 */
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const configStore = require('./config');
const dbRegistry = require('./db');
const guard = require('./db/guard');
const llm = require('./llm');
const { runAgentTurn } = require('./llm/agent');

const app = express();
app.use(express.json({ limit: '2mb' }));

// ---------------- 静态前端 ----------------
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR));

// ---------------- LLM 配置 ----------------
app.get('/api/llm', (req, res) => {
  const cfg = configStore.load();
  const { apiKey, baseUrl, model, ...safe } = cfg.llm;
  res.json({ ...safe, hasApiKey: Boolean(apiKey) });
});

app.put('/api/llm', (req, res) => {
  const cfg = configStore.update((c) => {
    const patch = req.body || {};
    const allowed = ['provider', 'modelFile', 'temperature', 'maxSteps'];
    for (const k of allowed) if (patch[k] !== undefined) c.llm[k] = patch[k];
    if (!['demo', 'llamaserver'].includes(c.llm.provider)) c.llm.provider = 'llamaserver';
  });
  const { apiKey, ...safe } = cfg.llm;
  res.json({ ...safe, hasApiKey: Boolean(apiKey) });
});

// ---------------- 安全设置 ----------------
app.get('/api/security', (req, res) => {
  res.json(configStore.load().security);
});

app.put('/api/security', (req, res) => {
  const cfg = configStore.update((c) => {
    c.security = { ...c.security, ...(req.body || {}) };
  });
  res.json(cfg.security);
});

// ---------------- 数据库连接 CRUD ----------------
app.get('/api/connections', (req, res) => {
  const cfg = configStore.load();
  res.json(cfg.connections.map(configStore.sanitizeConnection));
});

app.post('/api/connections', async (req, res) => {
  const body = req.body || {};
  const errors = validateConnection(body);
  if (errors.length) return res.status(400).json({ error: errors.join('；') });

  const conn = {
    id: configStore.newId(),
    type: body.type,
    name: body.name,
    host: body.host || '',
    port: body.port || '',
    user: body.user || '',
    password: body.password || '',
    database: body.database || '',
    mode: body.mode === 'readwrite' ? 'readwrite' : 'readonly', // 默认只读，安全第一
    createdAt: new Date().toISOString(),
  };
  configStore.update((c) => c.connections.push(conn));
  res.json(configStore.sanitizeConnection(conn));
});

app.put('/api/connections/:id', (req, res) => {
  const cfg = configStore.update((c) => {
    const idx = c.connections.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return null;
    c.connections[idx] = configStore.mergeConnectionPatch(c.connections[idx], req.body || {});
    return c.connections[idx];
  });
  if (!cfg) return res.status(404).json({ error: '连接不存在' });
  res.json(configStore.sanitizeConnection(cfg));
});

app.delete('/api/connections/:id', (req, res) => {
  const before = configStore.load().connections.length;
  configStore.update((c) => {
    c.connections = c.connections.filter((x) => x.id !== req.params.id);
  });
  res.json({ deleted: configStore.load().connections.length < before });
});

/** 测试连接（用提交表单里的明文密码） */
app.post('/api/connections/test', async (req, res) => {
  const body = req.body || {};
  const errors = validateConnection(body, { skipName: true });
  if (errors.length) return res.status(400).json({ ok: false, error: errors.join('；') });
  try {
    const driver = dbRegistry.get(body.type);
    const r = await driver.testConnection(body);
    res.json(r);
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e) });
  }
});

function validateConnection(body, opts = {}) {
  const errors = [];
  if (!opts.skipName && !body.name) errors.push('连接名称必填');
  if (!body.type) { errors.push('数据库类型必填'); return errors; }
  const spec = dbRegistry.DB_TYPES.find((t) => t.id === body.type);
  if (!spec) { errors.push(`不支持的类型: ${body.type}`); return errors; }
  for (const f of spec.fields) {
    if (f === 'password') continue;
    if (f === 'port' && !body.port) continue;
    if (!body[f]) errors.push(`${spec.label} 需要填写 ${f}`);
  }
  if (body.mode && !['readonly', 'readwrite'].includes(body.mode)) errors.push('权限模式只能是 readonly 或 readwrite');
  return errors;
}

// ---------------- 表结构 / SQL 执行 ----------------
app.get('/api/connections/:id/schema', async (req, res) => {
  const conn = configStore.load().connections.find((c) => c.id === req.params.id);
  if (!conn) return res.status(404).json({ error: '连接不存在' });
  try {
    const driver = dbRegistry.get(conn.type);
    const schema = await driver.getSchema(conn);
    res.json(schema);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.post('/api/connections/:id/query', async (req, res) => {
  const cfg = configStore.load();
  const conn = cfg.connections.find((c) => c.id === req.params.id);
  if (!conn) return res.status(404).json({ error: '连接不存在' });

  const sql = String(req.body?.sql || '');
  const mode = conn.mode || 'readonly';
  const verdict = guard.check(sql, mode, { confirmWrites: false }); // 控制台手动执行不弹确认，直接按守卫规则
  if (!verdict.allowed) return res.status(403).json({ error: verdict.reason, verdict });

  try {
    const driver = dbRegistry.get(conn.type);
    const result = await driver.execute(conn, sql, mode === 'readonly');
    res.json({ ...result, verbs: verdict.verbs, kind: verdict.kind });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------------- AI 对话（异步任务模式） ----------------
// 慢推理（CPU 上单轮可达数分钟）不能用同步 HTTP；/api/chat 立即返回 turnId，客户端轮询 /api/chat/turn/:id
let activeSession = { history: [], connectionId: null };
const chatTurns = new Map(); // turnId -> { status, startedAt, finishedAt, result, error }
let turnSeq = 0;

/** 后台执行一轮 Agent，并把进度/结果写入 chatTurns */
function startChatTurn({ connectionId, message, pendingConfirm = null, source = 'chat' }) {
  const turnId = `turn_${Date.now()}_${++turnSeq}`;
  const turn = {
    id: turnId, connectionId, status: 'running', startedAt: Date.now(), finishedAt: null,
    result: null, error: null, source,
    progress: { phase: 'queued', text: '' }, // 实时进度：phase = queued|thinking|generating|get_schema|run_sql
  };
  chatTurns.set(turnId, turn);
  // 清理已完成的旧任务（保留最近 20 个）
  const finished = [...chatTurns.values()].filter((t) => t.status !== 'running').sort((a, b) => b.startedAt - a.startedAt);
  for (const t of finished.slice(20)) chatTurns.delete(t.id);

  (async () => {
    try {
      const result = await runAgentTurn({
        connectionId,
        history: activeSession.history,
        userMessage: message || '',
        pendingConfirm,
        progress: turn.progress,
      });
      if (result.status === 'done') activeSession.history = result.history;
      if (result.status === 'needs_confirmation') {
        pendingTurns.set(connectionId, { messages: result.messages, history: result.history, sql: result.sql, reason: result.reason });
      }
      turn.result = result;
      turn.status = 'finished';
    } catch (e) {
      turn.error = String(e.message || e);
      turn.status = 'error';
    } finally {
      turn.finishedAt = Date.now();
    }
  })();
  return turn;
}

app.get('/api/chat/state', (req, res) => {
  res.json({ connectionId: activeSession.connectionId, history: activeSession.history });
});

app.post('/api/chat/reset', (req, res) => {
  activeSession = { history: [], connectionId: null };
  res.json({ ok: true });
});

/** 发起对话：立即返回 turnId */
app.post('/api/chat', (req, res) => {
  const { connectionId, message, pendingConfirm } = req.body || {};
  if (!connectionId) return res.status(400).json({ error: '请先选择数据库连接' });
  if (!message && !pendingConfirm) return res.status(400).json({ error: '消息不能为空' });
  if ([...chatTurns.values()].some((t) => t.status === 'running')) {
    return res.status(409).json({ error: 'AI 正在处理上一轮请求，请稍候（或等待其完成后再发新消息）' });
  }
  // 同一连接保持上下文；切换连接时重置历史
  if (activeSession.connectionId !== connectionId) {
    activeSession = { history: [], connectionId };
  }
  const turn = startChatTurn({ connectionId, message, pendingConfirm });
  res.json({ turnId: turn.id, status: turn.status });
});

/** 轮询任务状态与结果 */
app.get('/api/chat/turn/:id', (req, res) => {
  const turn = chatTurns.get(req.params.id);
  if (!turn) return res.status(404).json({ error: '任务不存在或已过期' });
  res.json({
    id: turn.id, status: turn.status,
    elapsedMs: (turn.finishedAt || Date.now()) - turn.startedAt,
    progress: turn.status === 'running' ? turn.progress : undefined,
    result: turn.result, error: turn.error,
  });
});

/** 兼容旧同步调用方式（测试脚本用）：等待任务完成后返回结果 */
app.post('/api/chat/sync', async (req, res) => {
  const { connectionId, message, pendingConfirm } = req.body || {};
  if (!connectionId) return res.status(400).json({ error: '请先选择数据库连接' });
  if (!message && !pendingConfirm) return res.status(400).json({ error: '消息不能为空' });
  if ([...chatTurns.values()].some((t) => t.status === 'running')) {
    return res.status(409).json({ error: 'AI 正在处理上一轮请求' });
  }
  if (activeSession.connectionId !== connectionId) {
    activeSession = { history: [], connectionId };
  }
  try {
    const result = await runAgentTurn({
      connectionId,
      history: activeSession.history,
      userMessage: message || '',
      pendingConfirm,
    });
    if (result.status === 'done') activeSession.history = result.history;
    if (result.status === 'needs_confirmation') {
      pendingTurns.set(connectionId, { messages: result.messages, history: result.history, sql: result.sql, reason: result.reason });
    }
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// 等待确认的会话暂存
const pendingTurns = new Map();

app.post('/api/chat/confirm', async (req, res) => {
  const { connectionId, decision } = req.body || {};
  const pending = pendingTurns.get(connectionId);
  if (!pending) return res.status(404).json({ error: '没有待确认的操作' });
  pendingTurns.delete(connectionId);

  try {
    const result = await runAgentTurn({
      connectionId,
      history: pending.history,
      userMessage: '', // 延续上一轮
      pendingConfirm: { decision, sql: pending.sql },
    });
    if (result.status === 'done') activeSession.history = result.history;
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------------- llama-server 托管（唯一真实推理引擎） ----------------
const llamaserver = require('./llm/llamaserver');

/** 统一别名：模型管理走 llamaserver（models/ 目录共用） */
app.get('/api/engine/status', (req, res) => res.json(llamaserver.status()));
app.get('/api/engine/models', (req, res) => {
  const st = llamaserver.status();
  res.json({ models: st.models, modelsDir: llamaserver.MODELS_DIR, engine: st });
});
app.delete('/api/engine/models/:file', (req, res) => {
  const file = path.basename(req.params.file); // 防路径穿越
  const target = path.join(llamaserver.MODELS_DIR, file);
  if (!fs.existsSync(target)) return res.status(404).json({ error: '文件不存在' });
  try {
    if (llamaserver.status().modelFile === file) llamaserver.stop('模型文件被删除');
    fs.rmSync(target, { force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});
app.post('/api/engine/unload', async (req, res) => {
  res.json({ message: await llamaserver.stop('手动') });
});

app.get('/api/llamaserver/status', (req, res) => res.json(llamaserver.status()));
app.post('/api/llamaserver/start', async (req, res) => {
  try {
    const cfg = configStore.load().llm;
    const port = await llamaserver.ensureRunning(cfg);
    res.json({ ok: true, port });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});
app.post('/api/llamaserver/stop', async (req, res) => {
  res.json({ message: await llamaserver.stop('手动') });
});

// ---------------- 启动 ----------------
const PORT = Number(process.env.PORT || 3820);

if (require.main === module) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`AI 数据库管家已启动: http://127.0.0.1:${PORT}`);
    console.log(`  前端界面: http://127.0.0.1:${PORT}`);
    console.log(`  数据目录: ${configStore.DATA_DIR}`);
  });
}

module.exports = { app };
