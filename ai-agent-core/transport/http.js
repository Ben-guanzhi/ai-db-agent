/**
 * HTTP 传输绑定：远程或常驻客户端，一个 Provider 服务多个 Agent 会话。
 * 协议：POST <url>/rpc  { method, params } → { result } | { error }
 * 同时提供 serveProvider()，把任意 Provider 暴露为 HTTP 服务（用于拓扑 A 联调）。
 */
const http = require('node:http');

function connect({ url, baseUrl, headers = {}, timeoutMs = 30000 }) {
  const root = String(url || baseUrl || '').replace(/\/$/, '');
  if (!root) throw new Error('http 传输缺少 url');

  return {
    kind: 'http',
    async request(method, params = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(`${root}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ method, params }),
          signal: controller.signal,
        });
      } catch (e) {
        throw new Error(e.name === 'AbortError' ? `HTTP Provider 调用超时（${method}）` : `无法连接 HTTP Provider（${root}）：${e.message}`);
      } finally {
        clearTimeout(timer);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        const err = new Error(data.error?.message || `HTTP Provider 返回 ${res.status}`);
        err.code = data.error?.code;
        throw err;
      }
      return data.result;
    },
    async close() { /* 无状态连接 */ },
  };
}

/** 把 Provider 实例暴露为 HTTP 服务（拓扑 A 的 Provider 端） */
function serveProvider(provider, { port = 0, host = '127.0.0.1', token = null } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url === '/health') {
        return send(200, { ok: true, id: provider.id, dialect: provider.dialect });
      }
      if (req.method !== 'POST' || !req.url.startsWith('/rpc')) return send(404, { error: { message: 'Not found' } });
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        return send(401, { error: { code: 'UNAUTHORIZED', message: '缺少有效的 Provider 访问令牌' } });
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let message = {};
        try { message = JSON.parse(body || '{}'); } catch {
          return send(400, { error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } });
        }
        const reply = await provider.handle(message);
        send(200, reply);
      });
    });
    server.on('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        url: `http://${host}:${actual}`,
        port: actual,
        server,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { connect, serveProvider };
