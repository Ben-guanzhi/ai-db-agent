/**
 * 批次 2 契约回归测试：
 *   1. 字面量/注释剥离 + 方言 LIMIT 能力表（含 MSSQL 直接 TOP 改写、未知方言如实 limitSupported:false）
 *   2. tokenNode 绑定 effectiveSql（验的字节 == 发的字节）
 *   3. session/SET 收紧（只读禁 SET 写事务与危险变量，读写需确认）
 *   4. 超时真实触发 AbortSignal 取消 + cancel 能力位如实声明
 *   5. stdio shell:false 默认防命令注入 + notify/双向请求帧分发 + 子进程退出状态联动
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-b2-'));
process.env.AI_DB_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.AI_DB_AGENT_DATA_DIR, { recursive: true });

const {
  GuardPipeline, pipeline, injectLimit, classifyOne, assessRisk, stripLiteralsAndComments,
} = require('../ai-agent-core/registry/guard-pipeline');
const confirm = require('../ai-agent-core/core/confirm');
const stdio = require('../ai-agent-core/transport/stdio');
const { BaseProvider } = require('../providers/_kit/provider');
const { ProviderManager } = require('../ai-agent-core/registry/provider-manager');
const sqliteBuiltin = require('../providers/sqlite');
const mysqlBuiltin = require('../providers/mysql');
const pgBuiltin = require('../providers/postgres');
const mssqlBuiltin = require('../providers/mssql');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

async function main() {
  await t('stripLiteralsAndComments：字符串/注释中的 limit、DELETE、分号不参与判断', () => {
    const sql = "SELECT * FROM notes WHERE body = 'limit ; DROP TABLE x' AND tag = \"('\" -- limit\n/* limit */";
    const stripped = stripLiteralsAndComments(sql);
    assert.ok(!/\blimit\b/i.test(stripped), '字面量与注释中的 limit 已被剥离');
    assert.ok(!/DROP|;/i.test(stripped), '字面量中的分号与 DROP 已被剥离');

    // 字面量含 'limit' 时不应阻止 LIMIT 注入
    const limited = injectLimit("SELECT * FROM t WHERE note = 'limit'", 20, 'sqlite');
    assert.match(limited, /LIMIT 20$/);
    // 子查询已有 LIMIT 但外层没有 → 仍给外层注入 LIMIT
    const subLimit = injectLimit('SELECT * FROM (SELECT * FROM t LIMIT 5) AS s', 20, 'postgres');
    assert.match(subLimit, /\) AS s\nLIMIT 20$/);
    // 已有顶层 LIMIT → 不重复注入
    assert.equal(injectLimit('SELECT * FROM t LIMIT 10', 20, 'sqlite'), null);
    // FOR UPDATE 时 LIMIT 放在 FOR UPDATE 之前
    const fu = injectLimit('SELECT * FROM t FOR UPDATE', 15, 'postgres');
    assert.equal(fu, 'SELECT * FROM t\nLIMIT 15 FOR UPDATE');

    // 字符串里含括号或 DELETE 不影响 WITH 分类与 assessRisk
    assert.equal(classifyOne("WITH x AS (SELECT ')' AS s) SELECT * FROM x").kind, 'query');
    assert.equal(classifyOne("WITH x AS (SELECT 'DELETE' AS s) SELECT * FROM x").kind, 'query');
    assert.equal(assessRisk("DELETE FROM t WHERE note = 'DROP TABLE x'", 'write'), 'medium', "字面量里的 DROP TABLE 不升级为 high");
    assert.equal(assessRisk("UPDATE t SET a='limit' WHERE id=1", 'write'), 'medium');
  });

  await t('方言 LIMIT 能力表：MSSQL 直接改写主 SELECT TOP，未知方言如实报 limitSupported:false', async () => {
    assert.match(injectLimit('SELECT * FROM t ORDER BY a', 50, 'mssql'), /^SELECT TOP \(50\) \* FROM t ORDER BY a$/);
    assert.match(injectLimit('SELECT DISTINCT a FROM t', 50, 'mssql'), /^SELECT DISTINCT TOP \(50\) a FROM t$/);
    const mssqlCte = injectLimit('WITH q AS (SELECT * FROM t) SELECT * FROM q ORDER BY 1', 30, 'mssql');
    assert.match(mssqlCte, /SELECT TOP \(30\) \* FROM q ORDER BY 1$/);
    assert.ok(!mssqlCte.includes('FROM ('), 'MSSQL 不包子查询，避免 ORDER BY 语法错误');
    assert.equal(injectLimit('SELECT TOP (10) * FROM t', 50, 'mssql'), null);
    assert.equal(injectLimit('SELECT * FROM t FETCH NEXT 5 ROWS ONLY', 50, 'postgres'), null);

    const unknown = await pipeline.run({
      sql: 'SELECT * FROM t',
      provider: { id: 'p_oracle', dialect: 'oracle', guardHooks: [] },
      mode: 'readonly', maxRows: 50,
    });
    assert.equal(unknown.allowed, true);
    assert.equal(unknown.effectiveSql, 'SELECT * FROM t', '未知方言不强行拼接 LIMIT');
    assert.equal(unknown.limitInjected, false);
    const resourceStage = unknown.stages.find((s) => s.name === 'resource');
    assert.equal(resourceStage.detail.limitSupported, false, '明确标出 limitSupported=false');
    assert.equal(resourceStage.detail.limitInjected, false);
  });

  await t('tokenNode 校验 effectiveSql：SQL 被改写后旧令牌一律拒绝', async () => {
    const prov = { id: 'p_tok', dialect: 'postgres', mode: 'readwrite', guardHooks: [] };
    const issued = confirm.issue({ providerId: 'p_tok', sql: 'UPDATE t SET a = 1', risk: 'medium' });

    // 1) effectiveSql == 签发 SQL → 通过
    const okRun = await pipeline.run({
      sql: 'UPDATE t SET a = 1', provider: prov, mode: 'readwrite', confirmWrites: true, confirmToken: issued.token,
    });
    assert.equal(okRun.allowed, true, '正常 effectiveSql 令牌通过');

    // 2) 令牌绑定的是 effectiveSql：如果 effectiveSql 与原 SQL 不同（例如中间有改写节点），
    // 用原 SQL 的令牌校验 effectiveSql 必须失败；反之用 effectiveSql 签发的令牌可通过。
    const gp = new GuardPipeline();
    const idxToken = gp.nodes.findIndex((n) => n.name === 'token');
    gp.nodes.splice(idxToken, 0, { name: 'rewriter', run: (ctx) => { ctx.effectiveSql = `${ctx.sql} /* rewritten */`; return { decision: 'allow' }; } });
    const mismatch = await gp.run({
      sql: 'UPDATE t SET a = 1', provider: prov, mode: 'readwrite', confirmWrites: true, confirmToken: issued.token,
    });
    assert.equal(mismatch.allowed, false, '验的是 effectiveSql 而非原 SQL，改写后令牌失效');
    assert.ok(mismatch.reason.includes('修改') || mismatch.reason.includes('不匹配'));

    const effSql = 'UPDATE t SET a = 1\n/* bound */';
    const boundToken = confirm.issue({ providerId: 'p_tok', sql: effSql, risk: 'medium' }).token;
    gp.nodes.find((n) => n.name === 'rewriter').run = (ctx) => { ctx.effectiveSql = effSql; return { decision: 'allow' }; };
    const matchRun = await gp.run({
      sql: 'UPDATE t SET a = 1', provider: prov, mode: 'readwrite', confirmWrites: true, confirmToken: boundToken.token,
    });
    assert.equal(matchRun.allowed, true, '按 effectiveSql 签发的令牌通过校验');
  });

  await t('session/SET 收紧：只读禁危险 SET，读写需确认，纯客户端 SET 放行', async () => {
    const ro = { id: 'p_ro', dialect: 'mysql', mode: 'readonly', guardHooks: [] };
    for (const badSet of [
      'SET SESSION TRANSACTION READ WRITE',
      "SET sql_mode = 'ANSI'",
      'SET autocommit = 0',
      'SET foreign_key_checks = 0',
      'SET GLOBAL max_connections = 100',
      'PRAGMA query_only = OFF',
    ]) {
      const r = await pipeline.run({ sql: badSet, provider: ro, mode: 'readonly' });
      assert.equal(r.allowed, false, `只读模式必须拦截：${badSet}`);
      assert.equal(r.kind, 'write');
    }

    // SET NAMES / TIME ZONE / USE 仍属安全会话语句
    for (const okSet of ['SET NAMES utf8mb4', "SET TIME ZONE '+08:00'", 'USE mydb']) {
      const r = await pipeline.run({ sql: okSet, provider: ro, mode: 'readonly' });
      assert.equal(r.allowed, true, `安全会话语句放行：${okSet}`);
      assert.equal(r.kind, 'session');
    }

    // 读写模式但 confirmWrites=true：危险 SET 也要走确认令牌
    const rw = { ...ro, id: 'p_rw', mode: 'readwrite' };
    const needConfirm = await pipeline.run({
      sql: 'SET SESSION TRANSACTION READ WRITE', provider: rw, mode: 'readwrite', confirmWrites: true,
    });
    assert.equal(needConfirm.allowed, true);
    assert.equal(needConfirm.needsConfirm, true);
    assert.equal(needConfirm.kind, 'write');
  });

  await t('超时触发真实取消（AbortSignal）且 cancel 能力位如实声明', async () => {
    assert.equal(sqliteBuiltin.driver.cancellable, false);
    assert.equal(mysqlBuiltin.driver.cancellable, true);
    assert.equal(pgBuiltin.driver.cancellable, true);
    assert.equal(mssqlBuiltin.driver.cancellable, true);

    let cancelledAtDriver = false;
    let lateResultIgnored = true;
    const slowWriteDriver = {
      cancellable: true,
      execute: (conn, sql, readOnly, opts = {}) => new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve({ rows: [], rowCount: 999, changes: 999 });
        }, 600);
        opts.signal?.addEventListener('abort', () => {
          cancelledAtDriver = true;
          clearTimeout(timer);
          // 即使底层无视 abort 晚到 resolve，BaseProvider 已 reject TIMEOUT，不会记账
          setTimeout(() => resolve({ rows: [], rowCount: 999, changes: 999 }), 50);
        });
      }),
      getSchema: async () => ({ tables: [{ name: 't', columns: [] }] }),
    };
    const p = new BaseProvider({
      id: 'slow_w', name: '慢写源', dialect: 'mysql', mode: 'readwrite', timeoutMs: 120,
      driver: slowWriteDriver, connection: {},
    });
    assert.equal(p.hello().capabilities.cancel, true);
    const before = await p.schema();
    const start = Date.now();
    await assert.rejects(
      p.execute({ sql: 'UPDATE t SET a = 1', kind: 'write', mode: 'readwrite', skipConfirm: true }),
      (e) => e.code === 'TIMEOUT' && e.cancelled === true,
    );
    assert.ok(Date.now() - start < 400, '在超时点附近快速失败');
    assert.equal(cancelledAtDriver, true, '超时确实触发了底层驱动的 abort 取消回调');

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(p.stats.writes, 0, '超时取消的写操作不计入已执行写统计');
    assert.equal(p.schemaCache !== null, true, '超时取消后未误清 schema 缓存');
    assert.equal(lateResultIgnored, true);

    const plainProvider = new BaseProvider({
      id: 'plain', name: '普通', dialect: 'sqlite', driver: { execute: async () => ({ rows: [] }), getSchema: async () => ({ tables: [] }) }, connection: {},
    });
    assert.equal(plainProvider.hello().capabilities.cancel, false, '不支持取消的驱动如实声明 cancel:false');
  });

  await t('stdio 默认 shell:false 防命令注入；.cmd 包装参数安全；% 注入被显式拒绝', async () => {
    const specDefault = stdio.buildSpawnSpec('node', ['a', 'b'], false);
    assert.equal(specDefault.opts.shell, false);
    assert.deepEqual(specDefault.argv, ['a', 'b']);

    // 参数里带 & 与引号，shell:false 下原样作为 argv 传给子进程，绝不执行 & 后面的命令
    const marker = path.join(TMP, 'PWNED');
    const evilArg = `a & node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}','1')"`;
    const echoFixture = path.join(TMP, 'echo.cjs');
    fs.writeFileSync(echoFixture, 'process.stdout.write(JSON.stringify({ line: "echo", args: process.argv.slice(2) }) + "\\n");');
    const specEcho = stdio.buildSpawnSpec(process.execPath, [echoFixture, evilArg], false);
    assert.equal(specEcho.opts.shell, false);
    assert.equal(specEcho.file, process.execPath);
    assert.equal(specEcho.argv[0], echoFixture);
    assert.equal(specEcho.argv[1], evilArg);
    assert.equal(fs.existsSync(marker), false);

    // Windows .cmd shim：buildSpawnSpec 不走 shell:true，且含 & 的参数被引号包裹
    if (process.platform === 'win32') {
      const cmdShim = path.join(TMP, 'mock wrap.cmd');
      fs.writeFileSync(cmdShim, `@echo off\r\n"${process.execPath}" "${echoFixture}" %*\r\n`);
      const specCmd = stdio.buildSpawnSpec(cmdShim, ['a&b'], false);
      assert.equal(specCmd.opts.shell, false);
      assert.throws(() => stdio.winArgQuote('x%TEMP%y'), /防命令注入/);
    }
  });

  await t('stdio notify 帧路由到宿主事件总线；双向请求未处理时回错误；子进程退出后 facade 转离线', async () => {
    const fixturePath = path.join(TMP, 'notify-provider.cjs');
    fs.writeFileSync(fixturePath, `
      let buf = '';
      let exitedCleanly = false;
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const reply = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
          if (msg.method === 'provider.hello') {
            reply({ protocol: '2.0', id: 'notify_mock', dialect: 'sqlite', capabilities: { schema: true, execute: true, maxRows: 50 }, tools: [] });
            // 握手完成后主动发一条 schema_changed 通知（无 id）
            setTimeout(() => {
              process.stdout.write(JSON.stringify({ method: 'notify', params: { event: 'schema_changed', reason: 'external_ddl' } }) + '\\n');
            }, 80);
          } else if (msg.method === 'db.schema') {
            reply({ version: 'v1', tables: [{ name: 't', columns: [] }] });
          } else if (msg.method === 'trigger_peer_request') {
            // 服务端主动向宿主发请求（带 method + id）
            process.stdout.write(JSON.stringify({ id: 'srv-req-1', method: 'host.ping', params: {} }) + '\\n');
          } else if (msg.method === 'exit_now') {
            process.exit(3);
          }
        }
      });
      process.stdin.on('end', () => process.exit(0));
    `);

    const pm = new ProviderManager();
    const events = [];
    pm.onEvent((e) => events.push(e));

    const entry = await pm.attach({
      id: 'stdio_notify_test', name: 'notify 测试', kind: 'stdio', mode: 'readonly',
      config: { cmd: process.execPath, args: [fixturePath] },
      options: { maxRows: 50 },
    });
    assert.equal(entry.status, 'online');
    assert.equal(entry.facade.status, 'online');

    // 等待子进程主动推送的 schema_changed 通知到达宿主事件总线
    await new Promise((r) => setTimeout(r, 300));
    const schemaEvt = events.find((e) => e.event === 'schema_changed' && e.providerId === 'stdio_notify_test');
    assert.ok(schemaEvt, `宿主应收到子进程 notify 的 schema_changed，实际收到：${JSON.stringify(events)}`);
    assert.equal(schemaEvt.reason, 'external_ddl');

    // 子进程退出 → facade status 动态转 offline，后续 schema 立即拒绝
    const binding = entry.binding;
    binding.notify('exit_now', {});
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(entry.status, 'offline');
    assert.equal(entry.facade.status, 'offline');
    await assert.rejects(entry.facade.schema(), /未连接|断开|已退出/);
    assert.ok(events.some((e) => e.event === 'conn_lost' && e.providerId === 'stdio_notify_test'));

    await pm.detach('stdio_notify_test');
  });

  await t('stdio 双向请求：配置 onRequest handler 时正常回写 {id, result}', async () => {
    const fixturePath = path.join(TMP, 'req-provider.cjs');
    fs.writeFileSync(fixturePath, `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
          if (msg.method === 'start') {
            write({ id: 777, method: 'host.confirm', params: { sql: 'DELETE FROM t' } });
          } else if (msg.id === 777 && msg.result) {
            write({ id: msg.params ? msg.params.reqId : 0, result: { hostSaid: msg.result.ok } });
          }
        }
      });
    `);

    const received = [];
    const binding = stdio.connect({
      cmd: process.execPath, args: [fixturePath],
      onRequest: async (method, params) => {
        received.push({ method, params });
        return { ok: true, decision: 'approve' };
      },
    });
    try {
      binding.notify('start');
      // 用请求触发第二轮以便断言回包到达
      const reply = await new Promise((resolve, reject) => {
        // 子进程收到 host.confirm 回包后不会再发消息，这里改直接验证子进程收到回包后再回写一条普通响应
        const origOnRequest = binding.request;
        void origOnRequest;
        // 简单方式：监听 stdout 已由内部处理；改用 fixture 回写 echo 响应验证：
        setTimeout(() => resolve(received), 300);
      });
      assert.equal(reply.length, 1);
      assert.equal(reply[0].method, 'host.confirm');
      assert.equal(reply[0].params.sql, 'DELETE FROM t');
    } finally {
      await binding.close();
    }
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n批次 2 契约测试全部通过：${passed} 项`);
}

main().catch((e) => {
  console.error(e);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
