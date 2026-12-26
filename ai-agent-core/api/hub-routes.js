/**
 * 拓扑 A（Agent as Hub）路由：
 *   /api/providers/*   数据源注册、能力、schema、执行
 *   /api/chat*         Agent 对话（异步轮次 + 确认令牌）
 *   /api/tools         动态工具清单
 *   /api/guard         守卫管道拓扑
 *   /api/audit         审计日志
 *   /api/llm|security|engine|llamaserver  模型与安全设置
 */
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const configStore = require('../infra/config');
const { manager } = require('../registry/provider-manager');
const { registry } = require('../registry/tool-registry');
const { pipeline } = require('../registry/guard-pipeline');
const confirm = require('../core/confirm');
const audit = require('../infra/audit');
const sessions = require('../core/session').store;
const events = require('./events').events;
const { startTurn } = require('./turn-runner');
const { PROTOCOL_SCHEMA } = require('../core/thread-protocol');
const { runAgentTurn } = require('../core/agent-loop');
const { handler, httpError } = require('./http-kit');
const llamaserver = require('../llm/llamaserver');
const builtins = require('../../providers');

function buildHubRoutes() {
  const router = express.Router();

  // ---------------- 数据源 ----------------
  router.get('/providers/types', (req, res) => {
    res.json({ types: builtins.TYPES, kinds: ['builtin', 'stdio', 'http', 'mcp'] });
  });

  router.get('/providers', (req, res) => {
    res.json(manager.list());
  });

  router.post('/providers', handler(async (req, res) => {
    const body = req.body || {};
    if (!body.name) throw httpError(400, '数据源名称必填');
    if ((body.kind || 'builtin') === 'builtin') {
      const type = body.type || body.config?.type;
      if (!type) throw httpError(400, '请选择数据源类型');
      const spec = builtins.TYPES.find((t) => t.id === type || t.dialect === type);
      if (!spec) throw httpError(400, `不支持的数据源类型: ${type}`);
      body.type = spec.id;
      for (const f of spec.fields) {
        if (f.required && !body.config?.[f.name]) throw httpError(400, `${spec.label} 需要填写 ${f.label}`);
      }
    } else if (body.kind === 'stdio' || body.kind === 'mcp') {
      if (body.kind === 'stdio' && !body.config?.cmd) throw httpError(400, 'stdio 接入需要填写启动命令');
      if (body.kind === 'mcp' && !body.config?.cmd && !body.config?.url) throw httpError(400, 'MCP 接入需要填写命令或 URL');
    } else if (body.kind === 'http') {
      if (!body.config?.url) throw httpError(400, 'HTTP 接入需要填写 Provider 地址');
    }
    try {
      const meta = await manager.add(body);
      res.json(meta);
    } catch (e) {
      e.status = 400;
      throw e;
    }
  }));

  router.put('/providers/:id', handler(async (req, res) => {
    const patch = req.body || {};
    res.json(await manager.update(req.params.id, patch));
  }));

  router.delete('/providers/:id', handler(async (req, res) => {
    const ok = await manager.remove(req.params.id);
    if (!ok) throw httpError(404, '数据源不存在');
    res.json({ deleted: true });
  }));

  router.post('/providers/test', handler(async (req, res) => {
    res.json(await manager.testPayload(req.body || {}));
  }));

  router.post('/providers/:id/test', handler(async (req, res) => {
    const facade = manager.getFacade(req.params.id);
    if (!facade) throw httpError(404, '数据源不存在');
    res.json(await facade.test());
  }));

  router.post('/providers/:id/reconnect', handler(async (req, res) => {
    if (!manager.get(req.params.id)) throw httpError(404, '数据源不存在');
    res.json(await manager.update(req.params.id, {}));
  }));

  router.get('/providers/:id/schema', handler(async (req, res) => {
    const facade = manager.getFacade(req.params.id);
    if (!facade) throw httpError(404, '数据源不存在');
    const schema = await facade.schema({ since: req.query.since || undefined });
    res.json(schema);
  }));

  router.get('/providers/:id/tools', handler(async (req, res) => {
    const facade = manager.getFacade(req.params.id);
    if (!facade) throw httpError(404, '数据源不存在');
    res.json({
      tools: facade.tools(),
      capabilities: facade.capabilities,
      dialect: facade.dialect,
      mode: facade.mode,
      status: facade.status,
    });
  }));

  router.post('/providers/:id/explain', handler(async (req, res) => {
    const facade = manager.getFacade(req.params.id);
    if (!facade) throw httpError(404, '数据源不存在');
    const sql = String(req.body?.sql || '');
    const verdict = await pipeline.run({
      sql, provider: facade, mode: facade.mode, confirmWrites: false,
      maxRows: configStore.load().security.maxRows,
    });
    if (!verdict.allowed) throw httpError(403, verdict.reason, 'GUARD_DENIED');
    res.json(await facade.explain(verdict.effectiveSql));
  }));

  router.post('/providers/:id/query', handler(async (req, res) => {
    const facade = manager.getFacade(req.params.id);
    if (!facade) throw httpError(404, '数据源不存在');
    if (facade.status !== 'online') throw httpError(503, facade.error || '数据源离线');
    const sql = String(req.body?.sql || '');
    const security = configStore.load().security;
    const verdict = await pipeline.run({
      sql,
      provider: facade,
      mode: facade.mode,
      purpose: '控制台手动执行',
      confirmWrites: false,
      maxRows: security.maxRows,
    });
    if (!verdict.allowed) {
      audit.record({
        actor: 'console', providerId: facade.id, providerName: facade.name, mode: facade.mode,
        sql, verdict: 'blocked', ok: false, error: verdict.reason,
      });
      throw httpError(403, verdict.reason, 'GUARD_DENIED');
    }
    const result = await facade.execute({
      sql: verdict.effectiveSql,
      kind: verdict.kind,
      purpose: '控制台手动执行',
      mode: facade.mode,
      skipConfirm: true,
      checkedHooks: verdict.checkedHooks,
      actor: 'console',
    });
    res.json({ ...result, kind: verdict.kind, stages: verdict.stages, limitInjected: verdict.limitInjected });
  }));

  // ---------------- Provider 反向请求（Provider → Host UI/确认） ----------------
  router.get('/reverse-requests', (req, res) => {
    res.json({ items: manager.listReverseRequests(req.query.providerId || null) });
  });

  router.post('/providers/:id/reverse-requests/:requestId', (req, res) => {
    const ok = manager.replyReverseRequest(req.params.id, req.params.requestId, {
      approved: req.body?.approved === true || req.body?.decision === 'approve',
      reason: String(req.body?.reason || ''),
    });
    if (!ok) throw httpError(404, '反向请求不存在或已超时/处理');
    res.json({ ok: true });
  });

  // ---------------- 工具 / 守卫 / 审计 ----------------
  router.get('/tools', (req, res) => {
    res.json({
      ...registry.snapshot(),
      providers: manager.list().map((p) => ({
        ...p,
        tools: registry.buildFor(manager.facades([p.id])).flat,
      })),
    });
  });

  router.get('/guard/pipeline', (req, res) => {
    res.json({
      stages: pipeline.describe(),
      tokens: confirm.stats(),
      policy: configStore.load().security,
    });
  });

  router.get('/audit', (req, res) => {
    res.json(audit.list({
      limit: req.query.limit,
      providerId: req.query.providerId,
      actor: req.query.actor,
    }));
  });

  router.get('/audit/verify', handler(async (_req, res) => {
    res.json(audit.verifyChain());
  }));

  router.get('/overview', (req, res) => {
    const cfg = configStore.load();
    res.json({
      providers: manager.list(),
      tools: registry.snapshot(),
      guard: pipeline.describe(),
      security: cfg.security,
      llm: { ...cfg.llm, apiKey: undefined },
      sessions: sessions.list(),
      embedClients: cfg.embedClients.map((c) => ({ id: c.id, name: c.name, policy: c.policy, registeredAt: c.registeredAt })),
    });
  });

  // ---------------- 对话 ----------------
  function ensureProviders(ids) {
    const facades = manager.facades(ids);
    if (!facades.length) throw httpError(400, '没有可用的数据源，请先在左侧添加并确认连接正常');
    return facades;
  }

  function pendingPublicView(p) {
    return {
      sql: p.sql, purpose: p.purpose, risk: p.risk,
      token: p.token, providerId: p.providerId,
      providerName: p.providerName, expiresAt: p.tokenExpiresAt,
      toolCallId: p.toolCallId,
    };
  }

  router.get('/chat/state', (req, res) => {
    const session = sessions.get(req.query.sessionId || 'main');
    const pending = session.pending ? pendingPublicView(session.pending) : null;
    const queue = session.pending
      ? [pendingPublicView(session.pending), ...(session.pendingQueue || []).map(pendingPublicView)]
      : [];
    res.json({
      id: session.id,
      history: session.history,
      providerIds: session.providerIds,
      pending,
      queue,
      pendingCount: queue.length,
      turns: session.turns,
    });
  });

  router.post('/chat/reset', (req, res) => {
    const sessionId = req.body?.sessionId || 'main';
    sessions.reset(sessionId);
    res.json({ ok: true });
  });

  // ---------- 会话树（批次 4）：查询 / resume 历史分支 / fork 新会话 ----------
  router.get('/sessions', handler(async (_req, res) => {
    res.json({ sessions: sessions.list() });
  }));

  router.get('/sessions/:sessionId/tree', handler(async (req, res) => {
    const s = sessions.get(req.params.sessionId);
    if (!s._tree) throw httpError(404, '会话尚未持久化');
    res.json({ ...s._tree.describe({ includePayload: req.query.includePayload === '1' }), discardedTail: s._tree.discardedTail });
  }));

  router.get('/sessions/:sessionId/context', handler(async (req, res) => {
    const s = sessions.get(req.params.sessionId);
    res.json({
      sessionId: s.id,
      turns: s.turns,
      history: s.history,
      context: s._tree ? s._tree.contextMessages().messages : s.history,
      pending: s.pending ? { sql: s.pending.sql, toolCallId: s.pending.toolCallId, token: s.pending.token } : null,
    });
  }));

  router.post('/sessions/resume', handler(async (req, res) => {
    const { sessionId = 'main', nodeId, targetSessionId } = req.body || {};
    if (sessions.runningTurn(sessionId)) throw httpError(409, 'AI 正在处理该会话的请求，不能切换叶子');
    try {
      const s = sessions.resume(String(sessionId), nodeId ? String(nodeId) : null, {
        targetSessionId: targetSessionId ? String(targetSessionId) : null,
      });
      res.json({ ok: true, sessionId: s.id, leafId: s._tree?.leafId || null, turns: s.turns, history: s.history, pending: Boolean(s.pending) });
    } catch (e) {
      throw httpError(400, e.message);
    }
  }));

  router.post('/sessions/fork', handler(async (req, res) => {
    const { sessionId = 'main', nodeId, targetSessionId, newSessionId } = req.body || {};
    if (sessions.runningTurn(sessionId)) throw httpError(409, 'AI 正在处理该会话的请求，不能分叉');
    try {
      const s = sessions.fork(String(sessionId), nodeId ? String(nodeId) : null, targetSessionId || newSessionId);
      res.json({ ok: true, sessionId: s.id, leafId: s._tree?.leafId || null, turns: s.turns, history: s.history });
    } catch (e) {
      throw httpError(400, e.message);
    }
  }));

  router.post('/chat', handler(async (req, res) => {
    const { sessionId = 'main', message, providerIds = [] } = req.body || {};
    if (!String(message || '').trim()) throw httpError(400, '消息不能为空');
    if (sessions.runningTurn(sessionId)) throw httpError(409, 'AI 正在处理上一轮请求，请稍候');
    const session = sessions.get(sessionId);
    if (session.pending) throw httpError(409, '有写操作等待确认，请先批准或拒绝');
    const facades = ensureProviders(providerIds.length ? providerIds : session.providerIds.length ? session.providerIds : undefined);
    session.providerIds = facades.map((p) => p.id);
    const turn = startTurn({
      sessions, events, runAgentTurn,
      sessionId, session, providers: facades,
      question: String(message).trim(),
      channel: sessionId,
    });
    res.json({ turnId: turn.id, status: turn.status });
  }));

  router.post('/chat/confirm', handler(async (req, res) => {
    const { sessionId = 'main', decision, token, items, remainingDecision } = req.body || {};
    const hasBatch = Array.isArray(items) && items.length > 0;
    if (!hasBatch && !['approve', 'reject'].includes(decision)) {
      throw httpError(400, 'decision 只能是 approve 或 reject（或传 items 批量决策数组）');
    }
    if (sessions.runningTurn(sessionId)) throw httpError(409, 'AI 正在处理上一轮请求');
    const session = sessions.get(sessionId);
    if (!session.pending) throw httpError(404, '没有待确认的写操作');

    const allItems = [session.pending, ...(session.pendingQueue || [])];
    const now = Date.now();

    if (hasBatch) {
      const allowedTokens = new Set(allItems.map((p) => p.token));
      for (const it of items) {
        if (!['approve', 'reject'].includes(it?.decision)) throw httpError(400, 'items 中每项 decision 只能是 approve 或 reject');
        if (it.token && !allowedTokens.has(it.token)) throw httpError(400, '确认令牌与待确认队列不匹配');
      }
      for (const p of allItems) {
        if (p.tokenExpiresAt && now > Date.parse(p.tokenExpiresAt)) {
          throw httpError(410, `确认已过期（${p.sql.slice(0, 40)}），请重新发起操作`);
        }
      }
    } else {
      const target = token
        ? allItems.find((p) => p.token === token)
        : session.pending;
      if (!target) throw httpError(400, '确认令牌与待确认操作不匹配');
      if (target.tokenExpiresAt && now > Date.parse(target.tokenExpiresAt)) {
        // 过期项从队列中移除；若队首过期则切换到下一项供继续确认
        session.pendingQueue = (session.pendingQueue || []).filter((p) => p.token !== target.token);
        if (target.token === session.pending.token) {
          const next = session.pendingQueue.shift();
          if (next) {
            const answeredIds = new Set(session.pending.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
            session.pending = { ...session.pending, ...next, messages: session.pending.messages };
            void answeredIds;
            throw httpError(410, '该确认已过期，队列已切换至下一项待确认操作');
          }
          session.pending = null;
        }
        throw httpError(410, '确认已过期，请重新发起操作');
      }
    }
    if (remainingDecision !== undefined && !['approve', 'reject'].includes(remainingDecision)) {
      throw httpError(400, 'remainingDecision 只能是 approve 或 reject');
    }

    const facades = manager.facades(session.providerIds);
    if (!facades.length) throw httpError(400, '数据源已断开，无法继续');
    const resume = hasBatch
      ? { items, remainingDecision: remainingDecision || null }
      : { decision, token: token || session.pending.token, remainingDecision: remainingDecision || null };
    const turn = startTurn({
      sessions, events, runAgentTurn,
      sessionId, session, providers: facades,
      resume,
      channel: sessionId,
    });
    res.json({ turnId: turn.id, status: turn.status });
  }));

  router.get('/chat/turn/:id', handler(async (req, res) => {
    const turn = sessions.getTurn(req.params.id);
    if (!turn) throw httpError(404, '任务不存在或已过期');
    res.json(sessions.turnPayload(turn));
  }));

  router.get('/chat/turns', (req, res) => {
    res.json(sessions.list());
  });

  // 兼容 v1 的同步测试入口（无工具确认时可直接拿结果）
  router.post('/chat/sync', handler(async (req, res) => {
    const { sessionId = 'sync', message, providerIds = [] } = req.body || {};
    const session = sessions.get(sessionId);
    sessions.reset(sessionId);
    const facades = ensureProviders(providerIds.length ? providerIds : undefined);
    const result = await runAgentTurn({ session, question: String(message || ''), providers: facades });
    res.json(result);
  }));

  // ---------------- SSE ----------------
  router.get('/events/:channel', (req, res) => {
    const lastId = req.headers['last-event-id'] ?? req.query.lastEventId ?? null;
    events.stream(res, req.params.channel, { lastEventId: lastId });
  });

  router.get('/events', (req, res) => {
    const lastId = req.headers['last-event-id'] ?? req.query.lastEventId ?? null;
    events.stream(res, req.query.channel || '*', { lastEventId: lastId });
  });

  // 规范化协议契约单一事实源（JSON Schema）与轮次规范化事件查询
  router.get('/protocol/schema', (_req, res) => {
    res.json(PROTOCOL_SCHEMA);
  });

  router.get('/chat/turn/:id/events', (req, res) => {
    const turn = sessions.getTurn(req.params.id);
    if (!turn) throw httpError(404, '轮次不存在');
    const list = (events.ring.get(turn.sessionId) || []).filter(
      (e) => e.turnId === turn.id || (e.params && (e.params.turn?.id === turn.id || e.params.turnId === turn.id)),
    );
    res.json({ turnId: turn.id, threadId: turn.sessionId, events: list });
  });

  // ---------------- 模型与安全 ----------------
  router.get('/llm', (req, res) => {
    const cfg = configStore.load();
    res.json({ ...cfg.llm });
  });

  router.put('/llm', (req, res) => {
    const cfg = configStore.update((c) => {
      const patch = req.body || {};
      for (const k of ['provider', 'modelFile', 'deepModelFile', 'temperature', 'maxSteps', 'router', 'timeoutMs']) {
        if (patch[k] !== undefined) c.llm[k] = patch[k];
      }
      if (!['demo', 'llamaserver'].includes(c.llm.provider)) c.llm.provider = 'llamaserver';
      c.llm.maxSteps = Math.max(1, Math.min(Number(c.llm.maxSteps) || 8, 30));
      c.llm.timeoutMs = Math.max(10000, Math.min(Number(c.llm.timeoutMs) || 180000, 1800000));
    });
    res.json(cfg.llm);
  });

  router.get('/security', (req, res) => res.json(configStore.load().security));

  router.put('/security', (req, res) => {
    const cfg = configStore.update((c) => {
      const patch = req.body || {};
      if (patch.confirmWrites !== undefined) c.security.confirmWrites = Boolean(patch.confirmWrites);
      if (patch.maxRows !== undefined) c.security.maxRows = Math.max(1, Math.min(Number(patch.maxRows) || 200, 5000));
      if (patch.timeoutMs !== undefined) c.security.timeoutMs = Math.max(1000, Math.min(Number(patch.timeoutMs) || 30000, 600000));
      if (patch.explainPreflight !== undefined) c.security.explainPreflight = Boolean(patch.explainPreflight);
    });
    res.json(cfg.security);
  });

  // ---------------- 本地推理引擎 ----------------
  router.get('/engine/status', (req, res) => res.json(llamaserver.status()));
  router.get('/engine/models', (req, res) => {
    const st = llamaserver.status();
    res.json({ models: st.models, modelsDir: llamaserver.MODELS_DIR, engine: st });
  });
  router.delete('/engine/models/:file', handler(async (req, res) => {
    const file = path.basename(req.params.file);
    const target = path.join(llamaserver.MODELS_DIR, file);
    if (!fs.existsSync(target)) throw httpError(404, '文件不存在');
    if (llamaserver.status().modelFile === file) await llamaserver.stop('模型文件被删除');
    fs.rmSync(target, { force: true });
    res.json({ ok: true });
  }));
  router.post('/engine/unload', handler(async (req, res) => {
    res.json({ message: await llamaserver.stop('手动') });
  }));
  router.get('/llamaserver/status', (req, res) => res.json(llamaserver.status()));
  router.post('/llamaserver/start', handler(async (req, res) => {
    const cfg = configStore.load().llm;
    const port = await llamaserver.ensureRunning(cfg);
    res.json({ ok: true, port });
  }));
  router.post('/llamaserver/stop', handler(async (req, res) => {
    res.json({ message: await llamaserver.stop('手动') });
  }));

  return router;
}

module.exports = { buildHubRoutes };
