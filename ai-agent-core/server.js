/**
 * AI 数据库管家 v2 —— 服务入口
 * Agent Core + 拓扑 A（Hub）/ 拓扑 B（SDK 回调）+ 静态前端
 */
const express = require('express');
const path = require('node:path');

const configStore = require('./infra/config');
const { manager } = require('./registry/provider-manager');
const { buildHubRoutes } = require('./api/hub-routes');
const { buildEmbedRoutes } = require('./api/embed-routes');
const events = require('./api/events').events;
const { createReadonlyMcpServer } = require('./api/mcp-server');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

async function createApp() {
  await manager.init();

  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // 数据源事件 → SSE（schema_changed / conn_lost / mode_changed）
  manager.onEvent((event) => {
    events.publish('*', { type: 'provider_event', ...event });
    events.publish('providers', { type: 'provider_event', ...event });
  });

  app.use('/api', buildHubRoutes());
  app.use('/agent', buildEmbedRoutes());

  // 只读 MCP Server 门面（Streamable HTTP 无状态模式，供 Claude / Cursor / 外部 Agent 挂载）
  // 支持可选 MCP_HTTP_TOKEN（未配置时仅监听 127.0.0.1 本机回环访问）
  const mcpServer = createReadonlyMcpServer({
    manager,
    token: process.env.MCP_HTTP_TOKEN || null,
  });
  app.post('/mcp', async (req, res) => {
    if (!mcpServer.checkHttpAuth(req.headers)) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: 需要有效的 Bearer token' } });
    }
    try {
      const resp = await mcpServer.handleRaw(req.body);
      if (resp === null || resp === undefined) return res.status(202).end();
      return res.json(resp);
    } catch (e) {
      return res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(e.message || e) } });
    }
  });
  // Streamable HTTP GET 端点用于 SSE 长连接监听；本门面为无状态请求-响应模式，明确返回 405 符合 MCP 规范
  app.get('/mcp', (_req, res) => {
    res.status(405).json({ error: '本只读 MCP 端点为无状态 Streamable HTTP（请使用 POST /mcp 或 stdio 模式）' });
  });

  // 健康检查（拓扑 B 客户端探测用）
  app.get('/health', (req, res) => {
    res.json({ ok: true, version: '2.0.0', providers: manager.list().filter((p) => p.status === 'online').length });
  });

  app.use(express.static(PUBLIC_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/agent')) return next();
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  return { app, manager };
}

async function start(port = Number(process.env.PORT || 3820)) {
  const { app } = await createApp();
  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      console.log(`AI 数据库管家 v2 已启动: http://127.0.0.1:${actual}`);
      console.log(`  拓扑 A（Hub）:  /api/providers · /api/chat · /api/events`);
      console.log(`  拓扑 B（SDK）:  /agent/chat · /agent/clients`);
      console.log(`  数据目录:       ${configStore.DATA_DIR}`);
      resolve({ server, port: actual });
    });
  });
}

if (require.main === module) {
  start().catch((e) => {
    console.error('启动失败:', e);
    process.exit(1);
  });
}

module.exports = { createApp, start, PUBLIC_DIR };
