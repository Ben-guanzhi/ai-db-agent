/**
 * 只读 MCP Server 门面（批次 5）：供外部 AI 工具（Claude Desktop / Cursor / VivaStudio / 其他 MCP 宿主）
 * 挂载本 Agent 的数据能力。
 *
 * 传输与协议：
 *  - 实现标准 MCP `2024-11-05`（兼容客户端声明更新的 protocolVersion，响应中回显 `2024-11-05`）的 JSON-RPC 2.0 消息；
 *  - 同一 `handleMcpMessage(msg)` 同时驱动 stdio 行协议（`mcp-server-stdio.js`）与 Streamable HTTP
 *    无状态端点（主服务挂载 `POST /mcp`，请求头可带 `Authorization: Bearer <token>`）；
 *  - `notifications/*` 不返回响应体（stdio 不输出帧，HTTP 返回 202）。
 *
 * 只读安全契约（三道防线，绝不因 MCP 调用而执行写操作或触发写确认）：
 *  1. 工具暴露最小面：仅 `list_data_sources`、`query_database`、`describe_schema`、`ask_agent` 四个工具；
 *     绝不暴露底层 `execute` / `confirm_write` / `drop_*` / 管理类写工具。
 *  2. SQL 双重守卫：`query_database` 与 `ask_agent` 先过 GuardPipeline `mode:'readonly', confirmWrites:false`，
 *     并**额外硬性要求 `verdict.kind === 'query'`**（纯 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN/只读 PRAGMA 查询），
 *     `session`（如 SET / USE）、`write`、`ddl`、`blocked`、`unknown` 一律直接拒绝，不存在令牌旁路；
 *     传给 `facade.execute` 的参数也是 `mode:'readonly'` + `kind:'query'`（Provider 层 readOnly 分支二次拒绝非查询）。
 *  3. `ask_agent`（委托自然语言问题给本 Agent 只读分析）使用 `mode:'readonly'` 包装的 facade 副本，
 *     且强制 `confirmMode:'agent'` 下也无法放行非 query——所有 facade 均已包装为只允许 `kind==='query'`。
 */
const { pipeline } = require('../registry/guard-pipeline');
const audit = require('../infra/audit');
const { runAgentTurn } = require('../core/agent-loop');

const MCP_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'ai-db-agent-readonly-mcp', version: '2.0.0' };

