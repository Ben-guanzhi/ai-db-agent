/**
 * 拓扑 B（Agent as SDK）：数据库客户端是宿主，执行权通过回调反传。
 *
 *   客户端 ── POST /agent/chat ──► Agent（组提示词、调本地模型、产出 SQL）
 *   客户端 ◄─ POST callbackUrl ─── Agent（{sql, purpose, confirmToken, risk}）
 *   客户端 ── 响应/回调结果 ─────► Agent（继续解读或重试）
 *   客户端 ◄─ SSE / 轮询 ──────── Agent（最终回答）
 *
 * 客户端注册时声明 callbackUrl 与守卫策略（autoApproveReadonly / requireConfirm / custom），
 * Agent 尊重客户端策略 —— 守卫由谁执行是协商结果。
 */
const express = require('express');
const crypto = require('node:crypto');

const configStore = require('../infra/config');
const audit = require('../infra/audit');
const sessions = require('../core/session').store;
const events = require('./events').events;
const { startTurn } = require('./turn-runner');
const { runAgentTurn } = require('../core/agent-loop');
const { handler, httpError } = require('./http-kit');

const deferred = new Map(); // callbackId -> {resolve, reject, timer}

/** outbound 回调：POST 到客户端 callbackUrl；202 表示稍后用 /agent/result 回传 */
async function callClient(client, payload, { timeoutMs = 120000 } = {}) {
  const callbackId = `cb_${crypto.randomBytes(6).toString('hex')}`;
  const body = { callbackId, policy: client.policy, provider: { id: client.id, name: client.name }, ...payload };
  let res;
  try {
    res = await fetch(client.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`客户端回调失败（${client.callbackUrl}）：${e.message || e}`);
  }

  if (res.status === 202) {
    // 异步模式：等客户端 POST /agent/result
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        deferred.delete(callbackId);
        reject(new Error('客户端回调结果超时（120s）'));
      }, timeoutMs);
      deferred.set(callbackId, {
        resolve: (v) => { clearTimeout(timer); deferred.delete(callbackId); resolve(v); },
        reject: (e) => { clearTimeout(timer); deferred.delete(callbackId); reject(e); },
      });
    });
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errObj = data && typeof data.error === 'object' && data.error !== null ? data.error : null;
    const msg = errObj?.message || data.error || data.message || '回调失败';
    const err = new Error(`客户端返回 ${res.status}：${msg}`);
    if (errObj?.code) err.code = errObj.code;
    else if (res.status === 403 || res.status === 401) err.code = 'GUARD_DENIED';
    throw err;
  }
  if (data && data.ok === false && data.error) {
    const errObj = typeof data.error === 'object' ? data.error : { message: String(data.error) };
    const err = new Error(errObj.message || '客户端执行失败');
    if (errObj.code) err.code = errObj.code;
    throw err;
  }
  return data;
}

/** 拓扑 B 的虚拟 Provider：schema 来自客户端上下文，执行走回调 */
function virtualFacade(client, context = {}, call) {
  const dialect = context.dialect || 'unknown';
  const mode = context.mode === 'readwrite' ? 'readwrite' : 'readonly';
  const schema = context.schema && Array.isArray(context.schema.tables)
    ? context.schema
    : { tables: [] };

  return {
    id: client.id,
    name: client.name,
    dialect,
    mode,
    kind: 'embed',
    transport: 'callback',
    status: 'online',
    capabilities: {
      schema: true,
      execute: true,
      explain: false,
      transaction: false,
      modes: [mode],
      maxRows: 200,
      timeoutMs: 120000,
      policy: client.policy,
    },
    guardHooks: [],
    tools: () => [
      {
        name: 'run_sql',
        description: `通过宿主客户端【${client.name}】执行一条 SQL（方言 ${dialect}｜模式 ${mode}）。执行权在客户端，客户端会按自己的策略确认。`,
        parameters: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: '单条 SQL。' },
            purpose: { type: 'string', description: '一句话说明意图，写操作必填。' },
          },
          required: ['sql'],
        },
        when_to_use: '完成意图分析并匹配表结构之后。',
      },
      {
        name: 'get_schema',
        description: `读取宿主客户端【${client.name}】提供的表结构。`,
        parameters: { type: 'object', properties: { table: { type: 'string' } }, required: [] },
        when_to_use: '上下文 Schema 缺失或疑似过期时。',
      },
    ],
    schema: async (opts = {}) => {
      if (context.schema?.tables?.length) {
        if (opts.table) {
          const key = String(opts.table).toLowerCase();
          return { ...context.schema, tables: context.schema.tables.filter((t) => t.name.toLowerCase() === key) };
        }
        return context.schema;
      }
      return call({ method: 'schema', table: opts.table });
    },
    execute: async (params) => {
      const started = Date.now();
      const auditBase = {
        actor: 'sdk-client', providerId: client.id, providerName: client.name, mode, params, started,
      };
      try {
        const result = await call({
          method: 'execute',
          sql: params.sql,
          purpose: params.purpose,
          mode: params.mode || mode,
          confirmToken: params.confirmToken || null,
          risk: params.risk || null,
        });
        audit.recordExecution({ ...auditBase, result });
        return result;
      } catch (e) {
        audit.recordExecution({ ...auditBase, error: e });
        throw e;
      }
    },
    explain: async () => { throw new Error('客户端未提供 EXPLAIN 能力'); },
  };
}

