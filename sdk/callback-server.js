/**
 * 回调端点脚手架（拓扑 B）。
 *
 * Agent 生成 SQL 后 POST 到客户端本机回调端口，客户端在这里拦截、
 * 弹确认框、用自己的连接与权限执行，再把结果回传。Agent 永远拿不到数据库密码。
 */
import http from 'node:http';

export class CallbackServer {
  /**
   * @param {object} opts
   * @param {number} [opts.port=0] 0 = 随机端口
   * @param {string} [opts.host='127.0.0.1'] 只监听回环
   * @param {Function} opts.handler (payload) => Promise<object>
   */
  constructor({ port = 0, host = '127.0.0.1', handler } = {}) {
    this.port = port;
    this.host = host;
    this.handler = handler || (async () => ({ status: 'rejected', reason: '客户端未实现 onExecute' }));
    this.server = null;
    this.url = null;
  }

  async start() {
    if (this.server) return this.url;
    this.server = http.createServer(async (req, res) => {
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
      if (req.method !== 'POST' || !req.url.startsWith('/callback')) {
        return send(404, { error: 'Not found' });
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        let payload = {};
        try { payload = JSON.parse(raw || '{}'); } catch {
          return send(400, { error: '请求体不是合法 JSON' });
        }
        try {
          const result = await this.handler(payload);
          if (!result) return send(200, { status: 'rejected', reason: '客户端未返回结果' });
          send(200, result);
        } catch (e) {
          send(500, { status: 'error', error: String(e.message || e) });
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, resolve);
    });
    this.port = this.server.address().port;
    this.url = `http://${this.host}:${this.port}/callback`;
    return this.url;
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.url = null;
  }
}
