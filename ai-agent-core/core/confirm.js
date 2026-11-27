/**
 * 确认令牌：写操作的安全凭据。
 *
 * Agent 在把写 SQL 交给用户确认时签发令牌（绑定 provider + SQL + 一次性）；
 * Provider 执行写操作前消费令牌。令牌默认 5 分钟过期、单次使用，
 * 因此「确认后 SQL 被替换」「确认被重放」都会被拒绝。
 */
const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const tokens = new Map(); // token -> { providerId, sql, risk, purpose, issuedAt, expiresAt, usedAt }

function fingerprint(sql) {
  return crypto.createHash('sha256').update(String(sql || '').replace(/\s+/g, ' ').trim()).digest('hex');
}

/** 签发令牌 */
function issue({ providerId, sql, purpose = '', risk = 'medium', ttlMs = DEFAULT_TTL_MS } = {}) {
  const token = `c-${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  tokens.set(token, {
    token,
    providerId,
    sqlHash: fingerprint(sql),
    sqlPreview: String(sql || '').slice(0, 400),
    purpose,
    risk,
    issuedAt: now,
    expiresAt: now + ttlMs,
    usedAt: null,
  });
  sweep();
  return { token, expiresAt: new Date(now + ttlMs).toISOString(), ttlMs };
}

function lookup(token) {
  const rec = tokens.get(String(token || ''));
  if (!rec) return { ok: false, reason: '确认令牌不存在或已过期' };
  if (rec.usedAt) return { ok: false, reason: '确认令牌已被使用' };
  if (Date.now() > rec.expiresAt) {
    tokens.delete(rec.token);
    return { ok: false, reason: '确认令牌已过期，请重新发起操作' };
  }
  return { ok: true, record: rec };
}

/** 校验但不消费（守卫管道使用） */
function verify(token, { providerId, sql } = {}) {
  const found = lookup(token);
  if (!found.ok) return found;
  const rec = found.record;
  if (providerId && rec.providerId !== providerId) return { ok: false, reason: '确认令牌与目标数据源不匹配' };
  if (sql !== undefined && rec.sqlHash !== fingerprint(sql)) return { ok: false, reason: '确认令牌与 SQL 内容不匹配（SQL 已被修改）' };
  return { ok: true, record: rec };
}

/** 校验并消费（Provider 执行前调用） */
function consume(token, opts = {}) {
  const verdict = verify(token, opts);
  if (!verdict.ok) return verdict;
  verdict.record.usedAt = Date.now();
  return { ok: true, record: verdict.record };
}

function revoke(token) {
  return tokens.delete(String(token || ''));
}

function sweep() {
  const now = Date.now();
  for (const [key, rec] of tokens) {
    if (rec.usedAt || now > rec.expiresAt + 60_000) tokens.delete(key);
  }
}

function stats() {
  sweep();
  return { active: tokens.size, ttlMs: DEFAULT_TTL_MS };
}

module.exports = { issue, verify, consume, revoke, stats, fingerprint, DEFAULT_TTL_MS };