function buildEmbedRoutes() {
  const router = express.Router();

  function findClient(id) {
    return configStore.load().embedClients.find((c) => c.id === id) || null;
  }

  router.get('/clients', (req, res) => {
    res.json(configStore.load().embedClients.map((c) => ({
      id: c.id, name: c.name, policy: c.policy, registeredAt: c.registeredAt,
    })));
  });

  router.post('/clients', handler(async (req, res) => {
    const body = req.body || {};
    if (!body.name) throw httpError(400, 'name 必填');
    if (!body.callbackUrl || !/^https?:\/\//.test(body.callbackUrl)) throw httpError(400, 'callbackUrl 必须是 http(s) 地址');
    const id = body.id || `client_${crypto.randomUUID().slice(0, 8)}`;
    const client = {
      id,
      name: String(body.name).slice(0, 60),
      callbackUrl: body.callbackUrl,
      policy: {
        autoApproveReadonly: Boolean(body.policy?.autoApproveReadonly),
        requireConfirm: body.policy?.requireConfirm !== false,
        custom: body.policy?.custom || null,
      },
      registeredAt: new Date().toISOString(),
    };
    configStore.update((cfg) => {
      cfg.embedClients = [...cfg.embedClients.filter((c) => c.id !== id), client];
    });
    res.json({ id: client.id, name: client.name, policy: client.policy, registeredAt: client.registeredAt });
  }));

  router.delete('/clients/:id', (req, res) => {
    configStore.update((cfg) => { cfg.embedClients = cfg.embedClients.filter((c) => c.id !== req.params.id); });
    res.json({ deleted: true });
  });

  router.post('/chat', handler(async (req, res) => {
    const { clientId, question, connectionContext = {}, sessionId } = req.body || {};
    if (!String(question || '').trim()) throw httpError(400, 'question 不能为空');
    const client = findClient(clientId);
    if (!client) throw httpError(404, '客户端未注册，请先 POST /agent/clients');
    const sid = sessionId || `embed_${client.id}`;
    if (sessions.runningTurn(sid)) throw httpError(409, '上一轮仍在执行');

    const call = (payload) => callClient(client, payload);
    const facade = virtualFacade(client, connectionContext, async (payload) => {
      if (payload.method === 'schema') {
        const reply = await call({ method: 'schema', table: payload.table });
        return reply.schema || reply;
      }
      const reply = await call(payload);
      if (reply.status === 'rejected') return reply;
      return {
        rows: reply.rows || [],
        rowCount: reply.rowCount ?? (reply.rows || []).length,
        fields: reply.fields || [],
        changes: reply.changes,
        truncated: reply.truncated,
        kind: payload.confirmToken ? 'write' : 'query',
      };
    });

    const session = sessions.get(sid);
    session.providerIds = [facade.id];
    const turn = startTurn({
      sessions, events, runAgentTurn,
      sessionId: sid,
      session,
      providers: [facade],
      question: String(question).trim(),
      confirmMode: 'client',
      executor: (fac, params) => fac.execute(params),
      channel: sid,
    });
    res.json({ sessionId: sid, turnId: turn.id, status: turn.status });
  }));

  router.get('/turn/:id', handler(async (req, res) => {
    const turn = sessions.getTurn(req.params.id);
    if (!turn) throw httpError(404, '任务不存在或已过期');
    res.json(sessions.turnPayload(turn));
  }));

  router.get('/events/:sessionId', (req, res) => {
    events.stream(res, req.params.sessionId);
  });

  /** 异步客户端回传执行结果 */
  router.post('/result', handler(async (req, res) => {
    const { callbackId, result, error } = req.body || {};
    const pending = deferred.get(callbackId);
    if (!pending) throw httpError(404, '回调不存在或已超时');
    if (error) pending.reject(new Error(String(error)));
    else pending.resolve(result || {});
    res.json({ ok: true });
  }));

  return router;
}

module.exports = { buildEmbedRoutes, virtualFacade, callClient, deferred };
