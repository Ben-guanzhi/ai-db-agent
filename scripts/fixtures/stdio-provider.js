/**
 * stdio Provider 测试夹具：实现 Provider Protocol，按行收发 JSON。
 * 用法: node scripts/fixtures/stdio-provider.js <sqlite-file>
 */
const path = require('node:path');
const sqlite = require('../../providers/sqlite');

const file = process.argv[2] || path.join(__dirname, '..', '..', 'data', 'demo.sqlite');
const provider = sqlite.create({
  id: 'stdio_fixture',
  name: 'stdio 测试源',
  connection: { database: file },
  mode: 'readonly',
  options: { maxRows: 50 },
});

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg.id) continue;
    provider.handle(msg).then((reply) => {
      process.stdout.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
    });
  }
});

process.stdin.on('end', () => process.exit(0));
