/**
 * 进程内传输绑定（inproc）：自研客户端与 Agent 同进程，直接函数调用。
 */
function connect(provider, { onNotify } = {}) {
  if (onNotify) provider.subscribe(onNotify);
  return {
    kind: 'inproc',
    async request(method, params = {}) {
      const reply = await provider.handle({ method, params });
      if (reply.error) {
        const err = new Error(reply.error.message || 'Provider 调用失败');
        err.code = reply.error.code;
        throw err;
      }
      return reply.result;
    },
    async close() { /* 进程内无需关闭 */ },
  };
}

module.exports = { connect };
