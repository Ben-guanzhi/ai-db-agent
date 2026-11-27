/** extractInlineToolCalls 单元断言（v2：支持动态工具名与白名单） */
const { extractInlineToolCalls } = require('../ai-agent-core/llm/tool-parse.js');
const assert = require('node:assert');

// 1. 裸 JSON
let r = extractInlineToolCalls('我需要查询 \n{"name": "run_sql__demo_db", "arguments": {"sql": "SELECT id FROM departments", "purpose": "查 id"}}');
assert.equal(r.length, 1);
assert.equal(r[0].name, 'run_sql__demo_db');
console.log('✔ 裸 JSON 提取（动态工具名）');

// 2. 代码块包裹
r = extractInlineToolCalls('```json\n{"name": "get_schema__demo_db", "arguments": {}}\n```');
assert.equal(r.length, 1);
assert.equal(r[0].name, 'get_schema__demo_db');
console.log('✔ 代码块提取');

// 3. tool_calls 数组包装
r = extractInlineToolCalls('{"tool_calls": [{"name": "run_sql__x", "arguments": {"sql": "SELECT 1"}}]}');
assert.equal(r.length, 1);
assert.equal(JSON.parse(r[0].arguments).sql, 'SELECT 1');
console.log('✔ 数组包装提取');

// 4. function/parameters 旧风格
r = extractInlineToolCalls('```json\n{"function": {"name": "run_sql__x", "arguments": {"sql": "SELECT 2"}}}\n```');
assert.equal(r.length, 1);
console.log('✔ function 风格提取');

// 5. 白名单外工具名不误伤
r = extractInlineToolCalls('{"name": "run_sql__other", "arguments": {"sql": "SELECT 3"}}', ['run_sql__x']);
assert.equal(r.length, 0);
console.log('✔ 白名单外工具名不误伤');

// 6. 普通回答不误伤
r = extractInlineToolCalls('各部门平均薪资如下表所示，数据已按薪资排序。');
assert.equal(r.length, 0);
console.log('✔ 普通回答不误伤');

// 7. SQL 中含引号的 JSON
r = extractInlineToolCalls('{"name": "run_sql__x", "arguments": {"sql": "SELECT * FROM t WHERE name = \'张三\'"}}');
assert.equal(r.length, 1);
assert.match(JSON.parse(r[0].arguments).sql, /张三/);
console.log('✔ SQL 含引号正常解析');

// 8. Qwen 模板文本：【工具】/【参数】
r = extractInlineToolCalls(
  '我先看一下表结构。\n【工具】run_sql__demo_db\n【参数】{"sql": "SELECT name FROM departments", "purpose": "查部门"}',
  ['run_sql__demo_db']);
assert.equal(r.length, 1);
assert.equal(r[0].name, 'run_sql__demo_db');
assert.equal(JSON.parse(r[0].arguments).sql, 'SELECT name FROM departments');
console.log('✔ 【工具】/【参数】模板文本提取');

// 9. 同一段文本里两次中文模板调用
r = extractInlineToolCalls(
  '【工具】a_tool【参数】{"sql":"SELECT 1"}\n【工具】b_tool 【参数】 {"sql":"SELECT 2"}',
  ['a_tool', 'b_tool']);
assert.equal(r.length, 2);
console.log('✔ 多次中文模板调用');

// 10. 中文模板里的工具名不在白名单时不误判
r = extractInlineToolCalls('【工具】unknown_tool【参数】{"sql":"SELECT 1"}', ['run_sql__x']);
assert.equal(r.length, 0);
console.log('✔ 【工具】白名单外不误伤');

console.log('\n✅ extractInlineToolCalls 测试全部通过');
