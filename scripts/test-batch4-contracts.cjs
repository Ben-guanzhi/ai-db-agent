/**
 * 批次 4 契约回归测试（会话树与 JSONL 持久化 + 审计哈希链）：
 *   1. SessionTree append-only：节点带 id/parentId/at/type，分叉、resume 叶子切换、checkout 非破坏修改
 *   2. JSONL 持久化与崩溃容错：进程重启（新建实例）后完整恢复历史与叶子；文件末尾残缺/撕裂行自动丢弃，不阻断后续 append
 *   3. 上下文展开与非破坏性 summary：summary 节点只改变截断起点，原始消息节点永不删除、树节点数只增不减
 *   4. 挂起态跨进程恢复：写操作挂起后模拟进程重启（新 SessionStore），pending 与 pendingQueue 完整恢复，过期内存 token 重新签发，批准后落库成功
 *   5. 会话树 HTTP API：/api/sessions、/api/sessions/:id/tree、/api/sessions/resume、/api/sessions/fork、reset 非破坏性
 *   6. 审计哈希链：audit.record 生成 prevHash/hash，verifyChain 校验通过；篡改字段 / 删除中间行 / 重排均检出断链行号；旧无链行兼容
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-b4-'));
process.env.AI_DB_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.AI_DB_AGENT_DATA_DIR, { recursive: true });

const express = require('express');
const { SessionTree, sanitizeToolPairing } = require('../ai-agent-core/core/session-tree');
const { SessionStore } = require('../ai-agent-core/core/session');
const { runAgentTurn } = require('../ai-agent-core/core/agent-loop');
const audit = require('../ai-agent-core/infra/audit');
const confirm = require('../ai-agent-core/core/confirm');
const sqliteBuiltin = require('../providers/sqlite');
const { pipeline } = require('../ai-agent-core/registry/guard-pipeline');
const llmModule = require('../ai-agent-core/llm/provider');
const { buildHubRoutes } = require('../ai-agent-core/api/hub-routes');
const { manager } = require('../ai-agent-core/registry/provider-manager');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

function assertToolPairing(messages) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      for (let j = 0; j < m.tool_calls.length; j++) {
        const tm = messages[i + 1 + j];
        assert.ok(tm && tm.role === 'tool', `第 ${j} 个 tool 响应缺失`);
        assert.equal(tm.tool_call_id, m.tool_calls[j].id, `tool_call_id 顺序不一致`);
      }
      i += m.tool_calls.length - 1;
    }
  }
}

async function main() {
  const treeDir = path.join(TMP, 'trees');

  await t('SessionTree：append-only 节点链、分叉与 checkout resume 不修改历史节点', () => {
    const tree = new SessionTree('s1', { dir: treeDir });
    const n1 = tree.append('user', { content: '查询订单表结构' });
    const n2 = tree.append('assistant', { content: '我来查询', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"SELECT 1"}' } }] });
    const n3 = tree.append('tool', { toolCallId: 'c1', name: 'run_sql', content: '{"rowCount":1}' });
    const n4 = tree.append('assistant', { content: '订单表包含 id 字段' });
    assert.equal(tree.leafId, n4.id);
    assert.equal(n2.parentId, n1.id);
    assert.equal(n3.parentId, n2.id);

    // 从 n1（尚未分叉处）分叉出新会话
    const { tree: forked, idMap } = tree.fork(n1.id, 's1_fork_a', { dir: treeDir });
    assert.equal(forked.sessionId, 's1_fork_a');
    assert.equal(forked.nodes.size, 2); // meta + n1
    assert.equal(forked.getNode(idMap.get(n1.id)).payload.content, '查询订单表结构');
    assert.ok(forked.getNode(idMap.get(n1.id)).originId === n1.id);
    forked.append('user', { content: '换个角度：统计客户数' });
    assert.notEqual(forked.leafId, n4.id);

    // 原树仍保持原叶子与原历史；原树 checkout 回 n1 后展开只到 n1，原分支节点仍在 nodes 中
    assert.equal(tree.getNode(n4.id).payload.content, '订单表包含 id 字段');
    tree.checkout(n1.id);
    assert.deepEqual(tree.contextMessages().messages, [{ role: 'user', content: '查询订单表结构' }]);
    assert.ok(tree.has(n4.id));
    // 原树在新叶子后追加新分支 → 形成真分叉，旧 n4 仍可回看
    tree.append('assistant', { content: '走另一条分支回答' });
    assert.equal(tree.nodes.size, 6);
    assert.equal(tree.contextMessages().messages.at(-1).content, '走另一条分支回答');
  });

  await t('JSONL 持久化：重启加载 + 撕裂尾行/坏行容错丢弃，后续 append 正常', () => {
    const tree = new SessionTree('s_jsonl', { dir: treeDir });
    tree.append('user', { content: '第一条' });
    tree.append('assistant', { content: '第一条回复' });
    const file = path.join(treeDir, 's_jsonl.jsonl');
    const before = fs.readFileSync(file, 'utf8');
    // 模拟崩溃写入半截 JSON（无换行符）
    fs.appendFileSync(file, '{"id":"n_broken","type":"user","paylo');
    const loaded = new SessionTree('s_jsonl', { dir: treeDir });
    assert.equal(loaded.nodes.size, 2);
    assert.equal(loaded.discardedTail, 1);
    assert.equal(loaded.derivedHistory().length, 2);
    // 截断后追加新行必须独立成行，不能粘在坏行尾巴上
    loaded.append('user', { content: '重启后追加' });
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.startsWith(before));
    assert.equal(after.trim().split('\n').length, 3);
    const reloaded = new SessionTree('s_jsonl', { dir: treeDir });
    assert.equal(reloaded.derivedHistory().length, 3);
    assert.equal(reloaded.derivedHistory().at(-1).content, '重启后追加');

    // 非末行存在非法 parentId 的坏行 → 跳过且不阻塞后面合法节点
    fs.writeFileSync(file, `${after}{"id":"bad1","parentId":"ghost","type":"user","payload":{}}\n`);
    reloaded.append('assistant', { content: '尾部继续' });
    const r3 = new SessionTree('s_jsonl', { dir: treeDir });
    assert.ok(r3.derivedHistory().some((m) => m.content === '尾部继续'));
    assert.ok(!r3.has('bad1'));

    // sessionId 路径穿越拒绝
    assert.throws(() => new SessionTree('../evil', { dir: treeDir }), /非法的 sessionId/);
  });

  await t('非破坏性 summary：追加 summary 后原始节点零删除，上下文含摘要与尾部保留段且配对合法', () => {
    const tree = new SessionTree('s_sum', { dir: treeDir });
    let lastUserId = null;
    for (let i = 1; i <= 10; i++) {
      lastUserId = tree.append('user', { content: `第 ${i} 问` }).id;
      tree.append('assistant', { content: `第 ${i} 答` });
    }
    const nodeCountBefore = tree.nodes.size;
    const rawBefore = fs.readFileSync(path.join(treeDir, 's_sum.jsonl'), 'utf8');
    // tailFromNodeId 指向倒数第 4 个 user（保留最后 4 轮）
    const tailNode = tree.pathTo().filter((n) => n.type === 'user')[6];
    tree.append('summary', { text: '用户在讨论第 1~6 轮业务。', tailFromNodeId: tailNode.id });

    assert.equal(tree.nodes.size, nodeCountBefore + 1, 'summary 只允许追加节点');
    assert.equal(tree.getNode(lastUserId).payload.content, '第 10 问');
    const afterRaw = fs.readFileSync(path.join(treeDir, 's_sum.jsonl'), 'utf8');
    assert.ok(afterRaw.startsWith(rawBefore), 'JSONL 严格 append-only，原字节原封不动');

    const ctx = tree.contextMessages().messages;
    assert.equal(ctx[0].role, 'system');
    assert.ok(ctx[0].content.includes('用户在讨论第 1~6 轮业务'));
    const userContents = ctx.filter((m) => m.role === 'user').map((m) => m.content);
    assert.deepEqual(userContents, ['第 7 问', '第 8 问', '第 9 问', '第 10 问']);
    assert.equal(derivedLengthSanity(ctx), true);
  });

  function derivedLengthSanity(ctx) {
    assertToolPairing(ctx);
    return true;
  }

  await t('孤立/悬挂 tool_calls 的上下文消毒：sanitizeToolPairing 保证 OpenAI 配对契约', () => {
    const out = sanitizeToolPairing([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '部分调用', tool_calls: [{ id: 'a' }, { id: 'b' }] },
      { role: 'tool', tool_call_id: 'b', content: '只回了 b' },
      { role: 'tool', tool_call_id: 'orphan', content: '孤儿' },
      { role: 'user', content: 'u2' },
    ]);
    assertToolPairing(out);
    assert.equal(out.length, 4); // user + assistant(1 tc) + tool(b) + user2
    assert.deepEqual(out[1].tool_calls.map((tc) => tc.id), ['b']);
  });

  await t('跨进程挂起恢复：子进程产生挂起并退出 → 新进程 SessionStore 恢复队列、重签令牌并执行成功', async () => {
    const dbDir = path.join(TMP, 'dbs');
    fs.mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'restart.db');
    const dataDir = process.env.AI_DB_AGENT_DATA_DIR;
    const sessionsDir = path.join(dataDir, 'sessions');
    const store1 = new SessionStore({ dir: sessionsDir });
    const s1 = store1.get('reboot_sess');
    const prov = sqliteBuiltin.create({
      id: 'p_reboot', name: '重启测试库', mode: 'readwrite',
      connection: { database: dbPath },
      confirm: { verify: confirm.verify, consume: confirm.consume },
    });
    await prov.execute({ sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)' });
    const makeFacade = (p) => ({
      id: p.id,
      name: p.name,
      dialect: 'sqlite',
      mode: 'readwrite',
      kind: 'builtin',
      capabilities: { schema: true, execute: true, explain: false, transaction: false, maxRows: 200 },
      guardHooks: p.guardHooks || [],
      schema: (opts) => p.schema(opts),
      tools: () => p.toolDefs(),
      execute: async (params) => p.execute(params),
    });
    const provider = makeFacade(prov);
    const sqlToolDef = prov.toolDefs().find((d) => (d.function?.parameters || d.parameters || {}).properties?.sql);
    const sqlToolName = sqlToolDef ? (sqlToolDef.function?.name || sqlToolDef.name) : prov.toolDefs()[0].name;
    const qualify = (fnName) => fnName.includes('__') ? fnName : `${fnName}__${provider.id}`;
    const prevProvider = process.env.AI_LLM_PROVIDER;
    process.env.AI_LLM_PROVIDER = 'demo';
    try {
      // 用可控 stub LLM 模拟一次批两个写操作的回复
      let sent = false;
      const calls = [
        { id: 'r0', name: `get_schema__${provider.id}`, arguments: {} },
        { id: 'w1', name: qualify(sqlToolName), arguments: { sql: 'INSERT INTO items (name) VALUES (\'alpha\')', purpose: '写入 alpha' } },
        { id: 'w2', name: qualify(sqlToolName), arguments: { sql: 'INSERT INTO items (name) VALUES (\'beta\')', purpose: '写入 beta' } },
      ];
      const origChat = llmModule.chat;
      llmModule.chat = async () => {
        if (sent) return { content: '已完成', toolCalls: [] };
        sent = true;
        return { content: '', toolCalls: calls };
      };
      try {
        const { runAgentTurn: rat } = require('../ai-agent-core/core/agent-loop');
        const res = await rat({ session: s1, question: '写入 alpha 和 beta', providers: [provider], confirmMode: 'agent' });
        assert.equal(res.status, 'needs_confirmation');
        assert.ok(s1.pending);
        assert.equal(1 + s1.pendingQueue.length, 2, '两个写操作应进入挂起队列');
      } finally {
        llmModule.chat = origChat;
      }
    } finally {
      if (prevProvider === undefined) delete process.env.AI_LLM_PROVIDER;
      else process.env.AI_LLM_PROVIDER = prevProvider;
    }
    void confirm; void pipeline;

    // 落盘文件已存在且含 confirm 快照节点
    const jsonl = path.join(sessionsDir, 'reboot_sess.jsonl');
    assert.ok(fs.existsSync(jsonl), '会话 JSONL 已写入');
    const lines = fs.readFileSync(jsonl, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((n) => n.type === 'user' && n.payload.content === '写入 alpha 和 beta'));
    assert.ok(lines.some((n) => n.type === 'tool'), '挂起前的 tool 回执已实时落盘');
    assert.ok(lines.some((n) => n.type === 'confirm' && n.payload.state === 'suspended'));
    const oldFirstToken = s1.pending.token;

    // 子进程模拟「真正的重启 + 批准后执行」：单独 node 进程清空内存令牌表后恢复
    const script = `
      process.env.AI_DB_AGENT_DATA_DIR = ${JSON.stringify(dataDir)};
      (async () => {
        const { SessionStore } = require(${JSON.stringify(path.join(__dirname, '..', 'ai-agent-core', 'core', 'session.js'))});
        const { runAgentTurn } = require(${JSON.stringify(path.join(__dirname, '..', 'ai-agent-core', 'core', 'agent-loop.js'))});
        const sqliteBuiltin = require(${JSON.stringify(path.join(__dirname, '..', 'providers', 'sqlite'))});
        const { manager } = require(${JSON.stringify(path.join(__dirname, '..', 'ai-agent-core', 'registry', 'provider-manager'))});
        const llm = require(${JSON.stringify(path.join(__dirname, '..', 'ai-agent-core', 'llm', 'provider'))});
        const store = new SessionStore({ dir: ${JSON.stringify(sessionsDir)} });
        const s = store.get('reboot_sess');
        if (!s.pending || s.pendingQueue.length !== 1) throw new Error('重启后挂起队列未恢复');
        if (!s.pending.messages || !s.pending.messages.length) throw new Error('重启后挂起消息快照为空');
        const freshToken = s.pending.token;
        const confirm = require(${JSON.stringify(path.join(__dirname, '..', 'ai-agent-core', 'core', 'confirm.js'))});
        const prov = sqliteBuiltin.create({ id: 'p_reboot', name: '重启测试库', mode: 'readwrite', connection: { database: ${JSON.stringify(dbPath)} }, confirm: { verify: confirm.verify, consume: confirm.consume } });
        const provider = {
          id: prov.id, name: prov.name, dialect: 'sqlite', mode: 'readwrite', kind: 'builtin',
          capabilities: { schema: true, execute: true, explain: false, transaction: false, maxRows: 200 },
          guardHooks: prov.guardHooks || [],
          schema: (opts) => prov.schema(opts),
          tools: () => prov.toolDefs(),
          execute: async (params) => prov.execute(params),
        };
        llm.chat = async (_cfg, msgs) => {
          for (let i = 0; i < msgs.length; i++) {
            if (msgs[i].role === 'assistant' && Array.isArray(msgs[i].tool_calls) && msgs[i].tool_calls.length) {
              for (let j = 0; j < msgs[i].tool_calls.length; j++) {
                if (msgs[i + 1 + j]?.role !== 'tool' || msgs[i + 1 + j]?.tool_call_id !== msgs[i].tool_calls[j].id) {
                  throw new Error('重启恢复后发给 LLM 的 messages 违反 tool_call 配对契约');
                }
              }
              i += msgs[i].tool_calls.length - 1;
            }
          }
          return { content: '已按批准写入数据。', toolCalls: [] };
        };
        const r = await runAgentTurn({
          session: s,
          providers: [provider],
          resume: { remainingDecision: 'approve' },
          confirmMode: 'agent',
        });
        if (r.status !== 'done') throw new Error('重启恢复执行未结束：' + JSON.stringify(r));
        const check = await prov.execute({ sql: 'SELECT name FROM items ORDER BY id' });
        process.stdout.write(JSON.stringify({ ok: true, freshTokenChanged: freshToken !== ${JSON.stringify(oldFirstToken)}, rows: check.rows.map((x) => x.name), turns: s.turns }));
        process.exit(0);
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const proc = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, AI_DB_AGENT_DATA_DIR: dataDir }, encoding: 'utf8' });
    assert.equal(proc.status, 0, `子进程重启恢复失败：${proc.stderr || proc.stdout}`);
    const out = JSON.parse(proc.stdout.trim().split('\n').pop());
    assert.equal(out.ok, true);
    assert.deepEqual(out.rows, ['alpha', 'beta'], '重启后批准的 SQL 真正写入了 SQLite');

    // 同一进程内重新实例化 SessionStore 模拟再次重启 → 不应再恢复已 resolved 的 pending
    const store3 = new SessionStore({ dir: sessionsDir });
    const s3 = store3.get('reboot_sess');
    assert.equal(s3.pending, null, '挂起完成后重启不得再冒出陈旧 pending');
    assert.ok(s3.history.length > 0, 'history 从会话树恢复');
    assertToolPairing(s3._tree.contextMessages().messages);

    // 非破坏性 reset：追加 reset 节点，旧消息仍在 JSONL 和 nodes 中，新上下文为空
    const bytesBeforeReset = fs.statSync(jsonl).size;
    store3.reset('reboot_sess');
    assert.equal(fs.existsSync(jsonl), true);
    assert.ok(fs.statSync(jsonl).size > bytesBeforeReset, 'reset 只追加节点，不截断文件');
    assert.equal(store3.get('reboot_sess')._tree.contextMessages().messages.length, 0);
  });

  await t('HTTP API：/api/sessions、tree、resume、fork 与 /api/audit/verify 契约', async () => {
    const { store } = require('../ai-agent-core/core/session');
    const s = store.get('http_s1');
    const n1 = s._tree.append('user', { content: '分支起点问题', providerIds: [] });
    s._tree.append('assistant', { content: '分支起点答案' });
    s.history = s._tree.derivedHistory();
    s.turns = 1;

    const app = express();
    app.use(express.json());
    app.use('/api', buildHubRoutes({ sessions: store }));
    const srv = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
    const base = `http://127.0.0.1:${srv.address().port}/api`;
    try {
      let r = await fetch(`${base}/sessions/http_s1/tree`);
      assert.equal(r.status, 200);
      const treeBody = await r.json();
      assert.ok(treeBody.nodes.length >= 2);
      assert.equal(treeBody.leafId, s._tree.leafId);

      r = await fetch(`${base}/sessions/fork`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'http_s1', nodeId: n1.id, newSessionId: 'http_forked' }),
      });
      assert.equal(r.status, 200);
      const forkBody = await r.json();
      assert.equal(forkBody.sessionId, 'http_forked');
      assert.equal(forkBody.history.length, 1);
      assert.equal(forkBody.history[0].content, '分支起点问题');

      // resume 回原分支起点：派生 history 只剩 1 条，旧节点仍保留
      r = await fetch(`${base}/sessions/resume`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'http_s1', nodeId: n1.id }),
      });
      assert.equal(r.status, 200);
      const resumeBody = await r.json();
      assert.equal(resumeBody.history.length, 1);

      // fork 到已存在 sessionId 报 400
      r = await fetch(`${base}/sessions/fork`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'http_s1', newSessionId: 'http_forked' }),
      });
      assert.equal(r.status, 400);

      // audit verify HTTP
      r = await fetch(`${base}/audit/verify`);
      assert.equal(r.status, 200);
      const av = await r.json();
      assert.equal(typeof av.ok, 'boolean');
      assert.equal(typeof av.checked, 'number');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
    void llmModule; void manager;
  });

  await t('审计哈希链：verifyChain 检出字段篡改、删除与重排；旧无链记录兼容；残缺尾行不误报篡改', () => {
    const f1 = path.join(TMP, 'audit_ok.jsonl');
    fs.writeFileSync(f1, '');
    const r1 = audit.record({ sql: 'SELECT 1', ok: true });
    const r2 = audit.record({ sql: 'UPDATE t SET a=1', ok: true });
    const r3 = audit.record({ sql: 'SELECT 2', ok: true });
    fs.copyFileSync(audit.LOG_FILE, f1);
    // 只抽取本条测试最新三行做独立链文件测试，避免与之前测试写入混叠
    const makeIsolated = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    fs.writeFileSync(f1, makeIsolated([r1, r2, r3]));
    const okRes = audit.verifyChain({ file: f1 });
    assert.equal(okRes.ok, true, okRes.reason);
    assert.equal(okRes.checked, 3);

    // 1) 篡改字段
    const tampered = [{ ...r1 }, { ...r2, sql: 'DELETE FROM t' }, { ...r3 }];
    fs.writeFileSync(f1, makeIsolated(tampered));
    const v1 = audit.verifyChain({ file: f1 });
    assert.equal(v1.ok, false);
    assert.equal(v1.brokenAtLine, 2);
    assert.match(v1.reason, /篡改/);

    // 2) 删除中间行 → 第 2 行（原 r3）prevHash 不衔接
    fs.writeFileSync(f1, makeIsolated([r1, r3]));
    const v2 = audit.verifyChain({ file: f1 });
    assert.equal(v2.ok, false);
    assert.equal(v2.brokenAtLine, 2);

    // 3) 重排
    fs.writeFileSync(f1, makeIsolated([r1, r3, r2]));
    assert.equal(audit.verifyChain({ file: f1 }).ok, false);

    // 4) 旧无 hash 记录混入：legacyRows 计数且不破坏后续链（链首 prevHash 需与前一链上 hash 一致）
    fs.writeFileSync(f1, JSON.stringify({ id: 'old1', sql: 'legacy', ok: true }) + '\n' + makeIsolated([r1, r2]));
    const vLegacy = audit.verifyChain({ file: f1 });
    assert.equal(vLegacy.ok, true, vLegacy.reason);
    assert.equal(vLegacy.legacyRows, 1);
    assert.equal(vLegacy.checked, 2);

    // 5) 末尾撕裂半截 JSON（崩溃现场）：不误判为恶意篡改
    fs.writeFileSync(f1, makeIsolated([r1, r2]) + '{"id":"torn","ha');
    const vTorn = audit.verifyChain({ file: f1 });
    assert.equal(vTorn.ok, true, vTorn.reason);
    assert.equal(vTorn.skippedLines, 1);
  });

  console.log(`\nBatch 4 contracts: ${passed} tests passed.`);
}

main().catch((e) => {
  console.error('BATCH4 TEST FAILED:', e);
  process.exit(1);
});
