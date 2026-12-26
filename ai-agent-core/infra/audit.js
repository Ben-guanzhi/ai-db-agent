/**
 * 审计日志：所有执行（AI / 控制台 / SDK 回调）都留痕。
 * 内存环形缓冲供 API 查询，同时追加写入 data/logs/audit.jsonl。
 *
 * 批次 4（借鉴哈希链审计日志 / tamper-evident log）：
 * - 每条新记录带 `prevHash`（上一条链上记录的 hash，创世为 64 个 0）与 `hash`（含 prevHash 的规范化 JSON 的 SHA-256）。
 * - 任何对历史行的字段篡改、删除或重排都会导致后续 `verifyChain()` 断链并给出精确行号。
 * - 升级前的旧无哈希行保持可读，计入 `legacyRows`，不参与链完整性断言。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = process.env.AI_DB_AGENT_DATA_DIR
  ? path.resolve(process.env.AI_DB_AGENT_DATA_DIR)
  : path.join(__dirname, '..', '..', 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'audit.jsonl');
const MAX = 500;
const GENESIS_HASH = '0'.repeat(64);

const entries = [];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function hashRow(row) {
  const { hash, ...rest } = row;
  return crypto.createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
}

/** 扫描磁盘日志初始化链尾（模块加载一次；找不到链上行则从头开始） */
function initChainState() {
  let prevHash = GENESIS_HASH;
  let chainSeq = 0;
  try {
    if (fs.existsSync(LOG_FILE)) {
      const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (r && typeof r.hash === 'string' && typeof r.prevHash === 'string') {
            prevHash = r.hash;
            chainSeq = Number.isInteger(r.chainSeq) ? r.chainSeq + 1 : chainSeq + 1;
          }
        } catch { /* 忽略残缺行 */ }
      }
    }
  } catch { /* 读取失败按创世链处理 */ }
  return { prevHash, chainSeq };
}

const chainState = initChainState();

function record(entry) {
  const row = {
    id: `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    actor: 'agent',
    ...entry,
  };
  row.prevHash = chainState.prevHash;
  row.chainSeq = chainState.chainSeq;
  row.hash = hashRow(row);
  chainState.prevHash = row.hash;
  chainState.chainSeq += 1;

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

/**
 * 校验审计哈希链。
 * 返回 { ok, checked, legacyRows, skippedLines, headHash, brokenAtLine, reason }。
 * - checked：通过校验的链上行数；legacyRows：升级前无 hash 字段的旧记录条数。
 * - brokenAtLine：首个断链行（1-based 行号），非链行/残缺尾行单独计入 skippedLines。
 */
function verifyChain({ file = LOG_FILE } = {}) {
  const result = { ok: true, checked: 0, legacyRows: 0, skippedLines: 0, headHash: GENESIS_HASH, brokenAtLine: null, reason: null };
  if (!fs.existsSync(file)) return result;

  let prevHash = GENESIS_HASH;
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // 非末行 JSON 损坏视为断链篡改；末行无换行的半截 JSON 视为崩溃撕裂尾，仅记录 skippedLines
      const hasTrailingNewline = (i < lines.length - 1) || raw.endsWith('\n');
      if (hasTrailingNewline) {
        result.ok = false;
        result.brokenAtLine = i + 1;
        result.reason = '第 ' + (i + 1) + ' 行不是合法 JSON（链中记录损坏）';
        return result;
      }
      result.skippedLines++;
      continue;
    }
    if (!row || typeof row !== 'object') {
      result.ok = false;
      result.brokenAtLine = i + 1;
      result.reason = `第 ${i + 1} 行不是对象`;
      return result;
    }
    if (typeof row.hash !== 'string' || typeof row.prevHash !== 'string') {
      result.legacyRows++;
      continue;
    }
    if (row.prevHash !== prevHash) {
      result.ok = false;
      result.brokenAtLine = i + 1;
      result.reason = `第 ${i + 1} 行 prevHash 与前一条 hash 不衔接（记录被删除、重排或篡改）`;
      return result;
    }
    const computed = hashRow(row);
    if (computed !== row.hash) {
      result.ok = false;
      result.brokenAtLine = i + 1;
      result.reason = `第 ${i + 1} 行内容 hash 不匹配（记录字段被篡改）`;
      return result;
    }
    prevHash = row.hash;
    result.checked++;
  }
  result.headHash = prevHash;
  return result;
}

module.exports = { record, recordExecution, list, clear, verifyChain, GENESIS_HASH, LOG_FILE };
