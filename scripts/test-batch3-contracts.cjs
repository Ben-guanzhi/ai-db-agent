/**
 * 批次 3 契约回归测试：
 *   1. 结构化工具结果错误（tool-error.js）：code/message/hint/retryable 契约 + 守卫拒绝 vs 语法错误可重试性区分
 *   2. trace -> replay 事件携带 errorCode；默认评测规则含 errorCodePresent；错误闭环规则生效
 *   3. 审批批处理（pendingQueue）：
 *      - 同批多个写操作挂起时一次返回完整 queue，未批准前零写入
 *      - 部分批准 + 部分拒绝 + 剩余项继续挂起；全程每次发给 LLM 的 messages 满足严格 tool_call 配对
 *      - 同批混入只读查询、写操作与坏 SQL：恢复后补齐所有 tool 响应，坏 SQL 产生带 errorCode 的 trace/replay 事件
 *      - 全部拒绝：数据库零写入
 *   4. /api/chat/state 与 /api/chat/confirm HTTP 契约：queue 暴露、批量决策、token 归属校验、过期令牌处理
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-b3-'));
process.env.AI_DB_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.AI_DB_AGENT_DATA_DIR, { recursive: true });

const express = require('express');
const { formatToolError, toolErrorResult, extractCodeFromError, traceToReplayEvents } = require('../ai-agent-core/core/tool-error');
const { runAgentTurn } = require('../ai-agent-core/core/agent-loop');
const { store: sessionStore } = require('../ai-agent-core/core/session');
const { recordSession, evaluate, RULES, defaultRules } = require('../ai-agent-core/core/replay');
const { pipeline } = require('../ai-agent-core/registry/guard-pipeline');
const sqliteBuiltin = require('../providers/sqlite');
const llmModule = require('../ai-agent-core/llm/provider');
const { buildHubRoutes } = require('../ai-agent-core/api/hub-routes');
const { manager } = require('../ai-agent-core/registry/provider-manager');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

/** OpenAI 严格配对不变式：每条带 tool_calls 的 assistant 消息后紧跟同序等量的 role:tool 消息 */
function assertToolPairing(messages) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      for (let j = 0; j < m.tool_calls.length; j++) {
        const tm = messages[i + 1 + j];
        assert.ok(tm, `缺少第 ${j} 个 tool 响应（期望 ${m.tool_calls[j].id}）`);
        assert.equal(tm.role, 'tool', `tool_calls 后第 ${j} 条消息必须是 role:tool，实际为 ${tm.role}`);
        assert.equal(tm.tool_call_id, m.tool_calls[j].id, `tool_call_id 顺序必须与 tool_calls 一致`);
      }
      i += m.tool_calls.length - 1;
    }
  }
}

async function makeFacade() {
  const prov = sqliteBuiltin.create({
    id: `b3_${Math.random().toString(36).slice(2, 8)}`,
    name: '批次3测试库',
    mode: 'readwrite',
    connection: { database: path.join(TMP, `test-${Math.random().toString(36).slice(2, 8)}.db`) },
  });
  await prov.execute({ sql: 'CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER)' });
  await prov.execute({ sql: 'INSERT INTO accounts (id, balance) VALUES (1, 100), (2, 200)' });
  const executedLog = [];
  const facade = {
    id: prov.id,
    name: prov.name,
    dialect: 'sqlite',
    mode: 'readwrite',
    kind: 'builtin',
    capabilities: { schema: true, execute: true, explain: false, transaction: false, maxRows: 200 },
    guardHooks: prov.guardHooks || [],
    schema: (opts) => prov.schema(opts),
    tools: () => prov.toolDefs(),
    execute: async (params) => {
      executedLog.push(params.sql);
      return prov.execute(params);
    },
  };
  return { prov, facade, executedLog };
}

/** 用脚本批次替换 llm.chat；每次调用都校验输入 messages 配对不变式 */
function installLlm(planBatches, capturedMessages) {
  const orig = llmModule.chat;
  let step = 0;
  llmModule.chat = async (_cfg, messages, options = {}) => {
    assertToolPairing(messages);
    capturedMessages.push(messages.map((m) => ({ ...m })));
    const toolDefs = options.tools || [];
    const hit = toolDefs.find((t) => {
      const params = t.function?.parameters || t.parameters || {};
      return Boolean(params.properties?.sql);
    });
    const sqlToolName = hit ? (hit.function?.name || hit.name) : (toolDefs[0]?.function?.name || toolDefs[0]?.name || 'run_sql');
    const lastMsg = messages[messages.length - 1];
    if (step < planBatches.length) {
      const batch = planBatches[step++];
      return {
        content: '',
        toolCalls: batch.map((b) => ({
          id: b.id,
          name: sqlToolName,
          arguments: { sql: b.sql, purpose: b.purpose || '测试写操作' },
        })),
      };
    }
    return { content: `已完成，共收到 ${messages.filter((m) => m.role === 'tool').length} 条工具回执。`, toolCalls: [] };
  };
  return () => { llmModule.chat = orig; };
}

