/**
 * mcp-facade 连接器：把 L2 的 mcp-facade 作为**唯一**数据库执行出口接进 Agent。
 *
 * 为什么单独一个文件而不是让用户手填 Provider：
 *   - mcp-facade 需要先 db.connect 拿到 sessionId，之后每条 sql.execute 都要带上它；
 *     手填 extraArgs 很容易漏，漏了就是「unknown session」这种难查的错。
 *   - deep/fast 拓扑必须映射到 db.connect 的 topology 参数（workspace-redesign §3.4），
 *     不能让 Agent 自己再维护一套连接池概念。
 *   - 凭据只在本进程内传给子进程，不写进 MCP 消息、不落日志。
 *
 * 分层：本文件属于 L5（AI 层）对 L2 的消费点，不含任何 SQL 执行语义——
 * 执行、风险分级、脱敏全部由 facade 与内核承担。
 */
const path = require('node:path');
const fs = require('node:fs');

const DEFAULT_BINARY = process.platform === 'win32' ? 'mcp-facade.exe' : 'mcp-facade';

/**
 * 解析 mcp-facade 可执行文件路径。
 * 顺序：显式配置 → 环境变量 → 工作区常见构建位置。
 * 找不到就返回 null，让调用方给出可操作的错误而不是 spawn ENOENT。
 */
function resolveBinary(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.MCP_FACADE_BIN) candidates.push(process.env.MCP_FACADE_BIN);

  // 工作区布局：<workspace>/mcp-facade/mcp-facade.exe
  const here = __dirname;
  for (let up = 0; up < 6; up += 1) {
    const base = path.resolve(here, '../'.repeat(up));
    candidates.push(path.join(base, 'mcp-facade', DEFAULT_BINARY));
    candidates.push(path.join(base, DEFAULT_BINARY));
  }
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch { /* 权限或路径异常，继续找下一个 */ }
  }
  return null;
}

/**
 * 构造一条 kind:'mcp' 的 Provider 定义，指向 mcp-facade。
 *
 * @param {object} opts
 * @param {string} [opts.binary]  mcp-facade 可执行文件路径
 * @param {string} opts.dsn       连接串（凭据只经 stdio 传给子进程）
 * @param {string} [opts.kind]    引擎；省略时由 facade 从 dsn 推断
 * @param {'fast'|'deep'} [opts.topology='fast']
 * @param {string} [opts.dialect] 供 Agent 提示用；不参与执行
 * @param {string} [opts.name]
 * @param {'readonly'|'readwrite'} [opts.mode='readwrite']
 */
function buildProvider(opts = {}) {
  const binary = resolveBinary(opts.binary);
  if (!binary) {
    throw new Error(
      '找不到 mcp-facade 可执行文件。先构建：cd mcp-facade && go build -o mcp-facade.exe ./cmd/mcp-facade，'
      + '或用 MCP_FACADE_BIN / binary 指定路径。',
    );
  }
  if (!opts.dsn) throw new Error('buildProvider 需要 dsn');

  const topology = opts.topology === 'deep' ? 'deep' : 'fast';
  const id = opts.id || `facade-${topology}-${Math.random().toString(36).slice(2, 10)}`;

  return {
    id,
    name: opts.name || `mcp-facade (${topology})`,
    kind: 'mcp',
    type: 'mcp',
    transport: 'stdio',
    dialect: opts.dialect || opts.kind || 'unknown',
    mode: opts.mode || 'readwrite',
    config: {
      transport: 'stdio',
      cmd: binary,
      args: [],
      // 执行工具固定为 facade 的 sql.execute：它是唯一带风险门禁的写入口。
      tool: 'sql.execute',
      sqlParam: 'sql',
      // db.connect 的参数；sessionId 在连接后由 attachSession 回填。
      connectArgs: {
        dsn: opts.dsn,
        kind: opts.kind || '',
        topology,
        name: opts.name || '',
      },
    },
    options: {},
    guard: {},
  };
}

module.exports = { buildProvider, resolveBinary, DEFAULT_BINARY };
