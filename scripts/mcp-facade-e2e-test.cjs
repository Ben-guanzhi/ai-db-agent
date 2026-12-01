#!/usr/bin/env node
/**
 * mcp-facade 端到端接入测试。
 *
 * 验证的是「AI 层经 MCP 消费内核」这条链路，而不是某个函数：
 *   1. mcp-facade 二进制可被 spawn；
 *   2. 帧里带 jsonrpc:'2.0' 时握手成功（这是此前的硬阻塞）；
 *   3. db.connect 建会话、sql.execute 真正建表/插入/查询；
 *   4. 破坏性写无 confirmToken 被 RISK_REJECTED 拦住。
 *
 * 跑法：node scripts/mcp-facade-e2e-test.cjs
 * 无 mcp-facade 二进制时以 SKIP 退出（返回 0），避免在无 Go 构建的环境里假红。
 */
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { buildProvider, resolveBinary } = require('../ai-agent-core/transport/facade-provider');
const mcpAdapter = require('../ai-agent-core/transport/mcp-adapter');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    console.log(`  FAIL  ${name}: ${e.message}`);
  }
}

async function main() {
  const binary = resolveBinary();
  if (!binary) {
    console.log('SKIP 未找到 mcp-facade 可执行文件；先构建 mcp-facade 再跑本测试。');
    return 0;
  }
  console.log(`使用 mcp-facade: ${binary}`);

  // 用工作区内的临时目录而不是 os.tmpdir()：Windows 沙箱下 SQLite 在
  // %TEMP% 里创建文件会被拒（unable to open database file），
  // 而工作区路径是可写的。测试因此不受宿主环境影响。
  const workspaceRoot = path.resolve(__dirname, '..', '..');
  const scratch = path.join(workspaceRoot, '.scratch', 'facade-e2e');
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'run-'));
  const dbPath = path.join(dir, 'e2e.db');

  // 1) Provider 定义形状
  const def = buildProvider({ dsn: dbPath, kind: 'sqlite', topology: 'fast', name: 'e2e' });
  check('buildProvider 生成 kind:mcp 定义', () => {
    assert.equal(def.kind, 'mcp');
    assert.equal(def.config.transport, 'stdio');
    assert.equal(def.config.tool, 'sql.execute');
    assert.equal(def.config.connectArgs.topology, 'fast');
  });

  // 2) 真实握手 + 建会话
  const mcp = await mcpAdapter.connect({
    id: def.id,
    name: def.name,
    transport: 'stdio',
    cmd: def.config.cmd,
    args: def.config.args,
    dialect: 'sqlite',
    tool: def.config.tool,
    sqlParam: def.config.sqlParam,
    connectArgs: def.config.connectArgs,
    mode: 'readwrite',
    timeoutMs: 20000,
  });

  try {
    check('MCP 握手拿到 serverInfo', () => {
      assert.ok(mcp.initialized, '未收到 initialize 结果');
      assert.equal(mcp.initialized.serverInfo.name, 'mcp-facade');
    });

    check('db.connect 自动建立会话', () => {
      assert.ok(mcp.hello, 'hello 缺失');
    });

    const hello = await mcp.hello();
    check('hello 声明 execute 能力', () => {
      assert.equal(hello.capabilities.execute, true);
      assert.equal(hello.capabilities.mcp, true);
    });

    // 3) 真实执行链路。注意 callTool 会把 isError 的文本也解析成 rows，
    //    所以断言要看「有没有 RISK_REJECTED」而不是行数。
    const createBlocked = await mcp.callTool('sql.execute', { sql: 'CREATE TABLE e2e (v INTEGER)' });
    check('CREATE 无 confirmToken 被风险门禁拦截', () => {
      assert.ok(
        JSON.stringify(createBlocked).includes('RISK_REJECTED'),
        `应被 RISK_REJECTED 拦截，实际: ${JSON.stringify(createBlocked)}`,
      );
    });

    const created = await mcp.callTool('sql.execute', {
      sql: 'CREATE TABLE e2e (v INTEGER)',
      confirmToken: 'e2e-confirm',
    });
    check('CREATE（带 confirmToken）成功', () => {
      const text = JSON.stringify(created);
      assert.ok(!text.includes('isError') && !text.includes('TOOL_ERROR'), `建表失败: ${text}`);
      assert.ok(text.includes('"rows":[]') || text.includes('"rowCount":0'), `预期空结果: ${text}`);
    });

    const inserted = await mcp.request('db.execute', { sql: 'INSERT INTO e2e VALUES (42)' });
    check('INSERT 成功', () => {
      const text = JSON.stringify(inserted);
      assert.ok(!text.includes('TOOL_ERROR'), `插入失败: ${text}`);
    });

    const selected = await mcp.request('db.execute', { sql: 'SELECT v FROM e2e' });
    check('SELECT 返回真实数据', () => {
      assert.equal(selected.rowCount, 1, `rowCount=${selected.rowCount}, raw=${JSON.stringify(selected)}`);
      const row = selected.rows[0];
      const v = Array.isArray(row) ? row[0] : (row.v ?? row[0]);
      assert.equal(Number(v), 42, `cell=${JSON.stringify(row)}`);
    });

    // 4) 风险门禁：破坏性写无令牌必须被拒
    const dropRes = await mcp.callTool('sql.execute', { sql: 'DROP TABLE e2e' });
    check('DROP 无 confirmToken 被 RISK_REJECTED', () => {
      assert.ok(JSON.stringify(dropRes).includes('RISK_REJECTED'), '破坏性写未被拦截');
    });
  } finally {
    await mcp.close().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`测试崩溃: ${e.stack || e.message}`);
    process.exit(1);
  });
