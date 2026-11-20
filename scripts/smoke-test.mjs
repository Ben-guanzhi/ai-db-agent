/**
 * 冒烟测试：不依赖外部服务，验证核心链路（走 /api/chat/sync 同步兼容端点）
 *  1. 权限守卫：只读拦截写语句、危险语句拦截、多语句切分
 *  2. 连接 CRUD + SQLite 演示库 schema/查询
 *  3. 演示模式 Agent：查询流程、只读拦截、读写确认流程
 */
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import * as guard from '../server/db/guard.js';
import { app } from '../server/index.js';

let passed = 0;
function ok(name) { passed++; console.log(`  OK ${name}`); }

// ---------- 1. 守卫 ----------
console.log('\n[1] SQL 权限守卫');

let v = guard.check('SELECT * FROM users', 'readonly');
assert.equal(v.allowed, true); ok('只读放行 SELECT');

v = guard.check("INSERT INTO logs VALUES ('a');", 'readonly');
assert.equal(v.allowed, false); ok('只读拦截 INSERT');

v = guard.check('UPDATE t SET a=1; DELETE FROM t;', 'readwrite', { confirmWrites: true });
assert.equal(v.allowed, true); assert.equal(v.needsConfirm, true); ok('读写放行写语句但要求确认');

v = guard.check('DROP TABLE users', 'readwrite', { confirmWrites: true });
assert.equal(v.allowed, true); assert.equal(v.needsConfirm, true); ok('DROP TABLE 需确认');

v = guard.check('DROP DATABASE app', 'readwrite');
assert.equal(v.allowed, false); ok('DROP DATABASE 始终拦截');

v = guard.check('GRANT ALL ON *.* TO x', 'readwrite');
assert.equal(v.allowed, false); ok('GRANT 始终拦截');

v = guard.check("SELECT * FROM t WHERE name = 'a;b'; DELETE FROM t", 'readwrite');
assert.equal(v.statements.length, 2); ok('字符串内分号不切分（共 2 条）');

v = guard.check('WITH c AS (SELECT 1) SELECT * FROM c', 'readonly');
assert.equal(v.allowed, true); ok('CTE 查询放行');

v = guard.check('WITH c AS (SELECT 1) DELETE FROM t', 'readonly');
assert.equal(v.allowed, false); ok('CTE 写语句只读拦截');

v = guard.check("SELECT '\n; DELETE FROM t' ", 'readonly');
assert.equal(v.allowed, true); ok('字符串内换行注入不切分');

v = guard.check('PRAGMA table_info(t)', 'readonly');
assert.equal(v.allowed, true); ok('PRAGMA 读放行');

v = guard.check('PRAGMA journal_mode = DELETE', 'readonly');
assert.equal(v.allowed, false); ok('PRAGMA 写只读拦截');

v = guard.check('ALTER TABLE t DROP COLUMN a', 'readwrite');
assert.equal(v.needsConfirm, true); ok('ALTER DROP COLUMN 需确认');

v = guard.check('-- comment\nSELECT 1', 'readonly');
assert.equal(v.allowed, true); ok('前导注释语句放行');

// ---------- 2. 配置 + API ----------
console.log('\n[2] 配置存储 + REST API');
const configStore = await import('../server/config.js');

// 冒烟测试验证的是管道逻辑而非模型能力：强制切到演示模式，结束后恢复原配置
const savedLlm = configStore.load().llm;
configStore.update((c) => { c.llm = { ...c.llm, provider: 'demo' }; });

