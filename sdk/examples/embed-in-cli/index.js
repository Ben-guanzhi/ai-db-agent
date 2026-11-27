/**
 * 拓扑 B 示例：把 AI 嵌进一个命令行数据库工具。
 *
 * 运行（先启动服务端 npm start）：
 *   node sdk/examples/embed-in-cli/index.js "统计各部门平均薪资"
 */
import path from 'node:path';
import readline from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { AgentClient } from '../../agent-client.js';

const dbFile = path.resolve(import.meta.dirname, '..', '..', '..', 'data', 'demo.sqlite');
const question = process.argv.slice(2).join(' ') || '统计各部门平均薪资';

const db = new DatabaseSync(dbFile, { readOnly: true });
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function schema() {
  const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all();
  return {
    tables: tables.map((t) => ({
      name: t.name,
      type: t.type,
      columns: db.prepare(`PRAGMA table_info(${JSON.stringify(t.name).slice(1, -1)})`).all()
        .map((c) => ({ name: c.name, type: c.type, pk: Boolean(c.pk) })),
    })),
  };
}

const agent = new AgentClient({
  name: 'CLI 数据库工具',
  policy: { autoApproveReadonly: true, requireConfirm: true },
});

agent.onExecute(async (req) => {
  console.log(`\n[回调] 客户端收到 SQL（${req.purpose || '无说明'}）:\n${req.sql}\n`);
  const answer = await rl.question('执行这条 SQL？[Y/n] ');
  if (/^n/i.test(answer.trim())) return { status: 'rejected', reason: '用户在 CLI 中拒绝' };
  const rows = db.prepare(req.sql).all();
  return {
    rows,
    rowCount: rows.length,
    fields: rows.length ? Object.keys(rows[0]) : [],
    status: 'ok',
  };
});

try {
  await agent.connect();
  const result = await agent.chat(question, {
    connection: { dialect: 'sqlite', mode: 'readonly', schema: schema() },
    onProgress: (p) => process.stdout.write(`\r[${p.phase}] ${p.text || ''}          `),
  });
  console.log(`\n\nAI：${result.answer}\n`);
} catch (e) {
  console.error('失败:', e.message);
  process.exitCode = 1;
} finally {
  await agent.close();
  rl.close();
  db.close();
}
