/**
 * 批次 1 契约回归测试：守卫去重 / schema 内容哈希版本与强校验 / 协议握手与宿主兜底 / 依赖门禁。
 * 使用隔离临时目录（AI_DB_AGENT_DATA_DIR）与临时 stdio 子进程，不触碰真实 config.json。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-b1-'));
process.env.AI_DB_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.AI_DB_AGENT_DATA_DIR, { recursive: true });

const { BaseProvider } = require('../providers/_kit/provider');
const confirm = require('../ai-agent-core/core/confirm');
const { GuardPipeline } = require('../ai-agent-core/registry/guard-pipeline');
const { ProviderManager, assertSupportedProtocol } = require('../ai-agent-core/registry/provider-manager');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

async function main() {
  await t('guardHooks 去重：过 pipeline 后 execute 不重复跑，直调 execute 仍兜底执行', async () => {
    let calls = 0;
    const hook = () => { calls++; return { decision: 'allow' }; };
    const provider = new BaseProvider({
      id: 'p_dedup', name: '去重', dialect: 'sqlite', mode: 'readwrite', requireConfirm: false,
      connection: {},
      driver: { execute: async () => ({ rows: [{ ok: 1 }], rowCount: 1 }) },
    });
    provider.addGuardHook(hook, 'count');

    const localPipeline = new GuardPipeline();
    const storedHook = provider.guardHooks[0];
    localPipeline.addProviderHook('p_dedup', storedHook); // 同一引用既在 guardHooks 又挂 manager hook 也只执行一次
    const verdict = await localPipeline.run({
      sql: 'SELECT * FROM t', provider, mode: 'readwrite', confirmWrites: false,
    });
    assert.equal(verdict.allowed, true);
    assert.equal(calls, 1, 'pipeline 阶段同一函数引用只执行一次');

    await provider.execute({ sql: verdict.effectiveSql, kind: verdict.kind, mode: 'readwrite', checkedHooks: verdict.checkedHooks });
    assert.equal(calls, 1, '传回 checkedHooks 后 execute 不重复执行同一 hook');

    await provider.execute({ sql: 'SELECT * FROM t', kind: 'query', mode: 'readwrite' });
    assert.equal(calls, 2, '直接调用 execute（未经 pipeline）时领域守卫仍生效');

    // 远程 facade 走 JSON wire，checkedHooks 不应发给子进程，且不会导致远端重复跑（远端自持 guardHooks）
    // 内置 provider 上的 pipeline.providerHooks（非 provider.guardHooks 实例）也只由 pipeline 跑一遍。
    let managerHookCalls = 0;
    const extraHook = () => { managerHookCalls++; return { decision: 'allow' }; };
    localPipeline.addProviderHook('p_dedup', extraHook);
    const v2 = await localPipeline.run({ sql: 'SELECT 1', provider, mode: 'readwrite', confirmWrites: false });
    await provider.execute({ sql: 'SELECT 1', kind: 'query', checkedHooks: v2.checkedHooks });
    assert.equal(managerHookCalls, 1, 'manager 注入的 providerHooks 执行一次');
  });

  await t('领域守卫 confirm 决策在直调 execute 时也不会被当作放行', async () => {
    const provider = new BaseProvider({
      id: 'p_confirm', name: '确认守卫', dialect: 'sqlite', mode: 'readwrite', requireConfirm: false,
      connection: {},
      driver: { execute: async () => ({ rows: [], rowCount: 0 }) },
    });
    provider.addGuardHook(() => ({ decision: 'confirm', reason: '需要领域确认' }), 'needConfirm');
    await assert.rejects(
      provider.execute({ sql: 'DELETE FROM t', kind: 'write', mode: 'readwrite' }),
      (e) => e.code === 'GUARD_DENIED',
    );
  });

  await t('schema 版本为内容哈希：重启实例不变、键序无关、结构变化改变、304 跨实例正确', async () => {
    let tables = [
      { name: 'b_table', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'c2', type: 'TEXT' }] },
      { name: 'a_table', columns: [{ name: 'id', type: 'INTEGER' }] },
    ];
    const driver = { getSchema: async () => ({ tables: initialTables }), execute: async () => ({ rows: [] }) };
    const initialTables = tables.map((tb) => ({ ...tb }));
    const p1 = new BaseProvider({ id: 's1', name: 's1', dialect: 'sqlite', driver, connection: {} });
    const s1 = await p1.schema();
    assert.match(s1.version, /^v[0-9a-f]{16}$/);

    // 模拟进程重启：新建实例，同样内容（字段键插入顺序打乱）版本必须相同
    const reversedKeysTables = tables.map((tb) => ({ columns: [...tb.columns].map((c) => ({ type: c.type, name: c.name })), name: tb.name }));
    const p2 = new BaseProvider({
      id: 's1', name: 's1', dialect: 'sqlite',
      driver: { getSchema: async () => ({ tables: reversedKeysTables }) },
      connection: {},
    });
    const s304 = await p2.schema({ since: s1.version });
    assert.equal(s304.notModified, true, '重启后同 schema 用旧 since 仍命中 304');
    assert.equal(s304.version, s1.version);

    // 结构真变了：不能拿旧版本冒充
    tables = [...tables, { name: 'c_new', columns: [{ name: 'x', type: 'TEXT' }] }];
    const p3 = new BaseProvider({
      id: 's1', name: 's1', dialect: 'sqlite',
      driver: { getSchema: async () => ({ tables }) },
      connection: {},
    });
    const sChanged = await p3.schema({ since: s1.version });
    assert.equal(sChanged.notModified, undefined);
    assert.notEqual(sChanged.version, s1.version);
    assert.equal(sChanged.tables.length, 3);

    // 写后 invalidate：未重读前 schemaVersion 为 null（不拿旧 hash 冒充）
    p1.invalidateSchema('write');
    assert.equal(p1.meta().schemaVersion, null);
    const sReload = await p1.schema({ since: s1.version });
    assert.equal(sReload.notModified, true, 'invalidate 后重读未变结构仍回到同 hash');
  });

  await t('schema 强校验：tables 缺失/非数组/无表名一律报 SCHEMA_FAILED，且不覆盖已有好缓存', async () => {
    let bad = null;
    const provider = new BaseProvider({
      id: 's_bad', name: 'bad', dialect: 'sqlite',
      driver: {
        getSchema: async () => bad,
        execute: async () => ({ rows: [] }),
      },
      connection: {},
    });
    bad = { tables: [{ name: 't1', columns: [] }] };
    const good = await provider.schema();
    assert.equal(good.tables.length, 1);

    for (const payload of [{}, { tables: null }, { tables: 'oops' }, { tables: [{ columns: [] }] }]) {
      bad = payload;
      provider.invalidateSchema('test');
      await assert.rejects(provider.schema(), (e) => e.code === 'SCHEMA_FAILED');
    }
    // 显式 refreshSchema 失败时保留上一次有效 schemaCache
    bad = { tables: [{ name: 't1', columns: [] }] };
    await provider.refreshSchema();
    bad = {};
    await assert.rejects(provider.refreshSchema(), (e) => e.code === 'SCHEMA_FAILED');
    assert.equal(provider.schemaCache.tables[0].name, 't1');
    assert.equal(confirm.stats().active >= 0, true);
  });

  await t('assertSupportedProtocol 严格校验主版本 2.x', () => {
    assert.equal(assertSupportedProtocol({ protocol: '2.0' }), true);
    assert.equal(assertSupportedProtocol({ protocol: '2.10' }), true);
    for (const bad of [{ protocol: '3.0' }, { protocol: '1.0' }, {}, { protocol: 2 }, { protocol: 'mcp' }]) {
      assert.throws(() => assertSupportedProtocol(bad), (e) => e.code === 'PROTOCOL_VERSION_MISMATCH');
    }
  });

  await t('stdio 挂载契约：协议主版本不符拒绝上线并回收；远端 rows 超限被宿主截断；远端缺 tables 被拒', async () => {
    // 临时 stdio fixture：按环境/参数切换协议版本与返回内容
    const fixturePath = path.join(TMP, 'mock-stdio.cjs');
    fs.writeFileSync(fixturePath, `
      const mode = process.argv[2];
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
          const reply = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
          if (msg.method === 'provider.hello') {
            reply({
              protocol: mode === 'badver' ? '3.0' : mode === 'missingver' ? undefined : '2.0',
              id: 'mock', dialect: 'sqlite',
              capabilities: { schema: true, execute: true, maxRows: 500 },
              tools: [],
            });
          } else if (msg.method === 'db.execute') {
            reply({ rows: Array.from({ length: 50 }, (_, i) => ({ i })), rowCount: 50, fields: ['i'] });
          } else if (msg.method === 'db.schema') {
            reply(mode === 'badschema' ? { version: 'v1' } : { version: 'v1', tables: [{ name: 'ok', columns: [] }] });
          } else {
            reply({});
          }
        }
      });
      process.stdin.on('end', () => process.exit(0));
    `);

    const pm = new ProviderManager();
    const def = (id, mode) => ({
      id, name: id, kind: 'stdio', mode: 'readonly',
      config: { cmd: process.execPath, args: [fixturePath, mode] },
      options: { maxRows: 7 },
    });

    const badVer = await pm.attach(def('bad_ver', 'badver'));
    assert.equal(badVer.status, 'error');
    assert.match(badVer.error, /协议版本不兼容/);
    assert.equal(badVer.facade.status, 'offline');
    await assert.rejects(badVer.facade.schema(), /数据源未连接|协议版本不兼容/);
    await pm.detach('bad_ver');

    const missingVer = await pm.attach(def('miss_ver', 'missingver'));
    assert.equal(missingVer.status, 'error', '缺失 protocol 字段也不允许静默上线');
    await pm.detach('miss_ver');

    const good = await pm.attach(def('good_stdio', 'ok'));
    assert.equal(good.status, 'online');
    const rows = await good.facade.execute({ sql: 'SELECT * FROM t', kind: 'query' });
    assert.equal(rows.rows.length, 7, '远端返回 50 行，宿主按 maxRows=7 截断');
    assert.equal(rows.truncated, true);
    assert.equal(rows.rowCount, 50, 'rowCount 保留总行数信息不谎报为 7');

    // 测试未保存配置的探针路径（/api/providers/test）也走版本校验
    const probeRes = await pm.testPayload({
      kind: 'stdio', mode: 'readonly',
      config: { cmd: process.execPath, args: [fixturePath, 'badver'] },
    });
    assert.equal(probeRes.ok, false);
    assert.match(probeRes.error, /协议版本不兼容/);

    const badSchema = await pm.attach(def('bad_schema', 'badschema'));
    assert.equal(badSchema.status, 'online');
    await assert.rejects(badSchema.facade.schema(), /缺少有效的 tables 数组/);
    await pm.detach('bad_schema');

    await pm.detach('good_stdio');
  });

  await t('check-deps 门禁：负样本（providers 反向依赖 core、sdk 引用宿主、未声明外部包）确实红，且不污染仓库', () => {
    const badProviderFile = path.join(ROOT, 'providers', '__tmp_bad_dep_test.cjs');
    const badSdkFile = path.join(ROOT, 'sdk', '__tmp_bad_dep_test.cjs');
    const badExtFile = path.join(ROOT, 'scripts', '__tmp_bad_ext_test.cjs');
    const runGate = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-deps.cjs')], { encoding: 'utf8' });
    try {
      fs.writeFileSync(badProviderFile, "require('../ai-agent-core/core/confirm.js');\n");
      let r = runGate();
      assert.notEqual(r.status, 0, 'providers 反向依赖 ai-agent-core 必须判红');
      assert.match(r.stdout, /禁止反向依赖 ai-agent-core/);
      fs.rmSync(badProviderFile);

      fs.writeFileSync(badSdkFile, "require('../ai-agent-core/core/confirm.js');\n");
      r = runGate();
      assert.notEqual(r.status, 0, 'sdk 引用 sdk/ 外部文件必须判红');
      assert.match(r.stdout, /SDK 不得引用 sdk\/ 外部模块/);
      fs.rmSync(badSdkFile);

      fs.writeFileSync(badExtFile, 'requ' + 'ire("left' + '-pad");\n');
      r = runGate();
      assert.notEqual(r.status, 0, '未声明的第三方依赖必须判红');
      assert.match(r.stdout, /外部依赖未在 package\.json 声明/);
      fs.rmSync(badExtFile);

      r = runGate();
      assert.equal(r.status, 0, `清理负样本后门禁恢复全绿：${r.stdout}${r.stderr}`);
    } finally {
      for (const f of [badProviderFile, badSdkFile, badExtFile]) {
        try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
      }
    }
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n批次 1 契约测试全部通过：${passed} 项`);
}

main().catch((e) => {
  console.error(e);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
