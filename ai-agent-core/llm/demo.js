/**
 * 演示模式「模型」——无需本地大模型即可跑通完整 Agent 协议流程的确定性规则引擎。
 *
 * 它读取 Agent 注入的 demoContext（数据源、表结构、动态工具名），
 * 模仿 LLM 的行为：理解意图 → 选择工具 → 生成 SQL → 解读结果。
 * 配置真实本地模型后不再使用本文件。
 */

function lastRealUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && !m.content.startsWith('[系统]')) return m.content;
  }
  return '';
}

function lastToolName(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') return messages[i].name || '';
  }
  return '';
}

function parse(content) {
  try { return JSON.parse(content); } catch { return null; }
}

function tableNames(schema) {
  return (schema?.tables || []).map((t) => t.name);
}

function pickProvider(ctx, text) {
  const providers = ctx.providers || [];
  if (!providers.length) return null;
  const lower = String(text).toLowerCase();
  const byTable = providers.find((p) => tableNames(p.schema).some((t) => lower.includes(String(t).toLowerCase())));
  return byTable || providers[0];
}

function pickTable(schema, text) {
  const tables = schema?.tables || [];
  const lower = String(text).toLowerCase();
  const byName = tables.find((t) => lower.includes(t.name.toLowerCase()));
  if (byName) return byName;
  if (/员工|职员|人员|工资|薪资|薪/.test(text)) return tables.find((t) => t.name === 'employees');
  if (/项目/.test(text)) return tables.find((t) => t.name === 'projects');
  if (/部门/.test(text)) return tables.find((t) => t.name === 'departments');
  return tables.find((t) => t.name === 'employees') || tables[0] || null;
}

function genSqlFor(text, schema) {
  const table = pickTable(schema, text)?.name || 'employees';
  const names = tableNames(schema);

  if (/哪些表|有什么表|所有表|表列表|表结构/.test(text)) return null;

  if (/平均.*(薪|工资)|薪资.*平均|工资.*平均/.test(text)) {
    if (names.includes('employees') && names.includes('departments')) {
      return {
        sql: `SELECT d.name AS 部门, COUNT(*) AS 人数, ROUND(AVG(e.salary), 2) AS 平均薪资\nFROM employees e JOIN departments d ON d.id = e.department_id\nGROUP BY d.name ORDER BY 平均薪资 DESC`,
        purpose: '统计各部门平均薪资',
      };
    }
    return { sql: `SELECT ROUND(AVG(salary), 2) AS 平均薪资 FROM ${table}`, purpose: '统计平均薪资' };
  }
  if (/(人数|多少|数量|几个|几名)/.test(text)) {
    if (/部门|每个|各/.test(text) && names.includes('employees')) {
      return {
        sql: 'SELECT d.name AS 部门, COUNT(*) AS 人数 FROM employees e JOIN departments d ON d.id = e.department_id GROUP BY d.name ORDER BY 人数 DESC',
        purpose: '统计各部门人数',
      };
    }
    return { sql: `SELECT COUNT(*) AS 总数 FROM ${table}`, purpose: `统计 ${table} 行数` };
  }
  if (/(最高|排名|top|前三|前3)/i.test(text) && /(薪|工资)/.test(text)) {
    return { sql: `SELECT name AS 姓名, title AS 职位, salary AS 薪资 FROM ${table} ORDER BY salary DESC LIMIT 5`, purpose: '查询薪资最高的员工' };
  }
  if (/(新增|插入|添加|录入|新建)/.test(text)) {
    return { sql: "INSERT INTO departments (id, name, location) VALUES (5, '客服部', '广州')", purpose: '演示：新增一个部门' };
  }
  if (/(涨薪|调整.*薪|更新|修改)/.test(text)) {
    return { sql: 'UPDATE employees SET salary = salary * 1.1 WHERE department_id = 1', purpose: '演示：研发部全员涨薪 10%' };
  }
  if (/(删除|清空|移除)/.test(text)) {
    return { sql: 'DELETE FROM employee_projects WHERE project_id = 5', purpose: '演示：删除已取消项目的关联' };
  }
  return { sql: `SELECT * FROM ${table} LIMIT 10`, purpose: `浏览 ${table} 数据` };
}

function renderRows(rows, fields) {
  if (!rows?.length) return '查询成功，但没有返回任何数据。';
  const header = `| ${fields.join(' | ')} |`;
  const sep = `| ${fields.map(() => '---').join(' | ')} |`;
  const body = rows.slice(0, 8).map((r) => `| ${fields.map((f) => String(r[f] ?? '')).join(' | ')} |`).join('\n');
  return `${header}\n${sep}\n${body}`;
}

function toolNames(ctx, provider, base) {
  const tools = ctx.tools || [];
  const hit = tools.find((t) => t.providerId === provider?.id && t.base === base);
  return hit?.name || null;
}

