/**
 * v2 冒烟测试：验证 Agent Runtime 的协议与安全链路（不依赖真实模型）
 *
 *  1. 守卫管道（语义 / Provider 钩子 / LIMIT 注入 / 确认令牌）
 *  2. Provider Protocol（握手、schema 版本 304、执行、写后失效、Token）
 *  3. 动态工具注册表（按数据源命名空间）
 *  4. 拓扑 A：内置 / stdio / HTTP / MCP 四种接入 + 控制台 + Agent 对话
 *  5. 拓扑 B：SDK 客户端回调（执行权反转）
 *
 * 测试使用隔离的临时数据目录，不会改动用户真实配置。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-db-agent-smoke-'));
process.env.AI_DB_AGENT_DATA_DIR = TMP;

const demoFile = path.join(TMP, 'demo.sqlite');
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.js'), demoFile], { stdio: 'ignore' });

const load = async (rel) => (await import(rel)).default;

let passed = 0;
const ok = (msg) => { passed++; console.log(`  OK ${msg}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const configMod = await load('../ai-agent-core/infra/config.js');
const guardMod = await load('../ai-agent-core/registry/guard-pipeline.js');
const confirmMod = await load('../ai-agent-core/core/confirm.js');
const sqliteProvider = await load('../providers/sqlite/index.js');
const httpTransport = await load('../ai-agent-core/transport/http.js');
const { registry } = await load('../ai-agent-core/registry/tool-registry.js');
const { assessComplexity } = await load('../ai-agent-core/core/router.js');
const memoryMod = await load('../ai-agent-core/core/memory.js');

// 演示模式 + 全新配置
configMod.update((c) => {
  c.llm = { ...c.llm, provider: 'demo', router: true, maxSteps: 8 };
  c.security = { confirmWrites: true, maxRows: 200, timeoutMs: 30000, explainPreflight: false };
  c.providers = [];
  c.embedClients = [];
});

const fakeProvider = { id: 'fake', name: '测试源', dialect: 'sqlite', mode: 'readonly', guardHooks: [] };

// ---------------- 1. 守卫管道 ----------------
console.log('\n[1] 守卫管道');
let v = await guardMod.pipeline.run({ sql: 'SELECT * FROM t', provider: fakeProvider, mode: 'readonly' });
assert.equal(v.allowed, true);
assert.equal(v.stages.length, 4);
ok('只读放行 SELECT，4 个守卫节点全部执行');

v = await guardMod.pipeline.run({ sql: 'INSERT INTO t VALUES (1)', provider: fakeProvider, mode: 'readonly' });
assert.equal(v.allowed, false);
ok('只读拦截 INSERT');

v = await guardMod.pipeline.run({ sql: 'DROP DATABASE app', provider: fakeProvider, mode: 'readwrite' });
assert.equal(v.allowed, false);
ok('DROP DATABASE 始终拦截');

v = await guardMod.pipeline.run({ sql: 'SELECT 1; DELETE FROM t', provider: fakeProvider, mode: 'readwrite' });
assert.equal(v.allowed, false);
assert.match(v.reason, /一条语句/);
ok('多语句拼接被拦截');

v = await guardMod.pipeline.run({ sql: 'SELECT * FROM t', provider: fakeProvider, mode: 'readonly', maxRows: 50 });
assert.match(v.effectiveSql, /LIMIT 50/);
ok('查询自动注入 LIMIT');

v = await guardMod.pipeline.run({ sql: "SELECT * FROM t WHERE a = 'x;y'", provider: fakeProvider, mode: 'readonly' });
assert.equal(v.allowed, true);
ok('字符串内分号不切分');

v = await guardMod.pipeline.run({ sql: 'UPDATE t SET a = 1', provider: fakeProvider, mode: 'readwrite', confirmWrites: true });
assert.equal(v.needsConfirm, true);
assert.equal(v.risk, 'high');
ok('无 WHERE 的 UPDATE 需确认且风险 high');

const hookProvider = { ...fakeProvider, mode: 'readwrite', guardHooks: [{ name: 'noWrite', run: undefined }] };
v = await guardMod.pipeline.run({
  sql: 'DELETE FROM t',
  provider: { ...hookProvider, guardHooks: [() => ({ decision: 'deny', reason: '数据源自定义规则' })] },
  mode: 'readwrite',
  confirmWrites: false,
});
assert.equal(v.allowed, false);
assert.match(v.reason, /数据源/);
ok('Provider 侧注入守卫钩子生效');

// ---------------- 2. Provider Protocol ----------------
console.log('\n[2] Provider Protocol');
const roProvider = sqliteProvider.create({
  id: 'proto_ro', name: '协议只读', connection: { database: demoFile }, mode: 'readonly', options: { maxRows: 3 },
});
const hello = (await roProvider.handle({ method: 'provider.hello' })).result;
assert.equal(hello.protocol, '2.0');
assert.equal(hello.capabilities.schema, true);
assert.ok(hello.tools.some((t) => t.name === 'run_sql'));
ok('握手返回能力与工具清单');

const schema1 = (await roProvider.handle({ method: 'db.schema', params: {} })).result;
assert.ok(schema1.tables.some((t) => t.name === 'employees'));
assert.match(schema1.version, /^v[0-9a-f]{16}$/);
const schema304 = (await roProvider.handle({ method: 'db.schema', params: { since: schema1.version } })).result;
assert.equal(schema304.notModified, true);
ok('schema 带版本，since 命中返回 304 语义');

const limited = (await roProvider.handle({ method: 'db.execute', params: { sql: 'SELECT * FROM employees', kind: 'query' } })).result;
assert.equal(limited.rows.length, 3);
assert.equal(limited.truncated, true);
ok('Provider 强制 maxRows 截断');

const denied = await roProvider.handle({ method: 'db.execute', params: { sql: 'DELETE FROM employees', kind: 'write' } });
assert.equal(denied.error.code, 'READONLY');
ok('只读 Provider 拒绝写操作');

const rwProvider = sqliteProvider.create({
  id: 'proto_rw', name: '协议读写', connection: { database: demoFile }, mode: 'readwrite', options: {},
  confirm: confirmMod, // 宿主注入的令牌校验器（Provider 不反向依赖 Agent Core）
});
const before = (await rwProvider.handle({ method: 'db.schema', params: {} })).result.version;
const noToken = await rwProvider.handle({ method: 'db.execute', params: { sql: "INSERT INTO departments VALUES (77,'测试部','X')", kind: 'write' } });
assert.equal(noToken.error.code, 'CONFIRM_REQUIRED');
ok('写操作缺少确认令牌被 Provider 拒绝');

const issued = confirmMod.issue({
  providerId: 'proto_rw', sql: "INSERT INTO departments VALUES (77,'测试部','X')", purpose: '测试', risk: 'low',
});
const wrote = (await rwProvider.handle({
  method: 'db.execute',
  params: { sql: "INSERT INTO departments VALUES (77,'测试部','X')", kind: 'write', confirmToken: issued.token },
})).result;
assert.equal(wrote.changes, 1);
const after = (await rwProvider.handle({ method: 'db.schema', params: {} })).result.version;
assert.notEqual(before, after);
ok('有效令牌执行写操作，并自动失效 schema 缓存');

const reuse = await rwProvider.handle({
  method: 'db.execute',
  params: { sql: "INSERT INTO departments VALUES (77,'测试部','X')", kind: 'write', confirmToken: issued.token },
});
assert.equal(reuse.error.code, 'CONFIRM_REQUIRED');
ok('确认令牌一次性，重放被拒绝');

// 令牌与 SQL 绑定
const t2 = confirmMod.issue({ providerId: 'proto_rw', sql: 'DELETE FROM departments WHERE id = 77' });
assert.equal(confirmMod.verify(t2.token, { sql: 'DELETE FROM employees WHERE id = 1' }).ok, false);
ok('令牌与 SQL 内容绑定，篡改即失效');

// pv 守卫钩子
const guarded = sqliteProvider.create({
  id: 'proto_guard', name: '领域守卫', connection: { database: demoFile }, mode: 'readwrite',
  options: {}, guard: { blockedTables: ['departments'] },
});
const gh = await guarded.handle({ method: 'db.execute', params: { sql: "DELETE FROM departments WHERE id = 77", kind: 'write', skipConfirm: true } });
assert.equal(gh.error.code, 'GUARD_DENIED');
ok('内置表级守卫钩子（blockedTables）生效');

// ---------------- 3. 工具注册表 ----------------
console.log('\n[3] 动态工具注册表');
const dispatch = (facade) => ({
  tools: () => facade.toolDefs ? facade.toolDefs() : [{ name: 'run_sql', description: 'x', parameters: {} }],
});
const facadeForRegistry = {
  id: 'demo-db', name: '演示库', dialect: 'sqlite', mode: 'readonly',
  tools: () => [{ name: 'run_sql', description: '执行', parameters: {}, when_to_use: '需要时' }],
};
const built = registry.buildFor([facadeForRegistry]);
const names = built.tools.map((t) => t.function.name);
assert.ok(names.includes('run_sql__demo_db'));
assert.ok(names.includes('list_providers'));
ok('Provider 工具自动加数据源命名空间');

// 后缀撞名：demo-db 与 demo_db 归一化后相同，同批出现时各自补指纹，且结果与顺序无关
const twin = (id, name) => ({ ...facadeForRegistry, id, name });
const nameById = (facades) => Object.fromEntries(
  registry.buildFor(facades).flat.filter((t) => t.providerId).map((t) => [t.providerId, t.name]),
);
const forward = nameById([twin('demo-db', '演示库'), twin('demo_db', '演示库二')]);
const backward = nameById([twin('demo_db', '演示库二'), twin('demo-db', '演示库')]);
const pairNames = Object.values(forward);
assert.equal(pairNames.length, 2);
assert.notEqual(pairNames[0], pairNames[1]);
for (const n of pairNames) assert.match(n, /^run_sql__demo_db_[0-9a-f]{6}$/);
assert.deepEqual(forward, backward);
assert.deepEqual(nameById([twin('demo-db', '演示库')]), { 'demo-db': 'run_sql__demo_db' });
ok('后缀撞名去重：同批两者均带指纹且与顺序无关，单独出现仍用干净后缀');

// deep 档回答的确定性校验：依据行数对齐查询行数 + 必须有核对句
const { repairPrompt, checkAnswer } = await load('../ai-agent-core/core/answer-check.js');
const deepWith = (n) => ['结论：略。', '依据：',
  ...Array.from({ length: n }, (_, i) => `- 部门 ${i + 1}：${i + 1} 人／平均 10000 元`),
  `合计 ${n} = 总人数 ${n}`, '观察：略。', '局限：略。'].join('\n');
const goodDeep = [
  '结论：研发部 4 人、平均薪资 25500 元，均居首。',
  '依据：',
  '- 人事部：1 人／平均 17000 元／合计 17000 元',
  '- 市场部：2 人／平均 19500 元／合计 39000 元',
  '- 研发部：4 人／平均 25500 元／合计 102000 元',
  '- 财务部：1 人／平均 16000 元／合计 16000 元',
  '各部门人数合计 8 = 总人数 8',
  '观察：研发部总额是其余部门的 1.42 倍。',
  '局限：无。',
].join('\n');
assert.deepEqual(checkAnswer(goodDeep, [4]).issues, []);
const badDeep = '结论：研发部 4 人，均居首。\n依据：\n- 研发部：4 人／平均 25500 元／合计 102000 元\n观察：研发部最高。';
const badIssues = checkAnswer(badDeep, [4]).issues;
assert.ok(badIssues.some((i) => i.includes('1 行')), badIssues.join('；'));
assert.ok(badIssues.some((i) => i.includes('核对')), badIssues.join('；'));
assert.match(repairPrompt(4), /4 行数据/);
// 一轮里两条规模不同的结果集（4 行分组统计 + 1 行 COUNT 核对）：依据按实际条数对齐，对不上回退最大
assert.deepEqual(checkAnswer(deepWith(4), [4, 5]).issues, []);
assert.deepEqual(checkAnswer(deepWith(5), [4, 5]).issues, []);
assert.deepEqual(checkAnswer(deepWith(4), [4, 1]).issues, []);
assert.equal(checkAnswer(deepWith(3), [4, 5]).expectedRows, 5);
assert.ok(checkAnswer(deepWith(3), [4, 5]).issues.some((i) => i.includes('应为 5 行')));
// 只写 1 行依据不得对上 1 行的 COUNT 查询
assert.equal(checkAnswer(deepWith(1), [4, 1]).expectedRows, 4);
assert.ok(checkAnswer(deepWith(1), [4, 1]).issues.some((i) => i.includes('应为 4 行')));
assert.deepEqual(checkAnswer(deepWith(4), []).issues, []);
assert.equal(checkAnswer(deepWith(4), []).expectedRows, 0);
ok('deep 校验：依据行数与核对句不达标能被检出，达标不误报');
ok('deep 校验：多条结果集时优先匹配依据行数（4 行/5 行不误判），单行 COUNT 仍回退最大');

// ---------------- 4. 服务 + 拓扑 A ----------------
console.log('\n[4] 拓扑 A（Hub）与四种接入');

const { createApp } = await load('../ai-agent-core/server.js');
const { app } = await createApp();
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.on('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const req = async (p, opts = {}) => {
  const res = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};
const get = (p) => req(p);
const post = (p, body) => req(p, { method: 'POST', body: JSON.stringify(body || {}) });

const runtime = await fetch(`${base}/health`).then((r) => r.json());
assert.equal(runtime.ok, true);
ok('服务启动并通过健康检查');

// 内置只读
let r = await post('/api/providers', {
  kind: 'builtin', name: '只读演示库', type: 'sqlite', mode: 'readonly', config: { database: demoFile },
});
assert.equal(r.status, 200, JSON.stringify(r.body));
const roId = r.body.id;
assert.equal(r.body.status, 'online');
assert.ok(r.body.tools.includes('run_sql'));
ok('注册内置 SQLite Provider（能力协商完成）');

r = await get(`/api/providers/${roId}/schema`);
assert.equal(r.status, 200);
assert.ok(r.body.tables.some((t) => t.name === 'employees'));
ok('读取 schema');

r = await post(`/api/providers/${roId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employees' });
assert.equal(r.status, 200);
assert.equal(r.body.rows[0].n, 8);
assert.ok(Array.isArray(r.body.stages));
ok('控制台只读查询（8 名员工），返回守卫节点结果');

r = await post(`/api/providers/${roId}/query`, { sql: "INSERT INTO departments VALUES (99,'x','y')" });
assert.equal(r.status, 403);
ok('控制台写语句被守卫 403');

// 内置读写
r = await post('/api/providers', {
  kind: 'builtin', name: '读写演示库', type: 'sqlite', mode: 'readwrite', config: { database: demoFile },
});
const rwId = r.body.id;
assert.equal(r.status, 200);
ok('注册读写 Provider');

// stdio
const stdioFixture = path.join(ROOT, 'scripts', 'fixtures', 'stdio-provider.js');
r = await post('/api/providers', {
  kind: 'stdio', name: 'stdio 测试源', mode: 'readonly',
  config: { cmd: 'node', args: [stdioFixture, demoFile] },
});
assert.equal(r.status, 200, JSON.stringify(r.body));
const stdioId = r.body.id;
r = await get(`/api/providers/${stdioId}/schema`);
assert.equal(r.status, 200);
assert.ok(r.body.tables.some((t) => t.name === 'employees'));
r = await post(`/api/providers/${stdioId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employees' });
assert.equal(r.body.rows[0].n, 8);
ok('stdio 子进程 Provider：握手 / schema / 查询');

// HTTP
const httpProvider = sqliteProvider.create({
  id: 'http_fixture', name: 'HTTP 测试源', connection: { database: demoFile }, mode: 'readonly', options: {},
});
const httpService = await httpTransport.serveProvider(httpProvider);
r = await post('/api/providers', {
  kind: 'http', name: 'HTTP Provider', mode: 'readonly', config: { url: httpService.url },
});
assert.equal(r.status, 200, JSON.stringify(r.body));
const httpId = r.body.id;
r = await post(`/api/providers/${httpId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employees' });
assert.equal(r.body.rows[0].n, 8);
ok('HTTP Provider：远程协议调用');

// MCP
const mcpFixture = path.join(ROOT, 'scripts', 'fixtures', 'mcp-server.js');
r = await post('/api/providers', {
  kind: 'mcp', name: 'MCP 测试源', mode: 'readonly', dialect: 'sqlite',
  config: { transport: 'stdio', cmd: 'node', args: [mcpFixture], tool: 'query' },
});
assert.equal(r.status, 200, JSON.stringify(r.body));
const mcpId = r.body.id;
assert.ok(r.body.tools.includes('run_sql'));
r = await get(`/api/providers/${mcpId}/schema`);
assert.equal(r.status, 200);
assert.ok(r.body.tables.some((t) => t.name === 'orders'));
r = await post(`/api/providers/${mcpId}/query`, { sql: 'SELECT * FROM orders' });
assert.equal(r.status, 200);
assert.equal(r.body.rows.length, 2);
ok('MCP Server 零改造接入（工具映射 + schema 资源）');

// 工具 / 守卫 / 审计 API
r = await get('/api/tools');
assert.ok(r.body.providers.some((p) => p.tools.some((t) => t.name.startsWith('run_sql__'))));
ok('/api/tools 返回动态工具清单');

r = await get('/api/guard/pipeline');
assert.equal(r.body.stages.length, 4);
ok('/api/guard/pipeline 暴露可插拔守卫节点');

r = await get('/api/audit?limit=10');
assert.ok(r.body.some((a) => a.actor === 'console'));
ok('审计日志记录控制台执行');

// Agent 对话（演示引擎）
async function chat(message, providerIds) {
  const start = await post('/api/chat', { sessionId: 'main', providerIds, message });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const deadline = Date.now() + 30000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('对话超时');
    await sleep(250);
    const t = await get(`/api/chat/turn/${start.body.turnId}`);
    if (t.body.status !== 'running') return t.body;
  }
}

let turn = await chat('统计各部门平均薪资', [roId]);
assert.equal(turn.result.status, 'done');
assert.match(turn.result.answer, /查询完成/);
assert.match(turn.result.answer, /研发部/);
assert.ok(turn.result.trace.some((t) => t.type === 'schema'));
assert.ok(turn.result.trace.some((t) => t.type === 'result'));
ok('Agent 查询：schema 注入 → 动态工具 → 执行 → 解读');

await post('/api/chat/reset', { sessionId: 'main' });
turn = await chat('看看有哪些表', [roId]);
assert.match(turn.result.answer, /employees/);
ok('Agent 直接基于注入的 Schema 回答表清单');

turn = await chat('新增一个部门', [roId]);
assert.match(turn.result.answer, /守卫|只读|权限/);
ok('只读数据源：AI 写请求被守卫拦截并解释');

turn = await chat('新增一个部门', [rwId]);
assert.equal(turn.result.status, 'needs_confirmation');
assert.match(turn.result.sql, /INSERT INTO departments/);
assert.ok(turn.result.token.startsWith('c-'));
assert.ok(turn.result.stages.some((s) => s.name === 'token' && s.status === 'confirm'));
ok('读写数据源：写操作挂起并签发确认令牌');

let bad = await post('/api/chat/confirm', { sessionId: 'main', decision: 'approve', token: 'c-invalid' });
assert.equal(bad.status, 400);
ok('伪造令牌无法确认');

let confirmStart = await post('/api/chat/confirm', {
  sessionId: 'main', decision: 'approve', token: turn.result.token,
});
assert.equal(confirmStart.status, 200);
let confirmed;
for (;;) {
  await sleep(250);
  const t = await get(`/api/chat/turn/${confirmStart.body.turnId}`);
  if (t.body.status !== 'running') { confirmed = t.body; break; }
}
assert.equal(confirmed.result.status, 'done');
r = await post(`/api/providers/${rwId}/query`, { sql: "SELECT COUNT(*) AS n FROM departments WHERE name = '客服部'" });
assert.equal(r.body.rows[0].n, 1);
ok('批准后写操作执行并落库（客服部）');

turn = await chat('删除已取消项目的关联', [rwId]);
assert.equal(turn.result.status, 'needs_confirmation');
confirmStart = await post('/api/chat/confirm', { sessionId: 'main', decision: 'reject' });
for (;;) {
  await sleep(250);
  const t = await get(`/api/chat/turn/${confirmStart.body.turnId}`);
  if (t.body.status !== 'running') { confirmed = t.body; break; }
}
assert.match(confirmed.result.answer, /取消/);
r = await post(`/api/providers/${rwId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employee_projects WHERE project_id = 5' });
assert.equal(r.body.rows[0].n, 1);
ok('拒绝后写操作未执行，数据不变');

// 复杂度路由
assert.equal(assessComplexity('分析各项目预算使用情况并给出总结').route, 'deep');
assert.equal(assessComplexity('查一下周婷的职位和薪资').route, 'fast');
assert.equal(assessComplexity('看看有哪些表').route, 'fast');
ok('复杂度路由规则（deep / fast）');

// 深度档与快速档必须真正不同：提示词 / 温度 / 步数预算
const routerMod = await load('../ai-agent-core/core/router.js');
const promptsMod = await load('../ai-agent-core/prompts/index.js');
const deepR = routerMod.route('分析各项目预算使用情况并给出总结', { provider: 'demo', maxSteps: 8, temperature: 0.2 });
const fastR = routerMod.route('查一下周婷的职位和薪资', { provider: 'demo', maxSteps: 8, temperature: 0.2 });
assert.equal(deepR.promptTemplate, 'system.deep');
assert.equal(deepR.temperature, 0.1);
assert.equal(deepR.maxSteps, 12);
assert.equal(fastR.promptTemplate, null);
assert.equal(fastR.temperature, 0.2);
assert.equal(fastR.maxSteps, 8);
const deepPrompt = promptsMod.render('system.deep', {});
assert.match(deepPrompt, /交叉验证/);
assert.match(deepPrompt, /不超过 |≤300 字/);
ok('深度档画像（提示词 + 温度 + 步数预算）与快速档不同');

// 记忆压缩（演示模式走确定性裁剪）
const longHistory = Array.from({ length: 16 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第${i}条` }));
const compressed = await memoryMod.maybeCompress({ history: longHistory, llmCfg: { provider: 'demo' } });
assert.ok(compressed.length < longHistory.length);
assert.equal(compressed[0].role, 'system');
ok('会话记忆压缩（>6 轮触发）');

// ---------------- 5. 拓扑 B ----------------
console.log('\n[5] 拓扑 B（SDK 回调）');
const AgentClient = await load('../sdk/agent-client.js');

const calls = [];
const client = new AgentClient({
  server: base,
  name: 'Smoke 客户端',
  policy: { autoApproveReadonly: true, requireConfirm: true },
  onExecute: async (payload) => {
    calls.push(payload);
    return { rows: [{ 部门: '研发部', 人数: 5 }], rowCount: 1, fields: ['部门', '人数'] };
  },
});

const clientSchema = {
  tables: [
    { name: 'departments', type: 'table', columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'name', type: 'TEXT' }] },
    { name: 'employees', type: 'table', columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'department_id', type: 'INTEGER' }, { name: 'salary', type: 'REAL' }] },
  ],
};

await client.connect();
ok('SDK 客户端注册回调端点');

const embedResult = await client.chat('统计各部门人数', {
  connection: { dialect: 'sqlite', mode: 'readonly', schema: clientSchema },
});
assert.equal(embedResult.status, 'done');
assert.match(embedResult.answer, /查询完成/);
assert.equal(calls.length, 1);
assert.match(calls[0].sql, /SELECT/i);
assert.equal(calls[0].method, 'execute');
ok('Agent 生成 SQL 后回调客户端执行，结果回传并解读');

await client.close();
let unknown = await post('/agent/chat', { clientId: 'nope', question: 'x' });
assert.equal(unknown.status, 404);
ok('未注册客户端无法发起嵌入对话');

// ---------------- 清理 ----------------
for (const id of [roId, rwId, stdioId, httpId, mcpId]) {
  await req(`/api/providers/${id}`, { method: 'DELETE' });
}
await httpService.close();
server.close();
await new Promise((r) => setTimeout(r, 300));
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\n✅ 冒烟测试全部通过：${passed} 项`);
process.exit(0);
