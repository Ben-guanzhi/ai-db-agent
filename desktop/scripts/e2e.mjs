/**
 * Go 骨架版 e2e 验收：与 scripts/smoke-test.mjs 的 HTTP 断言对齐（走 /api/chat/sync）。
 * 用法：node desktop/scripts/e2e.mjs http://127.0.0.1:3821 <demo.sqlite 路径>
 * 说明：被验收的服务必须以 demo 模型模式运行（脚本会 PUT /api/llm 强制切换）。
 */
import assert from 'node:assert';

const base = process.argv[2] || 'http://127.0.0.1:3821';
const demoFile = process.argv[3];
if (!demoFile) {
  console.error('缺少 demo.sqlite 路径参数');
  process.exit(2);
}

let passed = 0;
const ok = (name) => { passed++; console.log(`  OK ${name}`); };
const j = (p, opts) => fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

const post = (p, body) => j(p, { method: 'POST', body: JSON.stringify(body) });
const put = (p, body) => j(p, { method: 'PUT', body: JSON.stringify(body) });

console.log('\n[1] 配置 + 连接 CRUD');
let r = await put('/api/llm', { provider: 'demo' });
assert.equal(r.status, 200);
assert.equal(r.body.provider, 'demo'); ok('切换 demo 模型模式');

r = await j('/api/security');
assert.equal(r.status, 200); ok('读取安全选项');

r = await post('/api/connections', { name: 'e2e-ro', type: 'sqlite', database: demoFile, mode: 'readonly' });
assert.equal(r.status, 200);
assert.equal(r.body.mode, 'readonly');
assert.ok(!('password' in r.body)); ok('创建只读连接（响应无密码字段）');
const roId = r.body.id;

r = await post('/api/connections', { name: 'e2e-rw', type: 'sqlite', database: demoFile, mode: 'readwrite' });
assert.equal(r.status, 200);
const rwId = r.body.id; ok('创建读写连接');

r = await post('/api/connections/test', { type: 'sqlite', database: demoFile });
assert.equal(r.body.ok, true); ok('测试连接');

r = await j('/api/connections');
assert.ok(r.body.some((c) => c.id === roId)); ok('连接列表');

console.log('\n[2] 表结构 + SQL 控制台');
r = await j(`/api/connections/${roId}/schema`);
assert.equal(r.status, 200);
assert.ok(r.body.tables.some((t) => t.name === 'employees')); ok('表结构（employees 存在）');

r = await post(`/api/connections/${roId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employees' });
assert.equal(r.body.rows[0].n, 8); ok('SQL 控制台查询（8 名员工）');

r = await post(`/api/connections/${roId}/query`, { sql: "INSERT INTO departments VALUES (99,'x','y')" });
assert.equal(r.status, 403); ok('控制台写语句被 403 拦截');

r = await post(`/api/connections/${roId}/query`, { sql: "SELECT * FROM employees WHERE name = 'a;b'" });
assert.equal(r.status, 200); ok('字符串内分号不被误切分');

console.log('\n[3] Agent 同步流程');
r = await post('/api/chat/sync', { connectionId: roId, message: '统计各部门平均薪资' });
assert.equal(r.body.status, 'done');
assert.match(r.body.answer, /查询完成/);
assert.match(r.body.answer, /研发部/); ok('Agent 查询流程：统计各部门平均薪资');

r = await post('/api/chat/sync', { connectionId: roId, message: '看看有哪些表' });
assert.match(r.body.answer, /employees/); ok('Agent 列出所有表');

r = await post('/api/chat/sync', { connectionId: roId, message: '新增一个部门' });
assert.equal(r.body.status, 'done');
assert.match(r.body.answer, /权限|守卫|拦截|只读/); ok('只读模式下 AI 写请求被拦截并解释');

r = await post('/api/chat/sync', { connectionId: rwId, message: '新增一个部门' });
assert.equal(r.body.status, 'needs_confirmation');
assert.match(r.body.sql, /INSERT INTO departments/); ok('读写模式：AI 写操作进入确认流程');

r = await post('/api/chat/confirm', { connectionId: rwId, decision: 'approve' });
assert.equal(r.body.status, 'done');
assert.ok((r.body.trace || []).some((t) => t.type === 'result' && t.payload.changes === 1)); ok('确认后写操作执行成功');

r = await post(`/api/connections/${rwId}/query`, { sql: "SELECT COUNT(*) AS n FROM departments WHERE name='客服部'" });
assert.equal(r.body.rows[0].n, 1); ok('写入结果已落库（客服部）');

r = await post('/api/chat/sync', { connectionId: rwId, message: '删除已取消项目的关联' });
assert.equal(r.body.status, 'needs_confirmation'); ok('破坏性写操作再次进入确认');

r = await post('/api/chat/confirm', { connectionId: rwId, decision: 'reject' });
assert.equal(r.body.status, 'done');
assert.match(r.body.answer, /取消/); ok('拒绝后 AI 告知操作已取消');

r = await post(`/api/connections/${rwId}/query`, { sql: 'SELECT COUNT(*) AS n FROM employee_projects WHERE project_id = 5' });
assert.equal(r.body.rows[0].n, 1); ok('拒绝后数据未被改动');

console.log('\n[4] 异步任务模式 + 引擎接口');
r = await post('/api/chat', { connectionId: roId, message: '看看有哪些表' });
assert.equal(r.status, 200);
assert.ok(r.body.turnId); ok('POST /api/chat 立即返回 turnId');
let turn;
for (let i = 0; i < 60; i++) {
  await new Promise((res) => setTimeout(res, 200));
  turn = await j(`/api/chat/turn/${r.body.turnId}`);
  if (turn.body.status !== 'running') break;
}
assert.equal(turn.body.status, 'finished');
assert.match(turn.body.result.answer, /employees/); ok('轮询 turn 得到结果');

r = await j('/api/llamaserver/status');
assert.equal(r.status, 200);
assert.ok('binary' in r.body); ok('llama-server 状态接口');

r = await j('/api/engine/models');
assert.ok(Array.isArray(r.body.models)); ok('模型列表接口');

console.log('\n[5] 清理');
assert.equal((await j(`/api/connections/${rwId}`, { method: 'DELETE' })).status, 200); ok('删除读写连接');
assert.equal((await j(`/api/connections/${roId}`, { method: 'DELETE' })).status, 200); ok('删除只读连接');
await post('/api/chat/reset', {}); ok('重置会话');

console.log(`\n✅ Go 骨架 e2e 全部通过：${passed} 项`);
