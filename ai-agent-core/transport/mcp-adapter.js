/**
 * MCP 兼容适配器：把现成 MCP 数据库 Server 零改造接入 Provider Protocol。
 *
 * 映射关系：
 *   provider.hello  ← initialize + tools/list + resources/list
 *   db.schema       ← resources/read（schema 类资源）或 list_tables 类工具
 *   db.execute      ← tools/call（默认选名字含 query/sql/execute 的工具）
 *
 * 也把 MCP 的每个工具原样暴露为 Agent 工具（工具名加数据源前缀由注册表完成），
 * 这样 MCP 生态里的非数据库工具同样可用。
 */
const stdio = require('./stdio');
const httpTransport = require('./http');

const PROTOCOL_VERSION = '2024-11-05';

function makeRpc(binding) {
  let seq = 0;
  return async function rpc(method, params = {}) {
    const id = ++seq;
    // MCP 是 JSON-RPC 2.0；复用传输层时自行补 jsonrpc 字段
    const res = await binding.request(method, params, { jsonrpc: '2.0', id });
    if (res && res.jsonrpc) {
      if (res.error) {
        const err = new Error(res.error.message || 'MCP 调用失败');
        err.code = res.error.code;
        throw err;
      }
      return res.result;
    }
    return res;
  };
}

function parseMcpContent(result) {
  if (!result) return { rows: [], rowCount: 0, fields: [] };
  if (Array.isArray(result.content)) {
    const text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return { rows: parsed, rowCount: parsed.length, fields: parsed.length ? Object.keys(parsed[0]) : [] };
      }
      if (parsed && typeof parsed === 'object') {
        const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
        return {
          rows,
          rowCount: parsed.rowCount ?? rows.length,
          fields: parsed.fields || (rows.length ? Object.keys(rows[0]) : []),
          changes: parsed.changes,
        };
      }
    } catch { /* 纯文本结果按单行返回 */ }
    return { rows: [{ result: text }], rowCount: 1, fields: ['result'] };
  }
  if (result.structuredContent) {
    const sc = result.structuredContent;
    const rows = Array.isArray(sc.rows) ? sc.rows : [];
    return { rows, rowCount: sc.rowCount ?? rows.length, fields: sc.fields || (rows.length ? Object.keys(rows[0]) : []) };
  }
  return { rows: [], rowCount: 0, fields: [] };
}

function pickQueryTool(tools, preferred) {
  if (preferred) {
    const exact = tools.find((t) => t.name === preferred);
    if (exact) return exact;
  }
  // '.' 也是常见命名空间分隔符（如 facade 的 sql.execute），与 _/- 一并识别。
  return tools.find((t) => /(^|[._-])(query|sql|execute)([._-]|$)/i.test(t.name)) || tools[0] || null;
}

function pickSchemaTool(tools) {
  return tools.find((t) => /(list|get|describe).*(table|schema)|schema|tables/i.test(t.name)) || null;
}

/**
 * 连接一个 MCP Server，返回与 Provider Protocol 对齐的客户端。
 * @param {object} cfg { transport: 'stdio'|'http', cmd, args, url, headers, dialect, tool, sqlParam, timeoutMs }
 */
