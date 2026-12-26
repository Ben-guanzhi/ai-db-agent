#!/usr/bin/env node
/**
 * ai-db-agent 只读 MCP Server · stdio 入口
 *
 * 供 Claude Desktop / Cursor / VivaStudio / 任意标准 MCP stdio 宿主挂载：
 *   {
 *     "mcpServers": {
 *       "ai-db-agent": {
 *         "command": "node",
 *         "args": ["D:/tools/db/ai-db-agent/ai-agent-core/mcp-server-stdio.js"]
 *       }
 *     }
 *   }
 *
 * 行为约定（严格 MCP stdio 规范）：
 *  - 标准输入按**换行分隔的 JSON（NDJSON）**逐行读取（兼容 LSP Content-Length 帧自动降级提示，不输出非协议文本到 stdout）；
 *  - 标准输出只写 JSON-RPC 响应行，日志与诊断一律写 stderr，绝不污染 stdout 协议流；
 *  - 启动时初始化 ProviderManager（复用 data/config.json 中已配置的数据源，在线挂载），随后进入只读服务循环。
 */
const readline = require('node:readline');
const { manager } = require('./registry/provider-manager');
const { createReadonlyMcpServer } = require('./api/mcp-server');

async function main() {
  await manager.init();
  const server = createReadonlyMcpServer({
    manager,
    token: null, // stdio 本身由宿主进程权限隔离，无网络暴露
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve(); // 串行处理保证有依赖关系的请求顺序（如 initialize → tools/call）

  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    chain = chain.then(async () => {
      const resp = await server.handleRaw(text);
      if (resp !== null && resp !== undefined) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    }).catch((e) => {
      process.stderr.write(`[ai-db-agent-mcp] 处理帧异常: ${e.message || e}\n`);
    });
  });

  rl.on('close', async () => {
    await chain.catch(() => {});
    try { await manager.shutdown?.(); } catch { /* ignore */ }
    process.exit(0);
  });
}

main().catch((e) => {
  process.stderr.write(`[ai-db-agent-mcp] 启动失败: ${e.stack || e}\n`);
  process.exit(1);
});
