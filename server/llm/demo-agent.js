/**
 * 演示模式"模型" —— 无需本地大模型即可演示完整 Agent 工具调用流程的确定性规则引擎。
 * 它模仿 LLM 的行为：分析用户请求 → 调用 get_schema → 生成 SQL → run_sql → 解读结果。
 * 配置真实本地模型（Ollama 等）后，本文件不再被调用。
 */
const USERS_TABLE_HINTS = ['员工', '职员', '人员', '工资', '薪资', '薪'];
const PROJ_TABLE_HINTS = ['项目'];
const DEPT_TABLE_HINTS = ['部门'];

function lastRealUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && !m.content.startsWith('[系统]')) return m.content;
  }
  return '';
}

function parseSchema(toolContent) {
  try { return JSON.parse(toolContent); } catch { return null; }
}

function pickTable(schema, text) {
  const tables = schema?.tables || [];
  const byName = tables.find((t) => text.toLowerCase().includes(t.name.toLowerCase()));
  if (byName) return byName;
  if (USERS_TABLE_HINTS.some((k) => text.includes(k))) return tables.find((t) => t.name === 'employees');
  if (PROJ_TABLE_HINTS.some((k) => text.includes(k))) return tables.find((t) => t.name === 'projects');
  if (DEPT_TABLE_HINTS.some((k) => text.includes(k))) return tables.find((t) => t.name === 'departments');
  return tables.find((t) => t.name === 'employees') || tables[0];
}

function genSqlFor(text, schema) {
  const t = pickTable(schema, text);
  const table = t ? t.name : 'employees';

  // 统计类
  if (/平均.*(薪|工资|薪)|薪资.*平均|工资.*平均/.test(text)) {
    if (schema.tables.some((x) => x.name === 'employees') && schema.tables.some((x) => x.name === 'departments')) {
      return { sql: `SELECT d.name AS 部门, COUNT(*) AS 人数, ROUND(AVG(e.salary), 2) AS 平均薪资\nFROM employees e JOIN departments d ON d.id = e.department_id\nGROUP BY d.name ORDER BY 平均薪资 DESC;`, reason: '统计各部门平均薪资' };
    }
    return { sql: `SELECT ROUND(AVG(salary), 2) AS 平均薪资 FROM ${table};`, reason: '统计平均薪资' };
  }
  if (/(人数|多少|数量|几个|几名)/.test(text)) {
    if (/(部门|每个|各)/.test(text) && schema.tables.some((x) => x.name === 'employees')) {
      return { sql: `SELECT d.name AS 部门, COUNT(*) AS 人数 FROM employees e JOIN departments d ON d.id = e.department_id GROUP BY d.name ORDER BY 人数 DESC;`, reason: '统计各部门人数' };
    }
    return { sql: `SELECT COUNT(*) AS 总数 FROM ${table};`, reason: `统计 ${table} 行数` };
  }
  if (/(最高|排名|top|前三|前3)/i.test(text) && /(薪|工资)/.test(text)) {
    return { sql: `SELECT name AS 姓名, title AS 职位, salary AS 薪资 FROM ${table} ORDER BY salary DESC LIMIT 5;`, reason: '查询薪资最高的员工' };
  }
  if (/(哪些表|有什么表|所有表|表列表)/.test(text)) {
    return null; // 直接用 schema 回答
  }
  // 写操作演示
  if (/(插入|新增|添加|录入)/.test(text)) {
    return { sql: `INSERT INTO departments (id, name, location) VALUES (5, '客服部', '广州');`, reason: '演示：新增一个部门' };
  }
  if (/(涨薪|调整.*薪|更新|修改)/.test(text)) {
    return { sql: `UPDATE employees SET salary = salary * 1.1 WHERE department_id = 1;`, reason: '演示：研发部全员涨薪 10%' };
  }
  if (/(删除|清空|移除)/.test(text)) {
    return { sql: `DELETE FROM employee_projects WHERE project_id = 5;`, reason: '演示：删除已取消项目的关联' };
  }
  // 默认列出数据
  return { sql: `SELECT * FROM ${table} LIMIT 10;`, reason: `浏览 ${table} 数据` };
}

