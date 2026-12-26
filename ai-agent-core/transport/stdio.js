/**
 * stdio 子进程传输绑定：每 Provider 一个进程，按行收发 JSON（与 MCP stdio 一致）。
 * 子进程只需实现 Provider Protocol 的 {method, params, id} / {id, result|error} 消息，
 * 以及可选的服务端主动通知 {method: 'notify', params: {event, ...}}。
 *
 * 安全默认：shell: false（不经 cmd.exe 解释参数，杜绝 & | > 等拼接注入）。
 * Windows 上的 .cmd/.bat 包装脚本（如 npx.cmd）因 Node 安全限制不能 shell:false 直接拉起，
 * 由 spawnShim 精确包装为 cmd.exe /d /s /c "<quoted>"（参数逐个安全引号化并拒绝 % / ! 展开符）。
 */
const { spawn } = require('node:child_process');

/** 与 cross-spawn 相同的 Windows 参数引号规则，防 & | < > ^ 等元字符被 cmd 解释为命令拼接。 */
function winArgQuote(arg) {
  const s = String(arg);
  if (s.includes('%') || s.includes('!')) {
    throw new Error(`cmd/bat 参数含环境变量/延迟展开字符（% 或 !），为防命令注入已拒绝：${s}。请改用显式二进制路径或 shell:true（自担风险）。`);
  }
  let out = '"';
  let slashes = 0;
  for (const ch of s) {
    if (ch === '\\') { slashes++; continue; }
    if (ch === '"') { out += '\\'.repeat(slashes * 2) + '""'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }
  out += '\\'.repeat(slashes * 2) + '"';
  return out;
}

function buildSpawnSpec(cmd, args, shell) {
  if (shell) return { file: cmd, argv: args, opts: { shell: true } };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const line = `"${[cmd, ...args].map(winArgQuote).join(' ')}"`;
    return {
      file: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', line],
      opts: { shell: false, windowsVerbatimArguments: true },
    };
  }
  return { file: cmd, argv: args, opts: { shell: false } };
}

function connect({
  cmd,
  args = [],
  cwd,
  env,
  timeoutMs = 30000,
  shell = false,
  jsonrpc = false,
  onNotify = null,
  onRequest = null,
}) {
  if (!cmd) throw new Error('stdio 传输缺少 cmd');

  const spec = buildSpawnSpec(cmd, args, shell);
  const proc = spawn(spec.file, spec.argv, {
    cwd: cwd || undefined,
    env: { ...process.env, ...(env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: spec.opts.shell,
    windowsVerbatimArguments: Boolean(spec.opts.windowsVerbatimArguments),
  });

  const pending = new Map();
  let seq = 0;
  let buffer = '';
  let closed = false;
  let stderrTail = '';

  proc.on('error', (e) => {
    closed = true;
    for (const [, p] of pending) p.reject(new Error(`stdio 进程启动失败: ${e.message}`));
    pending.clear();
  });

  proc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });

  function sendFrame(obj) {
    if (closed || !proc.stdin.writable) return false;
    const frame = jsonrpc && obj.id !== undefined ? { jsonrpc: '2.0', ...obj } : obj;
    if (jsonrpc && obj.id === undefined) frame.jsonrpc = '2.0';
    proc.stdin.write(`${JSON.stringify(frame)}\n`);
    return true;
  }

  async function dispatchFrame(msg) {
    // 1. 响应帧（有 id 且命中 pending，或无 method）
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id) && !msg.method) {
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
      return;
    }

    // 2. 对端主动请求（带 method 和 id）或通知（带 method 无 id）
    if (msg.method) {
      // notify 包装：协议约定 {method:'notify', params:{event, ...}}；MCP 风格 {method:'schema_changed', params:{...}} 也兼容
      const isNotifyEvent = msg.method === 'notify'
        ? (msg.params || {})
        : { event: msg.method, ...(msg.params || {}) };

      if (msg.id === undefined || msg.id === null) {
        if (onNotify) {
          try { onNotify(isNotifyEvent, msg); } catch { /* 订阅方异常不影响传输 */ }
        }
        return;
      }
      // 双向请求：交给注册的 handler，返回结果或错误回写对端
      if (typeof onRequest === 'function') {
        try {
          const result = await onRequest(msg.method, msg.params || {}, msg);
          if (result !== undefined && result !== null && result.__replyError) {
            sendFrame({ id: msg.id, error: result.__replyError });
          } else {
            sendFrame({ id: msg.id, result: result ?? null });
          }
        } catch (e) {
          sendFrame({ id: msg.id, error: { code: e.code || 'PROVIDER_ERROR', message: String(e.message || e) } });
        }
      } else if (onNotify) {
        // 未配 handler 但有 onNotify：仅当 onNotify 显式返回结果（非 undefined）时作为响应回包
        try {
          const result = await onNotify(isNotifyEvent, msg);
          if (result !== undefined) sendFrame({ id: msg.id, result: result ?? null });
          else sendFrame({ id: msg.id, error: { code: 'UNKNOWN_METHOD', message: `Host 未处理服务端请求: ${msg.method}` } });
        } catch (e) {
          sendFrame({ id: msg.id, error: { code: e.code || 'UNKNOWN_METHOD', message: String(e.message || e) } });
        }
      } else {
        sendFrame({ id: msg.id, error: { code: 'UNKNOWN_METHOD', message: `Host 未处理服务端请求: ${msg.method}` } });
      }
    }
  }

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
      dispatchFrame(msg).catch(() => { /* 忽略单帧异常 */ });
    }
  });

  proc.on('exit', (code) => {
    closed = true;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`stdio Provider 进程已退出（code=${code}）${stderrTail ? `: ${stderrTail.slice(-200)}` : ''}`));
    }
    pending.clear();
    if (onNotify) {
      try { onNotify({ event: 'conn_lost', code, error: stderrTail.slice(-200) || undefined, providerExit: true }); } catch { /* ignore */ }
    }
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
        try {
          proc.stdin.write(`${JSON.stringify(frame)}\n`);
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          reject(e);
        }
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
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    },
    get pid() { return proc.pid; },
  };
}

module.exports = { connect, buildSpawnSpec, winArgQuote };