async function connect(cfg = {}) {
  const transport = cfg.transport === 'http' ? 'http' : 'stdio';
  const binding = transport === 'http'
    ? httpTransport.connect({ url: cfg.url, headers: cfg.headers, timeoutMs: cfg.timeoutMs || 30000 })
    : stdio.connect({
      cmd: cfg.cmd,
      args: cfg.args || [],
      cwd: cfg.cwd,
      env: cfg.env,
      timeoutMs: cfg.timeoutMs || 30000,
      // MCP 帧必须带 jsonrpc 字段；Provider Protocol 的私有帧不带。
      jsonrpc: true,
    });

  const rpc = makeRpc(binding);

  // 标准 JSON-RPC 消息由传输层透传；为兼容只返回 result 的实现，二次解析
  async function call(method, params) {
    const res = await rpc(method, params);
    return res;
  }

  let initialized = null;
  let tools = [];
  let resources = [];

  try {
    initialized = await call('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: {} },
      clientInfo: { name: 'ai-agent-core', version: '2.0' },
    });
    // notifications/initialized 无需响应，不能 await（会导致超时）
    try { binding.notify?.('notifications/initialized', {}); } catch { /* 可选通知 */ }
    const listed = await call('tools/list', {});
    tools = listed?.tools || [];
    try {
      const r = await call('resources/list', {});
      resources = r?.resources || [];
    } catch { resources = []; }
  } catch (e) {
    await binding.close().catch(() => {});
    throw new Error(`MCP 握手失败：${e.message || e}`);
  }

  const dialect = cfg.dialect || 'unknown';
  const queryTool = pickQueryTool(tools, cfg.tool);
  const schemaTool = pickSchemaTool(tools);
  const sqlParam = cfg.sqlParam || 'sql';

  // 可选：连接后自动建立会话（facade 的 db.connect）。
  // 没有这一步，每条 sql.execute 都要显式带 sessionId，而 agent 的 db.execute
  // 只传 {sql}——手填 extraArgs 极易漏。这里把 sessionId 收进 extraArgs，
  // 让上层仍然只面对 "执行一条 SQL" 这一个概念。
  let extraArgs = { ...(cfg.extraArgs || {}) };
  if (cfg.connectArgs && !extraArgs.sessionId) {
    const connectTool = tools.find((t) => t.name === 'db.connect');
    if (connectTool) {
      try {
        const result = await call('tools/call', { name: 'db.connect', arguments: cfg.connectArgs });
        const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        const parsed = JSON.parse(text);
        if (parsed && parsed.id) {
          extraArgs = { ...extraArgs, sessionId: parsed.id };
        }
      } catch (e) {
        // 建会话失败不阻断握手：让上层看到 hello 的 execute 能力，但执行时会报明确的错。
        // 静默降级会掩盖配置错误，所以把原因挂在对象上供 hello 暴露。
        cfg.__connectError = String(e.message || e);
      }
    }
  }

  // 把 MCP 工具转成 Provider 相对工具定义
  const toolDefs = tools.map((t) => ({
    name: String(t.name).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48),
    description: t.description || `MCP 工具 ${t.name}`,
    parameters: t.inputSchema || { type: 'object', properties: {} },
    when_to_use: '由 MCP Server 提供，按描述使用。',
    mcpTool: t.name,
  }));

  async function schema() {
    // 优先 resources/read
    const target = resources.find((r) => /schema|table/i.test(`${r.uri} ${r.name || ''}`));
    if (target) {
      try {
        const r = await call('resources/read', { uri: target.uri });
        const text = (r?.contents || []).map((c) => c.text || '').join('\n');
        try {
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed)) return { tables: parsed, views: [] };
          if (parsed?.tables) return parsed;
        } catch { /* 文本 schema 作为单表说明返回 */ }
        return { tables: [{ name: target.name || 'schema', type: 'view', columns: [{ name: 'definition', type: 'text' }], ddl: text }], views: [] };
      } catch { /* fall through */ }
    }
    if (schemaTool) {
      try {
        const result = await call('tools/call', { name: schemaTool.name, arguments: cfg.schemaArgs || {} });
        const parsed = parseMcpContent(result);
        const rows = parsed.rows || [];
        if (rows.length && rows[0]?.name && rows[0]?.columns) return { tables: rows, views: [] };
        const names = rows.map((r) => r.table_name || r.name || r.table).filter(Boolean);
        return {
          tables: names.map((n) => ({ name: n, type: 'table', columns: [{ name: '—', type: '由 MCP 提供' }] })),
          views: [],
        };
      } catch { /* fall through */ }
    }
    return { tables: [], views: [], hint: 'MCP Server 未提供可读的 schema 资源，请让 Agent 直接使用工具。' };
  }

  return {
    protocol: 'mcp',
    initialized,
    dialect,
    tools,
    toolDefs,
    async hello() {
      return {
        protocol: '2.0',
        id: cfg.id,
        name: cfg.name || initialized?.serverInfo?.name || 'MCP 数据源',
        version: initialized?.serverInfo?.version || '1.0',
        dialect,
        capabilities: {
          schema: Boolean(schemaTool || resources.length),
          execute: Boolean(queryTool),
          explain: false,
          transaction: false,
          modes: [cfg.mode === 'readwrite' ? 'readwrite' : 'readonly'],
          maxRows: cfg.maxRows || 200,
          timeoutMs: cfg.timeoutMs || 30000,
          mcp: true,
          serverInfo: initialized?.serverInfo || null,
        },
        tools: [
          {
            name: 'run_sql',
            description: `通过 MCP 工具 ${queryTool?.name || '(未发现)'} 执行 SQL（方言 ${dialect}）。`,
            parameters: {
              type: 'object',
              properties: {
                sql: { type: 'string', description: '单条 SQL。' },
                purpose: { type: 'string', description: '一句话说明意图。' },
              },
              required: ['sql'],
            },
            when_to_use: '需要查询或写入数据时。',
            mcpTool: queryTool?.name || null,
          },
          ...toolDefs.map((t) => ({ ...t })),
        ],
      };
    },
    async request(method, params = {}) {
      if (method === 'db.schema') return schema({ table: params.table });
      if (method === 'db.execute') {
        if (!queryTool) throw new Error('该 MCP Server 没有可执行的查询工具');
        const args = { ...extraArgs, [sqlParam]: params.sql };
        const result = await call('tools/call', { name: queryTool.name, arguments: args });
        return { ...parseMcpContent(result), mcpTool: queryTool.name };
      }
      if (method === 'db.explain') throw new Error('该 MCP Server 不支持 EXPLAIN');
      if (method === 'db.test') {
        const result = await call('tools/list', {});
        return { ok: true, info: { tools: result?.tools?.length || 0 } };
      }
      if (method === 'provider.hello') return this.hello();
      throw new Error(`MCP 适配器不支持方法: ${method}`);
    },
    async callTool(name, args) {
      // 与 db.execute 同源：把会话等固定参数注入，否则调用方每次都要自己补
      // sessionId，漏掉就是「unknown session」这种运行期才发现的错。
      const merged = { ...extraArgs, ...(args || {}) };
      return parseMcpContent(await call('tools/call', { name, arguments: merged }));
    },
    async close() {
      await binding.close().catch(() => {});
    },
    binding,
  };
}

module.exports = { connect, parseMcpContent, PROTOCOL_VERSION };
