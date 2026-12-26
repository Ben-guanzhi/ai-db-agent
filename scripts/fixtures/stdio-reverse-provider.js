/**
 * 批次 5 双向 stdio 反向请求测试夹具：
 * 一个最小 stdio Provider，除了正常响应宿主请求外，还会主动向宿主发起反向请求（带 method + id）。
 * 支持的自定义测试方法（供测试驱动）：
 *   - test.askHost { hostMethod, params, timeoutMs? } → 子进程向宿主发送 { id: revId, method: hostMethod, params }，等待宿主回包后把结果作为本方法的 result 返回给宿主。
 */
const path = require('node:path');
const sqlite = require('../../providers/sqlite');

const dbFile = process.argv[2];
const provider = sqlite.create({
  id: 'rev_fixture',
  name: '双向请求测试源',
  connection: { database: dbFile },
  mode: 'readonly',
  options: { maxRows: 50 },
});

let outSeq = 9000;
const pendingHostCalls = new Map();
let lineBuf = '';
process.stdin.setEncoding('utf8');

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function callHost(hostMethod, params = {}) {
  const id = `rev_${++outSeq}`;
  return new Promise((resolve) => {
    pendingHostCalls.set(id, resolve);
    send({ id, method: hostMethod, params });
  });
}

process.stdin.on('data', (chunk) => {
  lineBuf += chunk;
  for (;;) {
    const nl = lineBuf.indexOf('\n');
    if (nl === -1) break;
    const line = lineBuf.slice(0, nl).trim();
    lineBuf = lineBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }

    // 宿主对我们主动请求的响应（有 id 无 method）
    if (!msg.method && msg.id !== undefined && pendingHostCalls.has(msg.id)) {
      pendingHostCalls.get(msg.id)(msg.error ? { __error: msg.error } : msg.result);
      pendingHostCalls.delete(msg.id);
      continue;
    }

    if (msg.method === 'test.askHost') {
      (async () => {
        const p = msg.params || {};
        const res = await callHost(p.hostMethod, p.params || {});
        send({ id: msg.id, result: { hostReply: res } });
      })();
      continue;
    }

    if (!msg.id) continue;
    provider.handle(msg).then((reply) => send({ id: msg.id, ...reply }));
  }
});
process.stdin.on('end', () => process.exit(0));
