/** extractInlineToolCalls 单元断言 */
const { extractInlineToolCalls } = require('../server/llm/index.js');
const assert = require('node:assert');

// 1. 裸 JSON
let r = extractInlineToolCalls('我需要查询 \n{"name": "run_sql", "arguments": {"sql": "SELECT id FROM departments WHERE name = 1", "reason": "查 id"}}');
assert.equal(r.length, 1); assert.equal(r[0].name, 'run_sql');
console.log('✔ 裸 JSON 提取');

// 2. 代码块包裹
r = extractInlineToolCalls('```json\n{"name": "get_schema", "arguments": {}}\n```');
assert.equal(r.length, 1); assert.equal(r[0].name, 'get_schema');
console.log('✔ 代码块提取');

// 3. tool_calls 数组包装
r = extractInlineToolCalls('{"tool_calls": [{"name": "run_sql", "arguments": {"sql": "SELECT 1"}}]}');
assert.equal(r.length, 1); assert.equal(JSON.parse(r[0].arguments).sql, 'SELECT 1');
console.log('✔ 数组包装提取');

// 4. function/parameters 旧风格
r = extractInlineToolCalls('```json\n{"function": {"name": "run_sql", "arguments": {"sql": "SELECT 2"}}}\n```');
assert.equal(r.length, 1);
console.log('✔ function 风格提取');

// 5. 未知工具名不误伤
r = extractInlineToolCalls('查询完成：研发部平均薪资 25500 元。{"name": "unknown_tool", "arguments": {}}');
assert.equal(r.length, 0);
console.log('✔ 未知工具名不误伤');

// 6. 普通回答不误伤
r = extractInlineToolCalls('各部门平均薪资如下表所示，数据已按薪资排序。');
assert.equal(r.length, 0);
console.log('✔ 普通回答不误伤');

// 7. SQL 中含引号的 JSON
r = extractInlineToolCalls('{"name": "run_sql", "arguments": {"sql": "SELECT * FROM t WHERE name = \'张三\'"}}');
assert.equal(r.length, 1); assert.match(JSON.parse(r[0].arguments).sql, /张三/);
console.log('✔ SQL 含引号正常解析');

console.log('\n✅ extractInlineToolCalls 测试全部通过');
