/**
 * 最小 MCP Server 测试夹具（stdio，JSON-RPC 2.0 按行）。
 * 用于验证 MCP 兼容适配器：initialize / tools/list / tools/call / resources/list / resources/read。
 */
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin });

const SCHEMA = {
  tables: [
    { name: 'orders', type: 'table', columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'amount', type: 'REAL' }] },
  ],
};

const TOOLS = [
  {
    name: 'query',
    description: '执行一条只读 SQL 并返回 JSON 行集',
    inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
  },
  {
    name: 'list_tables',
    description: '列出表',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg.id) return; // 通知无需响应
  switch (msg.method) {
    case 'initialize':
      return send(msg.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'mcp-fixture', version: '1.0.0' },
      });
    case 'tools/list':
      return send(msg.id, { tools: TOOLS });
    case 'resources/list':
      return send(msg.id, { resources: [{ uri: 'schema://main', name: 'schema', mimeType: 'application/json' }] });
    case 'resources/read':
      return send(msg.id, { contents: [{ uri: 'schema://main', mimeType: 'application/json', text: JSON.stringify(SCHEMA) }] });
    case 'tools/call': {
      const name = msg.params?.name;
      if (name === 'list_tables') {
        return send(msg.id, { content: [{ type: 'text', text: JSON.stringify({ rows: [{ name: 'orders' }], fields: ['name'] }) }] });
      }
      const sql = String(msg.params?.arguments?.sql || '');
      if (!/^\s*select/i.test(sql)) {
        return send(msg.id, { content: [{ type: 'text', text: '只读 MCP 夹具只接受 SELECT' }], isError: true });
      }
      const rows = [{ id: 1, amount: 120.5 }, { id: 2, amount: 99.0 }];
      return send(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ rows, rowCount: rows.length, fields: ['id', 'amount'] }) }],
      });
    }
    default:
      return sendError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
});
