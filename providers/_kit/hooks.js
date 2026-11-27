/**
 * Provider 侧可注入守卫钩子的常用实现。
 *
 * Provider 侧守卫管「领域」：某张表禁止写、只允许访问某些 schema、
 * 写操作必须带 purpose 等。这些规则由数据源方（客户端）定义，
 * Agent 无权覆盖。
 */
const WRITE_VERBS = /^\s*(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|VACUUM)\b/i;

/** 禁止写入指定表（按 SQL 中出现的标识符做宽松匹配） */
function blockWritesTo(tables = []) {
  const names = tables.map((t) => String(t).toLowerCase()).filter(Boolean);
  return function blockedTableGuard({ sql }) {
    if (!names.length || !WRITE_VERBS.test(sql)) return { decision: 'allow' };
    const lower = sql.toLowerCase();
    const hit = names.find((n) => new RegExp(`(^|[^a-z0-9_])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`, 'i').test(lower));
    if (hit) return { decision: 'deny', reason: `数据源守卫：表 ${hit} 被设为禁止写入` };
    return { decision: 'allow' };
  };
}

/** 写操作必须声明 purpose（确认摘要里会展示给用户） */
function requirePurpose() {
  return function purposeGuard({ sql, purpose }) {
    if (WRITE_VERBS.test(sql) && !String(purpose || '').trim()) {
      return { decision: 'deny', reason: '数据源守卫：写操作必须提供 purpose 说明' };
    }
    return { decision: 'allow' };
  };
}

/** 仅允许给定语句动词（例如只有 SELECT/SHOW/EXPLAIN） */
function allowVerbs(verbs = []) {
  const allowed = new Set(verbs.map((v) => v.toUpperCase()));
  return function verbGuard({ sql }) {
    const first = (String(sql).trim().match(/^[A-Za-z_]+/) || [''])[0].toUpperCase();
    if (first && !allowed.has(first)) {
      return { decision: 'deny', reason: `数据源守卫：仅允许 ${[...allowed].join('/')} 语句` };
    }
    return { decision: 'allow' };
  };
}

module.exports = { blockWritesTo, requirePurpose, allowVerbs, WRITE_VERBS };