function renderRows(rows, fields) {
  if (!rows?.length) return '查询成功，但没有返回任何数据。';
  const header = `| ${fields.join(' | ')} |`;
  const sep = `| ${fields.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${fields.map((f) => String(r[f] ?? '')).join(' | ')} |`).join('\n');
  return `${header}\n${sep}\n${body}`;
}

/** 演示模式入口：与 llm.chat 同签名 */
async function demoChat(messages, _options = {}) {
  const last = messages[messages.length - 1];

  // ---------- 阶段 1：收到用户消息 ----------
  if (last.role === 'user') {
    // 系统通知（确认执行结果）：直接总结收尾，不再发起新操作
    if (last.content.startsWith('[系统]')) {
      if (last.content.includes('执行失败')) {
        return { content: '很抱歉，这次写操作执行失败了。你可以检查一下 SQL 或表结构后让我重试。', toolCalls: [] };
      }
      if (last.content.includes('拒绝')) {
        return { content: '好的，这次写操作已按你的要求取消，数据没有任何改动。需要我调整方案再试，或者改用别的方式吗？', toolCalls: [] };
      }
      return { content: '✅ 已按你的批准执行完成，数据已更新。还需要我做别的吗？', toolCalls: [] };
    }
    return {
      content: '好的，我先查看一下数据库结构。',
      toolCalls: [{ id: `demo_schema_${Date.now()}`, name: 'get_schema', arguments: '{}' }],
    };
  }

  // ---------- 阶段 2：收到工具结果 ----------
  if (last.role === 'tool') {
    const userText = lastRealUser(messages);

    // 上一步是 get_schema
    if (last.name === 'get_schema' || (last.tool_call_id || '').includes('schema')) {
      if (last.content.includes('[SQL 错误]') || last.content.includes('[守卫拦截]')) {
        return { content: `读取表结构时遇到问题：${last.content}`, toolCalls: [] };
      }
      const schema = parseSchema(last.content);
      if (!schema) return { content: '表结构解析失败，请检查数据库连接。', toolCalls: [] };

      const gen = genSqlFor(userText, schema);
      if (!gen) {
        const list = schema.tables.map((t) => `- **${t.name}**（${t.columns.length} 列${t.rowCount != null ? `，约 ${t.rowCount} 行` : ''}）`).join('\n');
        return {
          content: `这个数据库共有 ${schema.tables.length} 张表/视图：\n\n${list}\n\n需要我查哪张表的数据，直接说就行～`,
          toolCalls: [],
        };
      }
      return {
        content: `已了解表结构，我来执行：${gen.reason}`,
        toolCalls: [{ id: `demo_sql_${Date.now()}`, name: 'run_sql', arguments: JSON.stringify({ sql: gen.sql, reason: gen.reason }) }],
      };
    }

    // 上一步是 run_sql
    if (last.name === 'run_sql' || (last.tool_call_id || '').includes('sql')) {
      if (last.content.includes('[SQL 错误]') || last.content.includes('[守卫拦截]')) {
        return { content: `执行遇到了问题：\n\n> ${last.content}\n\n你可以调整需求，或者检查连接权限设置后再试。`, toolCalls: [] };
      }
      let r;
      try { r = JSON.parse(last.content); } catch { r = null; }
      if (!r) return { content: '执行完成，但结果解析失败。', toolCalls: [] };

      if (r.fields?.length && r.rowsPreview?.length) {
        const extra = r.truncated ? `（结果较多，仅展示前 ${r.rowsPreview.length} 条）` : '';
        return {
          content: `查询完成，共 ${r.rowCount} 条结果${extra}：\n\n${renderRows(r.rowsPreview, r.fields)}\n\n需要我进一步分析或做其他操作吗？`,
          toolCalls: [],
        };
      }
      return { content: `操作已执行成功，受影响行数：**${r.changes ?? r.rowCount ?? 0}**。还需要我做什么？`, toolCalls: [] };
    }
  }

  // 兜底
  return { content: '请告诉我你想对数据库做什么，例如"看看有哪些表"、"统计各部门平均薪资"。', toolCalls: [] };
}

module.exports = { demoChat };