async function demoChat(messages, options = {}) {
  const ctx = options.demoContext || {};
  const last = messages[messages.length - 1];

  // ---------- 工具结果回填 ----------
  if (last.role === 'tool') {
    const content = String(last.content || '');
    if (content.startsWith('[守卫拦截]') || content.startsWith('[权限守卫拦截]')) {
      return {
        content: `这个操作被权限守卫拦截了：${content.replace('[守卫拦截]', '').replace('[权限守卫拦截]', '').trim()}\n\n换成查询需求我可以继续。`,
        toolCalls: [],
      };
    }
    if (content.startsWith('[SQL 错误]')) {
      return {
        content: `执行遇到问题：${content.replace('[SQL 错误]', '').trim()}\n\n可以调整 SQL 条件或检查表结构后让我重试。`,
        toolCalls: [],
      };
    }
    if (content.startsWith('[未知工具]')) {
      return { content: '我尝试调用了一个当前不可用的工具，已停止。请换一种问法或先选择正确的数据源。', toolCalls: [] };
    }
    const r = parse(content);
    if (r && r.ok === false && r.error) {
      const code = r.error.code || '';
      if (code === 'GUARD_DENIED' || code === 'READONLY') {
        return {
          content: `这个操作被权限守卫拦截了：${r.error.message}\n\n换成查询需求我可以继续。`,
          toolCalls: [],
        };
      }
      if (code === 'REJECTED_BY_USER') {
        return { content: '好的，这次写操作已取消，数据没有任何改动。需要我换个方案吗？', toolCalls: [] };
      }
      return {
        content: `执行遇到问题（${code}）：${r.error.message}\n\n${r.error.retryable === false ? '该错误不可盲目重试。' : '可以调整 SQL 条件或检查表结构后让我重试。'}`,
        toolCalls: [],
      };
    }
    if (r && r.fields?.length && r.rowsPreview) {
      const extra = r.truncated ? `（结果较多，仅展示前 ${r.rowsPreview.length} 条）` : '';
      return {
        content: `查询完成，共 ${r.rowCount} 条结果${extra}：\n\n${renderRows(r.rowsPreview, r.fields)}\n\n需要我进一步分析或做其他操作吗？`,
        toolCalls: [],
      };
    }
    if (r) {
      return { content: `操作已执行成功，影响行数：**${r.changes ?? r.rowCount ?? 0}**。需要我做什么后续操作吗？`, toolCalls: [] };
    }
    return { content: '执行完成。', toolCalls: [] };
  }

  // ---------- 系统通知 ----------
  if (last.role === 'user' && String(last.content).startsWith('[系统]')) {
    const text = String(last.content);
    if (text.includes('拒绝')) return { content: '好的，这次写操作已取消，数据没有任何改动。需要我换个方案吗？', toolCalls: [] };
    if (text.includes('失败')) return { content: '这次写操作执行失败了，数据未改动。可以检查 SQL 或权限后让我重试。', toolCalls: [] };
    if (text.includes('批准')) return { content: '✅ 已按你的批准执行完成，数据已更新。', toolCalls: [] };
  }

  // ---------- 用户提问 ----------
  const question = last.role === 'user' ? last.content : lastRealUser(messages);
  const provider = pickProvider(ctx, question);
  if (!provider) {
    return { content: '当前会话还没有接入任何数据源。先把一个数据库接入进来，我就能开始工作。', toolCalls: [] };
  }

  if (/哪些表|有什么表|所有表|表列表|表结构/.test(question)) {
    const tables = provider.schema?.tables || [];
    if (!tables.length) return { content: '这个数据源暂时没有可读取的表结构。', toolCalls: [] };
    const list = tables.map((t) => `- **${t.name}**（${(t.columns || []).length} 列${t.rowCount != null ? `，${t.rowCount} 行` : ''}）`).join('\n');
    return { content: `【${provider.name}】共有 ${tables.length} 张表/视图：\n\n${list}\n\n告诉我需要查哪张表即可。`, toolCalls: [] };
  }

  const tool = toolNames(ctx, provider, 'run_sql');
  if (!tool) return { content: `【${provider.name}】没有可用的执行工具，可能连接已断开。`, toolCalls: [] };

  const gen = genSqlFor(question, provider.schema);
  if (!gen) return { content: '这个数据源暂时没有可读取的表结构。', toolCalls: [] };

  const guarded = provider.mode === 'readonly' && /^(INSERT|UPDATE|DELETE|CREATE|DROP|TRUNCATE|ALTER)/i.test(gen.sql);
  return {
    content: guarded ? `【${provider.name}】是只读模式，我尝试提交写操作，交由守卫判定。` : `已了解表结构，我来执行：${gen.purpose}`,
    toolCalls: [{
      id: `demo_${Date.now()}`,
      name: tool,
      arguments: JSON.stringify({ sql: gen.sql, purpose: gen.purpose }),
    }],
  };
}

module.exports = { demoChat };