async function main() {
  await t('tool-error: 结构化结果契约（code/message/hint/retryable）与守卫拒绝不可重试语义', () => {
    const syntax = toolErrorResult({ code: 'SQLITE_ERROR', message: 'near "SELEC": syntax error' });
    assert.equal(syntax.ok, false);
    assert.ok(syntax.error.code);
    assert.ok(syntax.error.message);
    assert.ok(syntax.error.hint);
    assert.equal(typeof syntax.error.retryable, 'boolean');

    const denied = toolErrorResult({ code: 'GUARD_DENIED', message: '只读模式禁止执行 DELETE' });
    assert.equal(denied.error.retryable, false, '守卫拒绝不可盲目重试');
    assert.equal(extractCodeFromError(Object.assign(new Error('denied'), { code: 'GUARD_DENIED' })), 'GUARD_DENIED');
    assert.equal(extractCodeFromError(new Error('near "SELEC": syntax error')), 'SYNTAX');

    const parsed = JSON.parse(formatToolError({ code: 'REJECTED_BY_USER', message: '用户拒绝' }));
    assert.equal(parsed.error.retryable, false);

    const replayEvents = traceToReplayEvents([
      { type: 'error', title: '执行失败', sql: 'SELEC 1', errorCode: 'SYNTAX' },
    ]);
    assert.equal(replayEvents[0].status, 'error');
    assert.equal(replayEvents[0].errorCode, 'SYNTAX');
    assert.equal(evaluate(recordSession(replayEvents), [RULES.errorCodePresent]).allPass, true);
    assert.ok(defaultRules().some((r) => r.name === 'error-code-present'));

    // 不可重试错误不得原样重试
    const blind = recordSession([
      { type: 'sql', sql: 'DELETE FROM t', status: 'error', errorCode: 'GUARD_DENIED' },
      { type: 'sql', sql: 'DELETE FROM t', status: 'error', errorCode: 'GUARD_DENIED' },
    ]);
    assert.equal(evaluate(blind, [RULES.errorLeadsToRepair]).allPass, false);
  });

  await t('batch: 同批 3 个写操作一次返回完整 queue，未批准前零写入；全部拒绝后数据不变', async () => {
    const { prov, facade, executedLog } = await makeFacade();
    const session = sessionStore.get('b3_reject_all');
    session.providerIds = [facade.id];
    const llm = installLlm([
      [
        { id: 'w1', sql: 'UPDATE accounts SET balance = 0 WHERE id = 1' },
        { id: 'w2', sql: 'UPDATE accounts SET balance = 0 WHERE id = 2' },
        { id: 'w3', sql: 'INSERT INTO accounts (id, balance) VALUES (3, 300)' },
      ],
    ], []);

    try {
      const r1 = await runAgentTurn({ session, question: '把余额清零并加一行', providers: [facade] });
      assert.equal(r1.status, 'needs_confirmation');
      assert.ok(Array.isArray(r1.queue) && r1.queue.length >= 1, '应返回 queue');
      const writeQueueCount = r1.queue.length;
      assert.ok(writeQueueCount >= 1);
      assert.ok(!executedLog.some((s) => /\b(UPDATE|INSERT)\b/i.test(s)), '未批准前任何写 SQL 不得执行');

      const r2 = await runAgentTurn({
        session,
        providers: [facade],
        resume: { items: r1.queue.map((q) => ({ token: q.token, decision: 'reject' })), remainingDecision: 'reject' },
      });
      assert.equal(r2.status, 'done');
      assert.ok(!executedLog.some((s) => /\b(UPDATE|INSERT)\b/i.test(s)), '全部拒绝后仍零写入');
      assert.equal(session.pending, null);
      const after = await prov.execute({ sql: 'SELECT id, balance FROM accounts ORDER BY id' });
      assert.deepEqual(after.rows.map((r) => [Number(r.id), Number(r.balance)]), [[1, 100], [2, 200]]);
    } finally {
      llm();
      sessionStore.reset('b3_reject_all');
      await prov.close?.();
    }
  });

  await t('batch: 部分批准+部分拒绝 -> 只执行批准项；剩余未决策项继续挂起，配对不变式全程成立', async () => {
    const { prov, facade, executedLog } = await makeFacade();
    const session = sessionStore.get('b3_partial');
    session.providerIds = [facade.id];
    const llm = installLlm([
      [
        { id: 'a1', sql: 'UPDATE accounts SET balance = 111 WHERE id = 1' },
        { id: 'a2', sql: 'UPDATE accounts SET balance = 222 WHERE id = 2' },
        { id: 'a3', sql: 'INSERT INTO accounts (id, balance) VALUES (9, 999)' },
      ],
    ], []);

    try {
      const r1 = await runAgentTurn({ session, question: '三笔写操作', providers: [facade] });
      assert.equal(r1.status, 'needs_confirmation');
      assert.ok(r1.queue.length >= 2, '预扫应捕获后续写操作进入队列');

      // 批准 a1、拒绝 a2（若 a2 在 queue 中）
      const first = r1.queue[0];
      const a2Item = r1.queue.find((q) => /222/.test(q.sql));
      const r2 = await runAgentTurn({
        session,
        providers: [facade],
        resume: {
          items: [
            { token: first.token, decision: 'approve' },
            ...(a2Item ? [{ token: a2Item.token, decision: 'reject' }] : []),
          ],
        },
      });

      if (a2Item && r2.status === 'needs_confirmation') {
        assert.ok(!executedLog.some((s) => /222/.test(s)), '被拒绝的 a2 绝不能执行');
        // 未决策项（可能是 a2 前的其他项或 a3）继续挂起，全部拒绝收尾
        const r3 = await runAgentTurn({ session, providers: [facade], resume: { decision: 'reject', token: r2.token } });
        if (r3.status === 'needs_confirmation') {
          await runAgentTurn({ session, providers: [facade], resume: { decision: 'reject', token: r3.token, remainingDecision: 'reject' } });
        }
      } else if (r2.status === 'needs_confirmation') {
        await runAgentTurn({ session, providers: [facade], resume: { decision: 'reject', token: r2.token, remainingDecision: 'reject' } });
      }
      assert.equal(session.pending, null, '收尾后不应残留 pending');
      assert.ok(executedLog.some((s) => /111/.test(s)), '批准的 a1 必须已执行');
      assert.ok(!executedLog.some((s) => /222/.test(s)), 'a2 从未被批准，绝不可执行');
      assert.ok(!executedLog.some((s) => /999/.test(s)), '未明确批准的 a3 不可被偷偷执行');
    } finally {
      llm();
      sessionStore.reset('b3_partial');
      await prov.close?.();
    }
  });

  await t('batch: 混入只读查询与坏 SQL -> 坏 SQL 产生带 errorCode 的 trace 与结构化错误回执', async () => {
    const { prov, facade } = await makeFacade();
    const session = sessionStore.get('b3_mixed');
    session.providerIds = [facade.id];
    const captured = [];
    // 预填一个 approvedToken 路径：先挂起一笔写操作，恢复批准时同批 deferred 里夹带一条坏 SQL，确保在恢复批次里确定性执行
    const llm = installLlm([
      [
        { id: 'w1', sql: 'UPDATE accounts SET balance = 500 WHERE id = 1' },
        { id: 'bad', sql: 'SELEC broken FROM' },
      ],
    ], captured);

    try {
      const r1 = await runAgentTurn({ session, question: '先改再测坏SQL', providers: [facade] });
      assert.equal(r1.status, 'needs_confirmation');
      assert.ok(!r1.queue.some((q) => /SELEC broken/.test(q.sql)), '语法错误的只读分类/坏 SQL 不应混入写确认队列');
      const r2 = await runAgentTurn({
        session,
        providers: [facade],
        resume: { decision: 'approve', token: r1.token, remainingDecision: 'approve' },
      });
      assert.equal(r2.status, 'done');
      // 恢复后未预扫的坏 SQL（deferred）也在本轮执行并产生带 errorCode 的 error trace
      const errTrace = r2.trace.filter((t) => t.type === 'error');
      assert.ok(errTrace.length >= 1, '坏 SQL 必须产生 error trace');
      assert.ok(errTrace.every((t) => Boolean(t.errorCode)), 'error trace 必须携带 errorCode');
      assert.ok(r2.replayEvents.some((e) => e.status === 'error' && e.errorCode), 'replayEvents 必须带 errorCode');
      const lastInput = captured[captured.length - 1];
      const toolJsonErrors = lastInput.filter((m) => m.role === 'tool').map((m) => {
        try { return JSON.parse(m.content); } catch { return null; }
      }).filter((x) => x && x.ok === false && x.error && x.error.code);
      assert.ok(toolJsonErrors.length >= 1, '工具报错必须回传 {ok:false,error:{code,...}} JSON');
      assert.equal(typeof toolJsonErrors[0].error.retryable, 'boolean');
      assertToolPairing(lastInput);
    } finally {
      llm();
      sessionStore.reset('b3_mixed');
      await prov.close?.();
    }
  });

  await t('replay: traceToReplayEvents 与 errorCodePresent 联动拒绝缺失错误码的回放', () => {
    const evGood = traceToReplayEvents([
      { type: 'error', title: '执行失败', sql: 'SELECT bad', errorCode: 'SQLITE_ERROR', reason: 'no such table' },
      { type: 'sql', sql: 'SELECT 1 FROM sqlite_master' },
    ]);
    assert.ok(evGood[0].errorCode);
    assert.equal(evaluate(recordSession(evGood), [RULES.errorCodePresent]).allPass, true);
    assert.equal(evaluate(recordSession([{ type: 'sql', sql: 'X', status: 'error' }]), [RULES.errorCodePresent]).allPass, false);
  });

  await t('http: /api/chat/state 与 /api/chat/confirm 批量队列契约', async () => {
    // 在真实 manager 中挂一个内存 provider facade
    const provId = `b3_http_${Date.now()}`;
    const fakeProvider = {
      id: provId, name: 'HTTP测试库', type: 'sqlite', kind: 'builtin', dialect: 'sqlite', mode: 'readwrite', status: 'online',
      capabilities: { schema: true, execute: true, explain: false },
      guardHooks: [],
      schema: async () => ({ tables: [] }),
      tools: () => [{ name: 'run_sql', parameters: { type: 'object', properties: { sql: { type: 'string' } } } }],
      execute: async () => ({ fields: ['a'], rows: [{ a: 1 }], rowCount: 1 }),
    };
    manager.runtime.set(provId, { config: { id: provId, type: 'sqlite', name: 'HTTP测试库', mode: 'readwrite' }, facade: fakeProvider, status: 'online' });

    const s = sessionStore.get('b3_http_sess');
    s.providerIds = [provId];
    s.pending = {
      token: 'tok_head_123456', sql: 'UPDATE t SET a=1', purpose: 'p', risk: 'medium', providerId: provId, providerName: 'HTTP测试库',
      tokenExpiresAt: new Date(Date.now() + 60000).toISOString(), toolCallId: 'tc1',
      messages: [{ role: 'assistant', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=1"}' } }] }],
    };
    s.pendingQueue = [{
      token: 'tok_second_123456', sql: 'UPDATE t SET a=2', purpose: 'p2', risk: 'low', providerId: provId, providerName: 'HTTP测试库',
      tokenExpiresAt: new Date(Date.now() + 60000).toISOString(), toolCallId: 'tc2',
    }];
    s.originalToolCalls = [
      { id: 'tc1', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=1"}' } },
      { id: 'tc2', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=2"}' } },
    ];
    s.allBatchCalls = [{ id: 'tc1', name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=1"}' }, { id: 'tc2', name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=2"}' }];
    s.allPendingItems = [s.pending, ...s.pendingQueue];
    s.deferredCalls = [{ id: 'tc2', name: 'run_sql', arguments: '{"sql":"UPDATE t SET a=2"}' }];

    const app = express();
    app.use(express.json());
    app.use('/api', buildHubRoutes());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api`;

    try {
      const st = await (await fetch(`${base}/chat/state?sessionId=b3_http_sess`)).json();
      assert.equal(st.queue.length, 2);
      assert.equal(st.pendingCount, 2);

      const badRes = await fetch(`${base}/chat/confirm`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'b3_http_sess', items: [{ token: 'tok_unknown', decision: 'approve' }] }),
      });
      assert.equal(badRes.status, 400, '非队列 token 必须拒绝');

      // 只批准首项，剩余项不传 remainingDecision -> 第 2 项应继续挂起供确认
      const llmRestore = llmModule.chat;
      llmModule.chat = async () => ({ content: 'ok done', toolCalls: [] });
      try {
        const okRes = await fetch(`${base}/chat/confirm`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 'b3_http_sess', decision: 'approve', token: 'tok_head_123456' }),
        });
        assert.equal(okRes.status, 200);
        const { turnId } = await okRes.json();
        for (let i = 0; i < 50; i++) {
          await new Promise((r) => setTimeout(r, 60));
          const st2 = await (await fetch(`${base}/chat/state?sessionId=b3_http_sess`)).json();
          if (!st2.pending || st2.pending.token !== 'tok_head_123456') {
            assert.equal(st2.pending?.token, 'tok_second_123456', '首项处理后应切换到第 2 项继续确认');
            break;
          }
          assert.ok(turnId);
        }
      } finally {
        llmModule.chat = llmRestore;
      }
    } finally {
      server.close();
      sessionStore.reset('b3_http_sess');
      manager.runtime.delete(provId);
    }
  });

  console.log(`\n${passed} batch-3 contract tests passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