const TOOL_DEFS = [
  {
    name: 'list_data_sources',
    description: '列出当前 Agent 已连接并可用的数据源（只读列表，含名称、方言、权限模式说明；SQL 执行一律被本门面限制为纯查询）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'query_database',
    description: '在指定数据源执行一条只读 SQL 查询（SELECT / WITH 等纯查询语句；INSERT/UPDATE/DELETE/DDL/SET 一律拒绝）。自动注入行数上限保护。',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: '只读 SQL 查询语句' },
        providerId: { type: 'string', description: '目标数据源 id；只有一个在线数据源时可省略' },
        maxRows: { type: 'number', description: '最大返回行数（默认 200，受服务端安全上限约束）' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'describe_schema',
    description: '获取指定数据源的库表结构 Schema（表名、字段、类型、主键等），用于编写正确的 SQL。',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', description: '目标数据源 id；只有一个在线数据源时可省略' },
        table: { type: 'string', description: '可选：只查看某一张表的详细结构' },
      },
      required: [],
    },
  },
  {
    name: 'ask_agent',
    description: '把一个自然语言数据问题委托给 ai-db-agent 的只读分析 Agent（自动读取 Schema、生成并执行只读 SQL、核对结果后给出文字结论）。适合需要多步探索的问题。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '自然语言数据问题' },
        providerId: { type: 'string', description: '可选：限定使用哪个数据源' },
      },
      required: ['question'],
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function textContent(obj, isError = false) {
  return {
    content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }],
    ...(typeof obj === 'object' && obj !== null ? { structuredContent: obj } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

/** 把任意 facade 包装成严格只允许 `kind === 'query'` 的只读 facade（用于 ask_agent 子轮） */
function makeStrictReadonlyFacade(facade) {
  const wrapped = Object.create(facade);
  Object.defineProperty(wrapped, 'mode', { value: 'readonly', enumerable: true });
  Object.defineProperty(wrapped, 'execute', {
    value: async function mcpReadonlyExecute(params = {}) {
      const verdict = await pipeline.run({
        sql: String(params.sql || ''),
        provider: facade,
        mode: 'readonly',
        purpose: params.purpose || 'MCP 只读门面查询',
        confirmWrites: false,
        maxRows: Number(params.maxRows || 200),
      });
      if (!verdict.allowed || verdict.kind !== 'query') {
        const err = new Error(verdict.allowed ? 'MCP 只读门面仅允许纯查询 SELECT，拒绝非查询语句' : verdict.reason);
        err.code = 'MCP_READONLY_DENIED';
        throw err;
      }
      const res = await facade.execute({
        ...params,
        sql: verdict.effectiveSql,
        kind: 'query',
        mode: 'readonly',
        skipConfirm: true,
        checkedHooks: verdict.checkedHooks,
        actor: 'mcp_client',
      });
      return res;
    },
    enumerable: true,
  });
  return wrapped;
}

/**
 * 创建只读 MCP Server 实例。
 * @param {object} deps
 * @param {object} deps.manager ProviderManager 实例（提供 list() / facades([ids]) / getFacade(id)）
 * @param {string} [deps.token] 可选 HTTP Bearer 鉴权令牌（stdio 不需要）
 * @param {Function} [deps.runTurnImpl] 测试注入用 runAgentTurn 替代函数
 */
function createReadonlyMcpServer({ manager, token = null, runTurnImpl = null } = {}) {
  if (!manager) throw new Error('createReadonlyMcpServer 需要 manager');

  function onlineFacades() {
    return manager.facades();
  }

  function resolveFacade(providerId) {
    const all = onlineFacades();
    if (providerId) {
      const found = all.find((f) => f.id === providerId);
      if (!found) throw Object.assign(new Error(`数据源 ${providerId} 不在线或不存在`), { code: 'PROVIDER_NOT_FOUND' });
      return found;
    }
    if (all.length === 1) return all[0];
    if (!all.length) throw Object.assign(new Error('当前没有已连接的数据源'), { code: 'NO_PROVIDER' });
    throw Object.assign(new Error(`当前有 ${all.length} 个在线数据源，请通过 providerId 指定目标（可选：${all.map((f) => f.id).join(', ')}）`), { code: 'AMBIGUOUS_PROVIDER' });
  }

  async function callTool(name, args = {}) {
    if (name === 'list_data_sources') {
      const items = manager.list().map((p) => ({
        id: p.id, name: p.name, dialect: p.dialect, kind: p.kind, status: p.status,
        configuredMode: p.mode || 'unknown',
        mcpAccessMode: 'readonly_query_only',
      }));
      return textContent({ dataSources: items, count: items.length });
    }

    if (name === 'query_database') {
      const sql = String(args.sql || '').trim();
      if (!sql) return textContent({ error: 'sql 参数不能为空' }, true);
      let facade;
      try { facade = resolveFacade(args.providerId); } catch (e) { return textContent({ error: e.message, code: e.code }, true); }
      const maxRows = Math.max(1, Math.min(Number(args.maxRows) || 200, 1000));
      const verdict = await pipeline.run({
        sql,
        provider: facade,
        mode: 'readonly',
        purpose: '外部 MCP 客户端只读查询',
        confirmWrites: false,
        maxRows,
      });
      // 硬约束：不仅 pipeline 放行，而且必须 kind === 'query'（彻底封死 session/USE/SET 与一切写类型）
      if (!verdict.allowed || verdict.kind !== 'query') {
        const reason = verdict.allowed
          ? `MCP 只读门面仅允许纯查询（SELECT/WITH/SHOW/DESCRIBE/EXPLAIN），拒绝 ${verdict.kind} 类型语句`
          : verdict.reason;
        audit.record({ actor: 'mcp_client', providerId: facade.id, action: 'mcp_query_denied', sql, ok: false, error: reason });
        return textContent({ allowed: false, error: reason, kind: verdict.kind }, true);
      }
      try {
        const result = await facade.execute({
          sql: verdict.effectiveSql,
          kind: 'query',
          mode: 'readonly',
          skipConfirm: true,
          checkedHooks: verdict.checkedHooks,
          purpose: '外部 MCP 客户端只读查询',
          actor: 'mcp_client',
        });
        audit.record({ actor: 'mcp_client', providerId: facade.id, action: 'mcp_query', sql: verdict.effectiveSql, ok: true });
        return textContent({
          providerId: facade.id,
          columns: result?.columns || result?.fields || [],
          rows: result?.rows || [],
          rowCount: result?.rowCount ?? (result?.rows?.length || 0),
          truncated: Boolean(result?.truncated),
          effectiveSql: verdict.effectiveSql,
        });
      } catch (e) {
        audit.record({ actor: 'mcp_client', providerId: facade.id, action: 'mcp_query', sql: verdict.effectiveSql, ok: false, error: String(e.message || e) });
        return textContent({ error: String(e.message || e), code: e.code || 'EXEC_ERROR' }, true);
      }
    }

    if (name === 'describe_schema') {
      let facade;
      try { facade = resolveFacade(args.providerId); } catch (e) { return textContent({ error: e.message, code: e.code }, true); }
      try {
        const schema = await facade.schema({ table: args.table || undefined });
        return textContent({ providerId: facade.id, dialect: facade.dialect, ...schema });
      } catch (e) {
        return textContent({ error: String(e.message || e) }, true);
      }
    }

    if (name === 'ask_agent') {
      const question = String(args.question || '').trim();
      if (!question) return textContent({ error: 'question 参数不能为空' }, true);
      const pool = args.providerId
        ? (() => { try { return [resolveFacade(args.providerId)]; } catch { return []; } })()
        : onlineFacades();
      if (!pool.length) return textContent({ error: '没有可用的在线数据源' }, true);
      const readonlyPool = pool.map(makeStrictReadonlyFacade);
      const ephemeralSession = {
        id: `mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        history: [], pending: null, pendingQueue: [], turns: 0,
      };
      try {
        const res = await (runTurnImpl || runAgentTurn)({
          session: ephemeralSession,
          question: `${question}\n（注意：你当前处于外部 MCP 只读门面模式，严禁尝试修改数据。）`,
          providers: readonlyPool,
          confirmMode: 'agent',
        });
        const ok = res.status === 'done' || !res.status || res.status === 'ok';
        audit.record({ actor: 'mcp_client', action: 'mcp_ask_agent', ok, error: ok ? undefined : (res.status || 'status_error') });
        return textContent({
          status: res.status,
          answer: res.answer || '',
          traceSummary: (res.trace || []).filter((t) => t.type === 'query').map((t) => String(t.payload || '').slice(0, 160)),
        }, !ok);
      } catch (e) {
        return textContent({ error: String(e.message || e) }, true);
      }
    }

    throw Object.assign(new Error(`未知工具：${name}`), { code: -32602 });
  }

  /**
   * 处理单条 JSON-RPC 消息。返回：
   *  - 响应对象（请求有 id 时）或 null（通知消息）。
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg?.id !== undefined ? rpcError(msg.id, -32600, 'Invalid Request: 需要 JSON-RPC 2.0 消息与 method') : null;
    }
    const { id, method, params = {} } = msg;
    const isNotification = id === undefined || id === null;

    if (method.startsWith('notifications/')) return null;

    try {
      switch (method) {
        case 'initialize':
          return rpcResult(id, {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
            serverInfo: SERVER_INFO,
          });

        case 'ping':
          return rpcResult(id, {});

        case 'tools/list':
          return rpcResult(id, { tools: TOOL_DEFS });

        case 'tools/call': {
          if (typeof params.name !== 'string') return rpcError(id, -32602, 'tools/call 需要 params.name');
          const out = await callTool(params.name, params.arguments || {});
          return rpcResult(id, out);
        }

        case 'resources/list': {
          const resources = onlineFacades().map((f) => ({
            uri: `schema://${f.id}`,
            name: `${f.name} schema`,
            description: `${f.dialect} 数据源表结构 Schema`,
            mimeType: 'application/json',
          }));
          return rpcResult(id, { resources });
        }

        case 'resources/read': {
          const uri = String(params.uri || '');
          const m = /^schema:\/\/([^/]+)$/.exec(uri);
          if (!m) return rpcError(id, -32602, `不支持的资源 URI：${uri}（支持 schema://<providerId>）`);
          const facade = onlineFacades().find((f) => f.id === m[1]);
          if (!facade) return rpcError(id, -32602, `资源对应的数据源不在线：${m[1]}`);
          const schema = await facade.schema({});
          return rpcResult(id, {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(schema, null, 2) }],
          });
        }

        default:
          if (isNotification) return null;
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      if (isNotification) return null;
      return rpcError(id, typeof e.code === 'number' ? e.code : -32603, String(e.message || e));
    }
  }

  /** 处理 JSON 文本或 JSON 字符串数组（支持 JSON-RPC batch），解析失败返回 -32700 */
  async function handleRaw(rawBody) {
    let parsed;
    try {
      parsed = typeof rawBody === 'string' || Buffer.isBuffer(rawBody) ? JSON.parse(String(rawBody)) : rawBody;
    } catch {
      return rpcError(null, -32700, 'Parse error: 非法 JSON');
    }
    if (Array.isArray(parsed)) {
      const out = [];
      for (const item of parsed) {
        const r = await handleMessage(item);
        if (r) out.push(r);
      }
      return out.length ? out : null;
    }
    return handleMessage(parsed);
  }

  /** 校验 HTTP 请求的 Bearer token（未配置 token 时允许本机回环免密；配置了则强制校验） */
  function checkHttpAuth(headers = {}) {
    if (!token) return true;
    const auth = String(headers.authorization || headers.Authorization || '');
    return auth === `Bearer ${token}`;
  }

  return { handleMessage, handleRaw, checkHttpAuth, token, TOOL_DEFS, MCP_PROTOCOL_VERSION };
}

module.exports = { createReadonlyMcpServer, MCP_PROTOCOL_VERSION, SERVER_INFO, TOOL_DEFS };
