/**
 * HTTP 路由小工具：拓扑 A（hub-routes）与拓扑 B（embed-routes）共用。
 *
 * handler 把同步抛错与 Promise 拒绝统一转成 JSON 错误响应；
 * 响应已开始时不再二次写入，交给 Express 默认错误处理。
 */
function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function handler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((e) => {
      if (res.headersSent) return next(e);
      const status = Number(e.status) || 500;
      res.status(status).json({ error: String(e.message || e), code: e.code || null });
    });
  };
}

module.exports = { handler, httpError };