const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.on('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const j = (p, opts) => fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

const demoFile = path.join(import.meta.dirname, '..', 'data', `smoke-${process.pid}.sqlite`);
// 每次测试用全新的临时数据库，保证可重复执行
{ const { execFileSync } = await import('node:child_process'); execFileSync(process.execPath, [path.join(import.meta.dirname, 'seed-demo.js'), demoFile], { stdio: 'ignore' }); }

let r = await j('/api/connections', { method: 'POST', body: JSON.stringify({ name: 'smoke-ro', type: 'sqlite', database: demoFile, mode: 'readonly' }) });
assert.equal(r.status, 200); assert.equal(r.body.mode, 'readonly'); assert.ok(!('password' in r.body)); ok('创建只读连接（响应无密码字段）');
const roId = r.body.id;

r = await j('/api/connections', { method: 'POST', body: JSON.stringify({ name: 'smoke-rw', type: 'sqlite', database: demoFile, mode: 'readwrite' }) });
const rwId = r.body.id; ok('创建读写连接');

r = await j(`/api/connections/${roId}/schema`);
assert.equal(r.status, 200); assert.ok(r.body.tables.some((t) => t.name === 'employees')); ok('获取表结构（employees 存在）');

r = await j(`/api/connections/${roId}/query`, { method: 'POST', body: JSON.stringify({ sql: 'SELECT COUNT(*) AS n FROM employees' }) });
assert.equal(r.body.rows[0].n, 8); ok('SQL 控制台查询（8 名员工）');

r = await j(`/api/connections/${roId}/query`, { method: 'POST', body: JSON.stringify({ sql: "INSERT INTO departments VALUES (99,'x','y')" }) });
assert.equal(r.status, 403); ok('控制台写语句被 403 拦截');

// ---------- 3. 演示模式 Agent ----------
console.log('\n[3] 演示模式 Agent（模拟本地大模型工具调用）');

r = await j('/api/chat/sync', { method: 'POST', body: JSON.stringify({ connectionId: roId, message: '统计各部门平均薪资' }) });
assert.equal(r.body.status, 'done');
assert.match(r.body.answer, /查询完成/); assert.match(r.body.answer, /研发部/); ok('Agent 查询流程：统计各部门平均薪资');

r = await j('/api/chat/sync', { method: 'POST', body: JSON.stringify({ connectionId: roId, message: '看看有哪些表' }) });
assert.match(r.body.answer, /employees/); ok('Agent 列出所有表');

r = await j('/api/chat/sync', { method: 'POST', body: JSON.stringify({ connectionId: roId, message: '新增一个部门' }) });
assert.equal(r.body.status, 'done'); assert.match(r.body.answer, /权限|守卫|拦截|只读/); ok('只读模式下 AI 写请求被拦截并解释');

r = await j('/api/chat/sync', { method: 'POST', body: JSON.stringify({ connectionId: rwId, message: '新增一个部门' }) });
assert.equal(r.body.status, 'needs_confirmation'); assert.match(r.body.sql, /INSERT INTO departments/); ok('读写模式：AI 写操作进入确认流程');

r = await j('/api/chat/confirm', { method: 'POST', body: JSON.stringify({ connectionId: rwId, decision: 'approve' }) });
assert.equal(r.body.status, 'done');
const execOk = (r.body.trace || []).some((t) => t.type === 'result' && (t.payload.changes === 1));
assert.ok(execOk); ok('确认后写操作执行成功');

r = await j(`/api/connections/${rwId}/query`, { method: 'POST', body: JSON.stringify({ sql: "SELECT COUNT(*) AS n FROM departments WHERE name='客服部'" }) });
assert.equal(r.body.rows[0].n, 1); ok('写入结果已落库（客服部）');

// 拒绝流程
r = await j('/api/chat/sync', { method: 'POST', body: JSON.stringify({ connectionId: rwId, message: '删除已取消项目的关联' }) });
assert.equal(r.body.status, 'needs_confirmation'); ok('破坏性写操作再次进入确认');

r = await j('/api/chat/confirm', { method: 'POST', body: JSON.stringify({ connectionId: rwId, decision: 'reject' }) });
assert.equal(r.body.status, 'done'); assert.match(r.body.answer, /取消/); ok('拒绝后 AI 告知操作已取消');

r = await j(`/api/connections/${rwId}/query`, { method: 'POST', body: JSON.stringify({ sql: 'SELECT COUNT(*) AS n FROM employee_projects WHERE project_id = 5' }) });
assert.equal(r.body.rows[0].n, 1); ok('拒绝后数据未被改动');

// 清理
await j(`/api/connections/${rwId}`, { method: 'DELETE' });
await j(`/api/connections/${roId}`, { method: 'DELETE' });
await j('/api/chat/reset', { method: 'POST' });
server.close();

// 恢复测试前的 LLM 配置（例如用户已配置的真实本地模型）
configStore.update((c) => { c.llm = savedLlm; });

// 删除临时测试数据库
for (const suffix of ['', '-wal', '-shm']) { try { fs.rmSync(demoFile + suffix, { force: true }); } catch { /* ignore */ } }

console.log(`\n✅ 冒烟测试全部通过：${passed} 项`);
process.exit(0);
