// 回归：facade 的 sql.execute 使用点号命名空间，MCP 适配器必须能自动发现。
// 直接读源码断言正则（pickQueryTool 未导出），避免起子进程。
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../ai-agent-core/transport/mcp-adapter.js', import.meta.url), 'utf8');
assert.match(src, /\[\._-\]/, 'pickQueryTool 正则应把 . 作为命名空间分隔符');
console.log('OK: MCP 适配器识别点号命名空间（sql.execute）');
