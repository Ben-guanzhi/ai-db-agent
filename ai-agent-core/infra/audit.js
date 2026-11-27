/**
 * 审计日志：所有执行（AI / 控制台 / SDK 回调）都留痕。
 * 内存环形缓冲供 API 查询，同时追加写入 data/logs/audit.jsonl。
 */
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.AI_DB_AGENT_DATA_DIR
  ? path.resolve(process.env.AI_DB_AGENT_DATA_DIR)
  : path.join(__dirname, '..', '..', 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'audit.jsonl');
const MAX = 500;

const entries = [];

function record(entry) {
  const row = {
    id: `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    actor: 'agent',
    ...entry,
  };
  entries.unshift(row);
  if (entries.length > MAX) entries.length = MAX;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(row)}\n`, 'utf8');
  } catch { /* 磁盘不可写不影响主流程 */ }
  return row;
}

/** 一次 SQL 执行的审计（内置 Provider 与 SDK 回调共用同一字段约定） */
function recordExecution({ actor = 'agent', providerId, providerName, mode, params = {}, result = null, error = null, started = Date.now() }) {
  return record({
    actor,
    providerId,
    providerName,
    mode,
    sql: String(params.sql || '').slice(0, 4000),
    purpose: params.purpose || '',
    verdict: error ? 'error' : params.kind || 'query',
    rowCount: error ? undefined : result?.rowCount,
    ok: !error,
    error: error ? String(error.message || error) : undefined,
    ms: Date.now() - started,
  });
}

function list({ limit = 50, providerId, actor } = {}) {
  let rows = entries;
  if (providerId) rows = rows.filter((r) => r.providerId === providerId);
  if (actor) rows = rows.filter((r) => r.actor === actor);
  return rows.slice(0, Math.max(1, Math.min(Number(limit) || 50, MAX)));
}

function clear() {
  entries.length = 0;
}

module.exports = { record, recordExecution, list, clear, LOG_FILE };
