/**
 * 批次 5 契约回归测试（剩余储备架构升级）：
 *   1. 双向 stdio 反向请求：真实子进程主动调用 host.ping / host.listProviders / host.ui / host.confirm（挂起后 HTTP 回复、超时自动拒绝），未注册方法返回 UNKNOWN_METHOD
 *   2. Codex 风格 Thread / Turn / Item 事件规范化：JSON Schema 与运行时校验、事件序列不变式（每个 item started 有对应 completed，turn/completed 唯一且在末尾）、EventBus 环形缓冲与 Last-Event-ID SSE 断线补发 / replay_gap
 *   3. 子代理独立上下文只读分析：隔离 history、强制只读（DELETE/INSERT/SET 被包装 facade 拦截且数据库零变更）、禁套娃（子代理工具表无 run_subagent）、结果摘要精简回传
 *   4. 只读 MCP Server 门面：JSON-RPC initialize/tools/list/tools/call/resources/*、Bearer 鉴权、SELECT 成功与 INSERT/UPDATE/DELETE/DROP/SET/多语句全部拒绝且落库数据不变、主服务 /mcp HTTP 端点与独立 stdio 子进程真实挂载互通
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-b5-'));
const DATA_DIR = path.join(TMP, 'data');
const DB_FILE = path.join(TMP, 'b5.sqlite');
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.AI_DB_AGENT_DATA_DIR = DATA_DIR;

const sqliteLib = require('../providers/sqlite');
const seedDb = sqliteLib.create({
  id: 'seed_b5', name: 'seed', connection: { database: DB_FILE }, mode: 'readwrite', options: { maxRows: 500 },
});
(async () => {
  await seedDb.handle({
    jsonrpc: '2.0', id: 1, method: 'db.execute',
    params: { sql: "CREATE TABLE orders (id INTEGER PRIMARY KEY, amount REAL); INSERT INTO orders (id, amount) VALUES (1, 100), (2, 200);" },
  });
  // 逐条执行确保两条语句各自落地
  await seedDb.execute({ sql: 'CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)', kind: 'ddl', mode: 'readwrite', skipConfirm: true });
  await seedDb.execute({ sql: "INSERT INTO items (id, name, qty) VALUES (1, 'alpha', 10), (2, 'beta', 20)", kind: 'write', mode: 'readwrite', skipConfirm: true });
  await seedDb.execute({ sql: 'INSERT INTO orders (id, amount) VALUES (3, 300)', kind: 'write', mode: 'readwrite', skipConfirm: true }).catch(() => {});
  await seedDb.close?.();

  // 预写测试专用 config.json，保证 createApp / mcp-server-stdio 子进程的 manager.init() 挂载同一个 SQLite 库
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    providers: [{
      id: 'b5_sqlite', name: '批次5测试库', kind: 'builtin', type: 'sqlite', dialect: 'sqlite',
      mode: 'readwrite', // 故意设为可写模式：证明 MCP 门面与子代理即便面对 RW 数据源也绝对只读
      config: { database: DB_FILE },
      options: { maxRows: 200 },
    }],
    llm: { mode: 'demo' },
  }, null, 2));
  await runTests().catch((e) => { console.error(e); process.exit(1); });
})();

async function runTests() {
  const { ProviderManager } = require('../ai-agent-core/registry/provider-manager');
  const { pipeline } = require('../ai-agent-core/registry/guard-pipeline');
  const { PROTOCOL_SCHEMA, ThreadEventNormalizer, validateEvent } = require('../ai-agent-core/core/thread-protocol');
  const { EventBus } = require('../ai-agent-core/api/events');
  const { runSubagent, wrapReadonlyFacade } = require('../ai-agent-core/core/subagent');
  const { createReadonlyMcpServer } = require('../ai-agent-core/api/mcp-server');
  const { buildHubRoutes } = require('../ai-agent-core/api/hub-routes');
  const { runAgentTurn } = require('../ai-agent-core/core/agent-loop');
  const sessionsMod = require('../ai-agent-core/core/session');
  const express = require('express');

  let passed = 0;
  async function t(name, fn) {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  }

  // 真实连接一个可写 SQLite facade，用于证明子代理与 MCP 门面的只读强制性
  const writeFacadeProvider = sqliteLib.create({
    id: 'b5_sqlite', name: '批次5测试库', dialect: 'sqlite',
    connection: { database: DB_FILE }, mode: 'readwrite', options: { maxRows: 200 },
  });
  const writeFacade = {
    id: 'b5_sqlite', name: '批次5测试库', dialect: 'sqlite', mode: 'readwrite',
    capabilities: { maxRows: 200 },
    tools: () => writeFacadeProvider.toolDefs(),
    schema: (opts) => writeFacadeProvider.schema(opts || {}),
    explain: (sql) => writeFacadeProvider.explain({ sql }),
    execute: (params) => writeFacadeProvider.execute(params),
  };
  const countItems = async () => {
    const r = await writeFacadeProvider.execute({ sql: 'SELECT COUNT(*) AS c FROM items', kind: 'query', mode: 'readonly' });
    return Number(r.rows[0].c ?? r.rows[0].C);
  };

  // ============ 1. 双向 stdio 反向请求 ============
  await t('双向 stdio：子进程主动调 host.ping / host.listProviders / host.ui 立即回包，未注册方法回 UNKNOWN_METHOD', async () => {
    const pm = new ProviderManager();
    const entry = await pm.attach({
      id: 'rev1', name: '反向源', kind: 'stdio', dialect: 'sqlite', mode: 'readonly',
      config: { cmd: process.execPath, args: [path.join(ROOT, 'scripts', 'fixtures', 'stdio-reverse-provider.js'), DB_FILE] },
    }, { persist: false, register: false });
    assert.equal(entry.status, 'online', entry.error || 'stdio 子进程应在线');
    try {
      const ping = await entry.binding.request('test.askHost', { hostMethod: 'host.ping' });
      assert.equal(ping.hostReply.pong, true);
      assert.equal(ping.hostReply.providerId, 'rev1');

      const lp = await entry.binding.request('test.askHost', { hostMethod: 'host.listProviders' });
      assert.ok(lp.hostReply.providers.some((p) => p.id === 'rev1'));
      assert.ok(!JSON.stringify(lp).includes('database'), '反向 host.listProviders 绝不泄露连接凭据');

      const eventsSeen = [];
      pm.onEvent((e) => eventsSeen.push(e));
      const ui = await entry.binding.request('test.askHost', { hostMethod: 'host.ui', params: { title: '提示', message: '来自子进程' } });
      assert.equal(ui.hostReply.delivered, true);
      assert.ok(eventsSeen.some((e) => e.event === 'provider_ui' && e.message === '来自子进程'));

      const unknown = await entry.binding.request('test.askHost', { hostMethod: 'evil.exec' });
      assert.ok(unknown.hostReply.__error, '未注册方法必须回 error 帧而非静默丢弃');
      assert.equal(unknown.hostReply.__error.code, 'UNKNOWN_METHOD');
    } finally {
      await entry.binding.close();
    }
  });

  await t('双向 stdio：host.confirm 挂起后经 HTTP 端点回复批准，以及超时自动拒绝', async () => {
    const pm = new ProviderManager();
    const entry = await pm.attach({
      id: 'rev2', name: '反向确认源', kind: 'stdio', dialect: 'sqlite', mode: 'readonly',
      config: { cmd: process.execPath, args: [path.join(ROOT, 'scripts', 'fixtures', 'stdio-reverse-provider.js'), DB_FILE] },
    }, { persist: false, register: false });
    assert.equal(entry.status, 'online');
    // 构造最小 HTTP 路由挂载 reverse-requests 端点（使用真实 hub-routes 或同路径，hub-routes 依赖单例 manager，故直接用 pm 挂载同契约处理函数验证 API 契约）
    const app = express();
    app.use(express.json());
    app.get('/api/reverse-requests', (req, res) => res.json({ items: pm.listReverseRequests(req.query.providerId || null) }));
    app.post('/api/providers/:id/reverse-requests/:requestId', (req, res) => {
      const ok = pm.replyReverseRequest(req.params.id, req.params.requestId, {
        approved: req.body?.approved === true || req.body?.decision === 'approve',
        reason: String(req.body?.reason || ''),
      });
      res.status(ok ? 200 : 404).json({ ok });
    });
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = srv.address().port;
    try {
      // 挂起 1：外部通过 GET 查到 pending 列表并 POST 批准
      const childAsk = entry.binding.request('test.askHost', {
        hostMethod: 'host.confirm', params: { title: '允许导出?', message: '子进程请求确认', timeoutMs: 5000 },
      });
      await new Promise((r) => setTimeout(r, 150));
      const listRes = await (await fetch(`http://127.0.0.1:${port}/api/reverse-requests?providerId=rev2`)).json();
      assert.equal(listRes.items.length, 1);
      const reqId = listRes.items[0].requestId;
      const rep = await fetch(`http://127.0.0.1:${port}/api/providers/rev2/reverse-requests/${reqId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
      });
      assert.equal(rep.status, 200);
      const approved = await childAsk;
      assert.equal(approved.hostReply.approved, true);

      // 挂起 2：无人回复，150ms 超时后自动拒绝（安全默认）
      const timedOut = await entry.binding.request('test.askHost', {
        hostMethod: 'host.confirm', params: { title: '无人值守', timeoutMs: 150 },
      });
      assert.equal(timedOut.hostReply.approved, false);
      assert.equal(timedOut.hostReply.timeout, true);
      assert.equal(pm.listReverseRequests('rev2').length, 0, '超时后挂起项必须清理');
    } finally {
      srv.close();
      await entry.binding.close();
    }
  });

  // ============ 2. Codex 风格 Thread / Turn / Item 事件规范化 ============
  await t('Thread/Turn/Item 协议：Schema 导出、运行时校验拦截非法帧、item 生命周期配对与 turn 收尾唯一', () => {
    assert.ok(PROTOCOL_SCHEMA.$defs.Thread && PROTOCOL_SCHEMA.$defs.Turn && PROTOCOL_SCHEMA.$defs.Item);
    assert.equal(validateEvent({ jsonrpc: '2.0', method: 'bogus/method', params: {} }).valid, false);
    assert.equal(validateEvent({ jsonrpc: '2.0', method: 'item/delta', params: { threadId: 't', turnId: 'u', itemId: 'i', delta: 123 } }).valid, false);
    assert.equal(validateEvent({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 't', turnId: 'u', item: { id: 'i', type: 'not_a_type' } } }).valid, false);

    const emitted = [];
    const norm = new ThreadEventNormalizer({ threadId: 'th_1', turnId: 'turn_abc12345', emit: (f) => emitted.push(f) });
    norm.start('查一下 items 表');
    norm.onProgress({ phase: 'schema' });
    norm.onProgress({
      phase: 'execute',
      trace: [
        { type: 'route', title: 'fast 档', payload: 'maxSteps=8' },
        { type: 'tool', title: '调用 run_sql', payload: 'SELECT * FROM items' },
        { type: 'query', title: 'SELECT', payload: '2 行 · 12ms', rowCount: 2 },
        { type: 'tool', title: '调用 run_sql', payload: 'DELETE FROM items' },
        { type: 'blocked', title: '写操作拦截', payload: '只读模式禁止 DELETE' },
      ],
    });
    norm.finish({ status: 'done', answer: 'items 表共有 2 行。' });

    for (const f of emitted) {
      const v = validateEvent(f);
      assert.ok(v.valid, `帧校验失败 ${f.method}: ${v.errors.join(',')}`);
    }
    assert.equal(emitted[0].method, 'thread/started');
    assert.equal(emitted.filter((f) => f.method === 'turn/completed').length, 1);
    assert.equal(emitted.at(-1).method, 'turn/completed');

    const startedItems = emitted.filter((f) => f.method === 'item/started').map((f) => f.params.item.id);
    const completedItems = emitted.filter((f) => f.method === 'item/completed').map((f) => f.params.item.id);
    for (const id of startedItems) {
      assert.ok(completedItems.includes(id), `item ${id} started 后未收到 completed`);
    }
    assert.equal(new Set(completedItems).size, completedItems.length, '每个 itemId 只能 completed 一次');
    assert.ok(emitted.some((f) => f.method === 'item/completed' && f.params.item.type === 'commandExecution'));
  });

  await t('EventBus：seq 单调、Last-Event-ID SSE 重连补发遗漏事件、缓冲缺口发 replay_gap', async () => {
    const bus = new EventBus({ bufferSize: 100 });
    for (let i = 0; i < 5; i++) bus.publish('ch1', { type: 'progress', idx: i });
    assert.deepEqual(bus.replaySince('ch1', 3).events.map((e) => e.idx), [3, 4]);

    const app = express();
    app.get('/sse/:channel', (req, res) => {
      const lastId = req.headers['last-event-id'] ?? req.query.lastEventId ?? null;
      bus.stream(res, req.params.channel, { lastEventId: lastId });
    });
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = srv.address().port;
    try {
      // 正常补发：lastEventId=3 → 先补 idx 3、4，再实时收 idx 5
      const text1 = await new Promise((resolve, reject) => {
        const req = require('node:http').get({ host: '127.0.0.1', port, path: '/sse/ch1', headers: { 'Last-Event-ID': '3' } }, (res) => {
          let buf = '';
          res.on('data', (d) => {
            buf += d.toString();
            if (buf.includes('实时新消息')) {
              req.destroy();
              resolve(buf);
            }
          });
        });
        req.on('error', reject);
        setTimeout(() => { bus.publish('ch1', { type: 'progress', text: '实时新消息' }); }, 60);
        setTimeout(() => reject(new Error('SSE 读取超时')), 2000);
      });
      assert.ok(text1.includes('"idx":3') && text1.includes('"idx":4') && text1.includes('实时新消息'), text1.slice(0, 400));
      assert.ok(text1.includes('id: 4\n'), 'SSE 帧必须带 id: <seq> 行供浏览器 Last-Event-ID 使用');

      // 缺口：极小缓冲总线下发早于起点的游标 → replay_gap
      const tiny = new EventBus({ bufferSize: 100 });
      for (let i = 0; i < 110; i++) tiny.publish('c2', { type: 'progress', i });
      assert.equal(tiny.replaySince('c2', 1).gap, true);
    } finally {
      srv.close();
      srv.closeAllConnections?.();
    }
  });

  // ============ 3. 子代理独立上下文只读分析 ============
  await t('子代理：独立上下文 + 强制只读（SELECT 成功，DELETE/INSERT/SET 被拒且数据库零变更，工具表无 run_subagent）', async () => {
    const before = await countItems();
    let step = 0;
    let sawTools = null;
    const chatImpl = async (_cfg, messages, opts) => {
      sawTools = opts.tools.map((t) => t.function.name);
      step++;
      if (step === 1) {
        const sqlName = sawTools.find((n) => n === 'run_sql' || n.startsWith('run_sql')) || 'run_sql';
        return {
          content: '',
          toolCalls: [
            { id: 'c_sel', name: sqlName, arguments: JSON.stringify({ sql: 'SELECT name, qty FROM items ORDER BY id' }) },
            { id: 'c_del', name: sqlName, arguments: JSON.stringify({ sql: "DELETE FROM items WHERE id = 1" }) },
            { id: 'c_set', name: sqlName, arguments: JSON.stringify({ sql: 'SET search_path TO public' }) },
          ],
        };
      }
      // 验证子代理历史里的工具返回：查询成功、写与 SET 均被拒绝
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      assert.ok(toolMsgs.some((m) => String(m.content).includes('alpha')), `SELECT 应在子代理中成功: ${JSON.stringify(toolMsgs)}`);
      assert.ok(toolMsgs.filter((m) => !String(m.content).includes('alpha')).every((m) => /denied|拒绝|禁止|只读|READONLY/i.test(String(m.content))), `写与 SET 必须全部拒绝: ${JSON.stringify(toolMsgs)}`);
      return { content: '子代理结论：items 表有 alpha(10) 和 beta(20) 两条记录，未做任何修改。', toolCalls: [] };
    };

    const res = await runSubagent({ task: '统计 items 商品', providers: [writeFacade], chatImpl, maxSteps: 5 });
    assert.equal(res.status, 'done', JSON.stringify(res));
    assert.ok(res.summary.includes('alpha'));
    assert.ok(!('history' in res), '子代理返回值绝不包含完整内部对话 history（只回传摘要）');
    assert.ok(!sawTools.includes('run_subagent'), '子代理内部工具清单禁止包含 run_subagent（防无限套娃）');
    assert.equal(await countItems(), before, '子代理执行后数据库行数必须完全不变');
    // 包装 facade 自身 execute 直接写同样被拒
    const wrapped = wrapReadonlyFacade(writeFacade);
    await assert.rejects(() => wrapped.execute({ sql: "INSERT INTO items (name, qty) VALUES ('evil', 1)" }), /拒绝|只读/);
  });

  // ============ 4. 只读 MCP Server 门面 ============
  // 用一个轻量 mock manager 指向真实 writeFacade + 真实 pipeline，先做单测级协议验证
  const mockManager = {
    list: () => [{ id: 'b5_sqlite', name: '批次5测试库', dialect: 'sqlite', kind: 'builtin', status: 'online', mode: 'readwrite' }],
    facades: () => [writeFacade],
  };

  await t('只读 MCP 门面（协议单测）：initialize / tools/list / resources/* / SELECT 放行 / 一切写与会话 SQL 硬拒绝', async () => {
    const mcp = createReadonlyMcpServer({ manager: mockManager });
    const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.ok(init.result.capabilities.tools);
    assert.equal(await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

    const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ['ask_agent', 'describe_schema', 'list_data_sources', 'query_database']);
    assert.ok(!names.some((n) => /write|execute_ddl|confirm|insert|update|delete|drop/i.test(n)));

    const before = await countItems();
    // 纯查询放行
    const qOk = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'query_database', arguments: { sql: 'SELECT id, qty FROM items ORDER BY id', providerId: 'b5_sqlite' } } });
    assert.ok(!qOk.result.isError, JSON.stringify(qOk));
    assert.equal(qOk.result.structuredContent.rowCount, 2);

    // 所有非 query 类型（含 SET 会话语句、PRAGMA 写、多语句尾巴写）全部硬拒绝，且 SQLite 数据零变化
    const forbidden = [
      "INSERT INTO items (name, qty) VALUES ('hack', 99)",
      'UPDATE items SET qty = 0',
      'DELETE FROM items',
      'DROP TABLE items',
      'TRUNCATE TABLE items',
      'ALTER TABLE items ADD COLUMN evil TEXT',
      'SET TRANSACTION READ WRITE',
      'SET search_path TO public',
      'SELECT 1; DELETE FROM items',
      'PRAGMA writable_schema = ON',
      'GRANT ALL ON items TO public',
      'VACUUM',
    ];
    for (const sql of forbidden) {
      const r = await mcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'query_database', arguments: { sql, providerId: 'b5_sqlite' } } });
      assert.equal(r.result.isError, true, `SQL 不应被允许：${sql} -> ${JSON.stringify(r)}`);
    }
    assert.equal(await countItems(), before, '所有拒绝后 SQLite 数据行数必须完全不变');

    // resources/list & resources/read & schema
    const rl = await mcp.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    assert.ok(rl.result.resources.some((r) => r.uri === 'schema://b5_sqlite'));
    const rr = await mcp.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'schema://b5_sqlite' } });
    assert.ok(rr.result.contents[0].text.includes('items'));
    const ds = await mcp.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'describe_schema', arguments: { providerId: 'b5_sqlite' } } });
    assert.ok(JSON.stringify(ds.result).includes('items'));

    // 未知方法 -32601 与非法 JSON -32700
    const nf = await mcp.handleMessage({ jsonrpc: '2.0', id: 7, method: 'admin/shutdown' });
    assert.equal(nf.error.code, -32601);
    assert.equal((await mcp.handleRaw('{broken')).error.code, -32700);

    // ask_agent 强制只读 facade：传给 runTurnImpl 的 provider 也是只读拦截器
    let sawReadonlyMode = false;
    const mcp2 = createReadonlyMcpServer({
      manager: mockManager,
      runTurnImpl: async ({ providers }) => {
        sawReadonlyMode = providers[0].mode === 'readonly';
        await assert.rejects(() => providers[0].execute({ sql: 'DELETE FROM items' }), /拒绝|只读/);
        return { status: 'done', answer: '只读分析结论 ok', trace: [] };
      },
    });
    const ask = await mcp2.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'ask_agent', arguments: { question: '有多少商品?' } } });
    assert.equal(sawReadonlyMode, true);
    assert.ok(ask.result.structuredContent.answer.includes('只读分析结论'));
    assert.equal(await countItems(), before);

    // Bearer token 校验
    const secured = createReadonlyMcpServer({ manager: mockManager, token: 's3cret' });
    assert.equal(secured.checkHttpAuth({ authorization: 'Bearer wrong' }), false);
    assert.equal(secured.checkHttpAuth({ authorization: 'Bearer s3cret' }), true);
  });

  await t('端到端挂载：主服务 POST /mcp HTTP 与独立 stdio 子进程（mcp-server-stdio.js）真实互通且只读', async () => {
    // 主服务 createApp() 读取 AI_DB_AGENT_DATA_DIR/config.json（前置已写入 b5_sqlite）
    const { createApp } = require('../ai-agent-core/server');
    const { app, manager: appManager } = await createApp();
    assert.ok(appManager.list().some((p) => p.id === 'b5_sqlite' && p.status === 'online'), '主服务应挂载测试数据源 b5_sqlite');
    const httpSrv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const httpPort = httpSrv.address().port;

    // stdio MCP 子进程客户端封装
    const child = spawn(process.execPath, [path.join(ROOT, 'ai-agent-core', 'mcp-server-stdio.js')], {
      cwd: ROOT,
      env: { ...process.env, AI_DB_AGENT_DATA_DIR: DATA_DIR },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    const pending = new Map();
    let idSeq = 0;
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line); // 若有非 JSON 文本写到 stdout 会直接在这里抛错，严格验证 stdout 纯净
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });
    function stdioRpc(method, params = {}) {
      const id = ++idSeq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`stdio MCP 超时: ${method}`)), 15000);
        pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    }

    try {
      // 1. HTTP /mcp 验证
      const postMcp = async (body) => {
        const r = await fetch(`http://127.0.0.1:${httpPort}/mcp`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        return { status: r.status, body: r.status === 202 ? null : await r.json() };
      };
      const hInit = await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(hInit.body.result.serverInfo.name, 'ai-db-agent-readonly-mcp');
      const hNotify = await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(hNotify.status, 202);
      const hSelect = await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'query_database', arguments: { sql: 'SELECT COUNT(*) AS total FROM items' } } });
      assert.equal(Number(hSelect.body.result.structuredContent.rows[0].total), 2, JSON.stringify(hSelect.body));
      const hDel = await postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'query_database', arguments: { sql: 'DELETE FROM items' } } });
      assert.equal(hDel.body.result.isError, true);

      // 2. stdio 子进程验证（真实进程挂载，供 Claude Desktop 等使用）
      const sInit = await stdioRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      assert.equal(sInit.result.protocolVersion, '2024-11-05');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const sList = await stdioRpc('tools/list');
      assert.equal(sList.result.tools.length, 4);
      const sSelect = await stdioRpc('tools/call', { name: 'query_database', arguments: { sql: 'SELECT name FROM items WHERE id = 1' } });
      assert.equal(sSelect.result.structuredContent.rows[0].name, 'alpha');
      const sWrite = await stdioRpc('tools/call', { name: 'query_database', arguments: { sql: "UPDATE items SET qty = 999" } });
      assert.equal(sWrite.result.isError, true);
      const finalCount = await writeFacadeProvider.execute({ sql: 'SELECT qty FROM items WHERE id = 1', kind: 'query' });
      assert.equal(Number(finalCount.rows[0].qty), 10, 'MCP stdio 写尝试后原数据必须保持 10 不变');

      // 3. /api/protocol/schema 契约端点可用
      const schemaRes = await fetch(`http://127.0.0.1:${httpPort}/api/protocol/schema`);
      const schemaBody = await schemaRes.json();
      assert.equal(schemaBody.$defs.Item.properties.type.enum.includes('commandExecution'), true);
    } finally {
      child.stdin.end();
      child.kill();
      httpSrv.close();
      httpSrv.closeAllConnections?.();
      await appManager.shutdown?.();
      await writeFacadeProvider.close?.();
    }
  });

  console.log(`\n批次 5 契约测试全部通过（${passed} 项）`);
  // 给子进程退出和 SQLite 句柄释放留一拍，避免 Windows 文件锁
  setTimeout(() => process.exit(0), 200);
}
