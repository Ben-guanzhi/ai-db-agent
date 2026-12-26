/**
 * 结构化工具结果错误（批次 3）：给 LLM 的错误不再只是 `[SQL 错误] ...` 字符串，
 * 而是统一为 { ok: false, error: { code, message, hint, retryable } } JSON。
 *
 * 设计原则：
 * - code 稳定可枚举，模型可据此区分「改 SQL 可重试」（SYNTAX/EXECUTE_FAILED）与
 *   「重试无意义」（GUARD_DENIED / READONLY / CONFIRM_REQUIRED / REJECTED_BY_USER / UNKNOWN_TOOL）。
 * - message 保留原始错误详情供模型修正 SQL；hint 给出下一步动作建议（含原 repair 提示）。
 * - 同时导出 fromTrace / toReplayEvents：把 trace 转成 replay 行为事件并带上 errorCode，
 *   激活 replay.js 预留的 errorCode 字段。
 */

const RETRYABLE_CODES = new Set([
  'SYNTAX',
  'EXECUTE_FAILED',
  'EXPLAIN_FAILED',
  'SCHEMA_FAILED',
  'TIMEOUT',
  'CONNECTION_LOST',
  'LLM_ERROR',
  'TOOL_ERROR',
]);

function extractCodeFromError(e, fallback = 'TOOL_ERROR') {
  if (!e) return fallback;
  const raw = String(e.code || '').trim();
  if (raw) {
    const upper = raw.toUpperCase();
    if (/^ER_|^SQLITE_|^23505|^42601|^42|^22001|^0A000/.test(upper)) return 'SQL_DRIVER_ERROR';
    return raw;
  }
  const msg = String(e.message || e);
  if (/syntax error|near "|SQL syntax|ORA-009|42601/i.test(msg)) return 'SYNTAX';
  if (/readonly|read-only|只读/i.test(msg)) return 'READONLY';
  if (/timeout|超时/i.test(msg)) return 'TIMEOUT';
  if (/connect|ECONNREFUSED|已断开|离线/i.test(msg)) return 'CONNECTION_LOST';
  return fallback;
}

function defaultHintFor(code, retryable, context = {}) {
  if (context.extraHint) return context.extraHint;
  switch (code) {
    case 'GUARD_DENIED':
      return '该 SQL 被权限守卫拦截，不要重试同一操作，也不要尝试用注释或改写绕过守卫；请向用户说明权限限制或换用查询需求。';
    case 'READONLY':
      return '目标数据源为只读模式，禁止执行写操作；请勿重试写 SQL，改为只读查询或请用户切换数据源模式。';
    case 'CONFIRM_REQUIRED':
      return '写操作需要有效的用户确认令牌；请重新提交该写请求以发起确认，不要伪造令牌。';
    case 'TOKEN_EXPIRED':
      return '确认令牌已过期或已被使用；若仍需执行，请重新发起该写操作以获取新令牌。';
    case 'REJECTED_BY_USER':
      return '用户已拒绝本次写操作，不要重试同一 SQL；请询问用户是否调整方案。';
    case 'UNKNOWN_TOOL':
      return '该工具不在当前可用工具清单中；请只使用本轮提供的工具名称。';
    case 'TIMEOUT':
      return '执行超时已取消；可尝试缩小查询范围、加过滤条件或拆成更小批次。';
    default:
      return retryable
        ? `可按错误信息修正 SQL 后重试（方言 ${context.dialect || '未知'}）。`
        : '请如实向用户说明失败原因，不要盲目重试。';
  }
}

function isRetryableCode(code) {
  return RETRYABLE_CODES.has(String(code || ''));
}

/** 构造给 LLM 的结构化 tool content（JSON 字符串） */
function toolErrorResult({ code = 'TOOL_ERROR', message = '', hint = '', retryable, extraHint = '', dialect = '', detail = undefined } = {}) {
  const retry = retryable !== undefined ? Boolean(retryable) : isRetryableCode(code);
  const body = {
    ok: false,
    error: {
      code: String(code || 'TOOL_ERROR'),
      message: String(message || '').slice(0, 1200),
      hint: hint || defaultHintFor(code, retry, { extraHint, dialect }),
      retryable: retry,
    },
  };
  if (detail !== undefined) body.error.detail = detail;
  return body;
}

function formatToolError(opts = {}) {
  return JSON.stringify(toolErrorResult(opts));
}

/** 把 trace 条目转成 replay 事件（保留 errorCode，便于行为评测直接消费） */
function traceToReplayEvents(trace = []) {
  if (!Array.isArray(trace)) return [];
  const events = [];
  for (const t of trace) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'sql' || t.type === 'tool') {
      const sql = typeof t.sql === 'string' ? t.sql : (typeof t.payload === 'string' && t.type === 'sql' ? t.payload : undefined);
      if (sql || t.errorCode) {
        events.push({
          type: 'sql',
          tool: t.tool || undefined,
          sql,
          status: 'ok',
          ...(t.errorCode ? { errorCode: t.errorCode } : {}),
          detail: typeof t.reason === 'string' ? t.reason : (typeof t.title === 'string' ? t.title : undefined),
        });
      }
    } else if (t.type === 'error' || t.type === 'blocked') {
      events.push({
        type: 'sql',
        sql: typeof t.sql === 'string' ? t.sql : undefined,
        status: 'error',
        errorCode: t.errorCode ? String(t.errorCode) : (t.type === 'blocked' ? 'GUARD_DENIED' : 'TOOL_ERROR'),
        detail: typeof t.payload === 'string' ? t.payload.slice(0, 240) : String(t.title || ''),
      });
    }
  }
  return events;
}

module.exports = {
  RETRYABLE_CODES,
  isRetryableCode,
  extractCodeFromError,
  toolErrorResult,
  formatToolError,
  traceToReplayEvents,
};
