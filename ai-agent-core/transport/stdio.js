/**
 * stdio 子进程传输绑定：每 Provider 一个进程，按行收发 JSON（与 MCP stdio 一致）。
 * 子进程只需实现 Provider Protocol 的 {method, params, id} / {id, result|error} 消息。
 */
const { spawn } = require('node:child_process');

function connect({ cmd, args = [], cwd, env, timeoutMs = 30000, shell = process.platform === 'win32', jsonrpc = false }) {
  if (!cmd) throw new Error('stdio 传输缺少 cmd');

  const proc = spawn(cmd, args, {
    cwd: cwd || undefined,
    env: { ...process.env, ...(env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell,
  });

  const pending = new Map();
  let seq = 0;
  let buffer = '';
  let closed = false;
  let stderrTail = '';

  proc.on('error', (e) => {
    for (const [, p] of pending) p.reject(new Error(`stdio 进程启动失败: ${e.message}`));
    pending.clear();
  });

  proc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });

  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || 'Provider 返回错误');
          err.code = msg.error.code;
          p.reject(err);
        } else {
          p.resolve(msg.result);
        }
      }
    }
  });

  proc.on('exit', (code) => {
    closed = true;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`stdio Provider 进程已退出（code=${code}）${stderrTail ? `: ${stderrTail.slice(-200)}` : ''}`));
    }
    pending.clear();
  });

  return {
    kind: 'stdio',
    request(method, params = {}) {
      if (closed) return Promise.reject(new Error('stdio Provider 进程已关闭'));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`stdio Provider 调用超时（${method}）`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        // MCP 是 JSON-RPC 2.0，帧里必须有 "jsonrpc":"2.0"；Provider Protocol 的
        // 私有帧没有这个字段。默认不写以保持既有 stdio Provider 兼容，
        // 由 mcp 适配器显式开启。
        const frame = jsonrpc ? { jsonrpc: '2.0', id, method, params } : { id, method, params };
        proc.stdin.write(`${JSON.stringify(frame)}\n`);
      });
    },
    notify(method, params = {}) {
      if (closed) return;
      const frame = jsonrpc ? { jsonrpc: '2.0', method, params } : { method, params };
      proc.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    async close() {
      if (closed) return;
      closed = true;
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    },
    get pid() { return proc.pid; },
  };
}

module.exports = { connect };
