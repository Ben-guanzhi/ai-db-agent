/**
 * 可插拔守卫管道（Guard Pipeline）
 *
 * 分层顺序：
 *   1. semantic    —— Agent 侧：语句切分、分类、只读拦截、破坏性识别
 *   2. provider    —— Provider 侧：数据源自己的领域规则（客户端可注入）
 *   3. resource    —— 资源护栏：单语句、LIMIT 注入、超时声明
 *   4. token       —— 确认令牌：写操作必须持有 Agent 签发的有效令牌
 *
 * 与 v1 的区别：守卫不再是单文件 if/else，而是有序管道；每个节点返回
 * { decision: 'allow'|'deny'|'confirm', reason, detail }，可被 Provider
 * 追加自己的节点（Pipeline.use），因此信任链随接入方数量线性扩展。
 */
const confirm = require('../core/confirm');

// ---------------- SQL 切分（感知引号/注释） ----------------
function splitStatements(sql) {
  const stmts = [];
  let cur = '';
  let state = 'normal';
  let i = 0;
  const push = () => {
    if (cur.trim()) stmts.push(cur.trim());
    cur = '';
  };
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1] || '';
    switch (state) {
      case 'normal':
        if (c === '-' && n === '-') { state = 'line'; cur += c + n; i += 2; continue; }
        if (c === '#') { state = 'line'; cur += c; i += 1; continue; }
        if (c === '/' && n === '*') { state = 'block'; cur += c + n; i += 2; continue; }
        if (c === "'") { state = 'squote'; cur += c; i += 1; continue; }
        if (c === '"') { state = 'dquote'; cur += c; i += 1; continue; }
        if (c === '`') { state = 'backtick'; cur += c; i += 1; continue; }
        if (c === '[') { state = 'bracket'; cur += c; i += 1; continue; }
        if (c === ';') { push(); i += 1; continue; }
        cur += c; i += 1; continue;
      case 'line':
        if (c === '\n') state = 'normal';
        cur += c; i += 1; continue;
      case 'block':
        if (c === '*' && n === '/') { state = 'normal'; cur += c + n; i += 2; continue; }
        cur += c; i += 1; continue;
      case 'squote':
        if (c === "'" && n === "'") { cur += "''"; i += 2; continue; }
        if (c === '\\') { cur += c + n; i += 2; continue; }
        if (c === "'") { state = 'normal'; cur += c; i += 1; continue; }
        cur += c; i += 1; continue;
      case 'dquote':
        if (c === '"' && n === '"') { cur += '""'; i += 2; continue; }
        if (c === '"') { state = 'normal'; cur += c; i += 1; continue; }
        cur += c; i += 1; continue;
      case 'backtick':
        if (c === '`') { state = 'normal'; cur += c; i += 1; continue; }
        cur += c; i += 1; continue;
      case 'bracket':
        if (c === ']') { state = 'normal'; cur += c; i += 1; continue; }
        cur += c; i += 1; continue;
    }
  }
  push();
  return stmts;
}

function stripLeadingComments(stmt) {
  let s = String(stmt).replace(/^\s+/, '');
  for (;;) {
    if (s.startsWith('--') || s.startsWith('#')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end === -1 ? '' : s.slice(end + 2);
    } else break;
    s = s.replace(/^\s+/, '');
  }
  return s;
}

const QUERY_KEYWORDS = new Set(['SELECT', 'TABLE', 'VALUES']);
const DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'LOAD', 'CALL', 'EXEC', 'EXECUTE']);
const DDL_KEYWORDS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'VACUUM', 'ANALYZE']);
const ALWAYS_BLOCKED = new Set(['GRANT', 'REVOKE']);

/** 单条（裸）语句分类 → { verb, kind: query|write|ddl|blocked|unknown|session, destructive } */
function classifyOne(stmt) {
  const bare = stripLeadingComments(stmt);
  const first = (bare.match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0] || '').toUpperCase();

  if (first === 'WITH') {
    const verbs = [];
    let depth = 0;
    let word = '';
    for (let i = 0; i < bare.length; i++) {
      const c = bare[i];
      if (c === '(') { depth++; continue; }
      if (c === ')') { depth--; continue; }
      if (depth > 0) continue;
      if (/[A-Za-z0-9_]/.test(c)) { word += c.toUpperCase(); continue; }
      if (word) {
        if (QUERY_KEYWORDS.has(word) || DML_KEYWORDS.has(word)) verbs.push(word);
        word = '';
      }
    }
    if (word && (QUERY_KEYWORDS.has(word) || DML_KEYWORDS.has(word))) verbs.push(word);
    const verb = verbs.length ? verbs[verbs.length - 1] : 'WITH';
    return { verb, kind: QUERY_KEYWORDS.has(verb) ? 'query' : 'write', destructive: false };
  }

  if (first === 'PRAGMA') {
    const isWrite = /=/.test(bare.replace(/^(\s*PRAGMA\s+\w+)/i, ''));
    return { verb: 'PRAGMA', kind: isWrite ? 'write' : 'query', destructive: false };
  }

  if (ALWAYS_BLOCKED.has(first)) return { verb: first, kind: 'blocked', destructive: true };

  if (first === 'DROP') {
    if (/\bDROP\s+(DATABASE|SCHEMA)\b/i.test(bare)) return { verb: 'DROP', kind: 'blocked', destructive: true };
    return { verb: 'DROP', kind: 'ddl', destructive: true };
  }
  if (first === 'TRUNCATE') return { verb: 'TRUNCATE', kind: 'ddl', destructive: true };
  if (first === 'ALTER' && /\bDROP\s+(COLUMN|CONSTRAINT|INDEX|KEY)\b/i.test(bare)) {
    return { verb: 'ALTER', kind: 'ddl', destructive: true };
  }
  if (QUERY_KEYWORDS.has(first)) return { verb: first, kind: 'query', destructive: false };
  if (['SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'].includes(first)) return { verb: first, kind: 'query', destructive: false };
  if (['USE', 'SET'].includes(first)) return { verb: first, kind: 'session', destructive: false };
  if (DML_KEYWORDS.has(first)) return { verb: first, kind: 'write', destructive: false };
  if (DDL_KEYWORDS.has(first)) return { verb: first, kind: 'ddl', destructive: false };
  return { verb: first || '?', kind: 'unknown', destructive: false };
}

// ---------------- 资源护栏：LIMIT 注入 ----------------
const LIMIT_SUPPORTED = new Set(['sqlite', 'mysql', 'postgres']);

function injectLimit(sql, maxRows, dialect) {
  if (!maxRows || maxRows <= 0) return null;
  if (!/^\s*(SELECT|WITH|TABLE|VALUES)\b/i.test(stripLeadingComments(sql))) return null;
  if (/\blimit\b/i.test(sql) || /\btop\s*\(?\s*\d+/i.test(sql) || /\bfetch\s+(first|next)\b/i.test(sql)) return null;
  const clean = sql.trim().replace(/;\s*$/, '');
  if (LIMIT_SUPPORTED.has(dialect)) return `${clean}\nLIMIT ${maxRows}`;
  if (dialect === 'mssql') return `SELECT TOP (${maxRows}) * FROM (${clean}) AS _limited`;
  return null;
}

/** 语句风险摘要（写操作确认框使用） */
function assessRisk(sql, kind) {
  if (/\b(DROP\s+(TABLE|INDEX|VIEW)|TRUNCATE|ALTER\s+\w+\s+DROP)\b/i.test(sql)) return 'high';
  if (/\b(UPDATE|DELETE)\b/i.test(sql) && !/\bWHERE\b/i.test(sql)) return 'high';
  if (/\bDROP\s+(DATABASE|SCHEMA)\b/i.test(sql)) return 'high';
  if (kind === 'write' || kind === 'ddl') return 'medium';
  return 'low';
}

class GuardPipeline {
  constructor() {
    this.nodes = [];
    this.providerHooks = new Map();
    this.registerDefaultNodes();
  }

  registerDefaultNodes() {
    this.use({ name: 'semantic', run: (ctx) => this.semanticNode(ctx) });
    this.use({ name: 'provider', run: (ctx) => this.providerNode(ctx) });
    this.use({ name: 'resource', run: (ctx) => this.resourceNode(ctx) });
    this.use({ name: 'token', run: (ctx) => this.tokenNode(ctx) });
  }

  use(node) {
    this.nodes.push(node);
    return this;
  }

  addProviderHook(providerId, fn) {
    if (!this.providerHooks.has(providerId)) this.providerHooks.set(providerId, []);
    this.providerHooks.get(providerId).push(fn);
  }

  removeProviderHooks(providerId) {
    this.providerHooks.delete(providerId);
  }

  semanticNode(ctx) {
    const statements = splitStatements(ctx.sql);
    if (!statements.length) return { decision: 'deny', reason: 'SQL 为空', detail: { statements } };
    if (statements.length > 1) {
      return {
        decision: 'deny',
        reason: '一次只能提交一条语句（守卫检测到多语句拼接）',
        detail: { statements },
      };
    }
    const info = classifyOne(statements[0]);
    ctx.statements = statements;
    ctx.verbs = [info.verb];
    ctx.kind = info.kind;
    ctx.destructive = info.destructive;
    ctx.risk = assessRisk(statements[0], info.kind);

    if (info.kind === 'blocked') {
      return { decision: 'deny', reason: `语句被安全策略禁止：${info.verb}（GRANT/REVOKE/DROP DATABASE 等始终拦截）` };
    }
    if (info.kind === 'unknown') {
      return { decision: 'deny', reason: `无法识别的语句类型：${info.verb}，为安全起见已拦截` };
    }
    if (ctx.mode === 'readonly' && info.kind !== 'query' && info.kind !== 'session') {
      return { decision: 'deny', reason: `只读模式禁止执行 ${info.verb} 语句` };
    }
    if (info.kind === 'session') return { decision: 'allow', reason: '会话级语句' };
    if (info.kind !== 'query' && ctx.confirmWrites) {
      return {
        decision: 'confirm',
        reason: ctx.destructive ? '破坏性语句，需逐条确认' : '写操作，需用户确认',
        detail: { risk: ctx.risk },
      };
    }
    return { decision: 'allow', reason: '查询语句' };
  }

  async providerNode(ctx) {
    const hooks = [
      ...(ctx.provider?.guardHooks || []),
      ...(this.providerHooks.get(ctx.provider?.id) || []),
    ];
    for (const hook of hooks) {
      let verdict;
      try {
        verdict = await hook({ sql: ctx.sql, mode: ctx.mode, providerId: ctx.provider?.id, purpose: ctx.purpose });
      } catch (e) {
        return { decision: 'deny', reason: `数据源守卫异常：${e.message || e}` };
      }
      if (verdict?.decision === 'deny') {
        return { decision: 'deny', reason: verdict.reason || '被数据源侧守卫拦截' };
      }
      if (verdict?.decision === 'confirm' && ctx.confirmWrites) {
        return { decision: 'confirm', reason: verdict.reason || '数据源要求确认' };
      }
    }
    return { decision: 'allow' };
  }

  resourceNode(ctx) {
    if (ctx.kind === 'query' && ctx.maxRows > 0) {
      const limited = injectLimit(ctx.sql, ctx.maxRows, ctx.provider?.dialect);
      if (limited) {
        ctx.limitInjected = true;
        ctx.effectiveSql = limited;
      }
    }
    return { decision: 'allow', detail: ctx.limitInjected ? { limitInjected: true, maxRows: ctx.maxRows } : undefined };
  }

  tokenNode(ctx) {
    if (ctx.kind === 'query' || ctx.kind === 'session' || !ctx.confirmWrites) return { decision: 'allow' };
    if (!ctx.confirmToken) {
      return { decision: 'confirm', reason: '写操作需要确认令牌', detail: { tokenMissing: true } };
    }
    const verdict = confirm.verify(ctx.confirmToken, { providerId: ctx.provider?.id, sql: ctx.sql });
    if (!verdict.ok) return { decision: 'deny', reason: verdict.reason || '确认令牌无效' };
    return { decision: 'allow', reason: '确认令牌有效' };
  }

  /**
   * 执行整条管道。
   * @returns {Promise<{allowed:boolean, needsConfirm:boolean, kind:string, risk:string, sql:string, stages:Array, reason:string}>}
   */
  async run({ sql, provider, mode = 'readonly', purpose = '', confirmWrites = true, confirmToken = null, maxRows = 200 }) {
    const ctx = {
      sql: String(sql || ''),
      effectiveSql: String(sql || ''),
      provider,
      mode,
      purpose,
      confirmWrites,
      confirmToken,
      maxRows,
      kind: 'query',
      risk: 'low',
      statements: [],
      verbs: [],
      limitInjected: false,
    };
    const stages = [];
    let decision = 'allow';
    let reason = '';

    for (const node of this.nodes) {
      let verdict;
      try {
        verdict = await node.run(ctx);
      } catch (e) {
        verdict = { decision: 'deny', reason: `守卫节点 ${node.name} 异常：${e.message || e}` };
      }
      const status = verdict.decision;
      stages.push({
        name: node.name,
        status,
        reason: verdict.reason || '',
        detail: verdict.detail || null,
      });
      if (status === 'deny') { decision = 'deny'; reason = verdict.reason || '被守卫拦截'; break; }
      if (status === 'confirm') { decision = 'confirm'; reason = verdict.reason || '需要确认'; }
      // confirm 不中断后续节点（令牌节点负责判断是否已持有有效令牌）
    }

    const allowed = decision !== 'deny';
    return {
      allowed,
      needsConfirm: decision === 'confirm',
      kind: ctx.kind,
      risk: ctx.risk,
      verbs: ctx.verbs,
      sql: ctx.sql,
      effectiveSql: ctx.effectiveSql,
      limitInjected: ctx.limitInjected,
      destructive: Boolean(ctx.destructive),
      reason,
      stages,
      statements: ctx.statements,
    };
  }

  describe() {
    return this.nodes.map((n, i) => ({ index: i + 1, name: n.name, providerInjectable: n.name === 'provider' }));
  }
}

const pipeline = new GuardPipeline();

module.exports = {
  GuardPipeline,
  pipeline,
  splitStatements,
  stripLeadingComments,
  classifyOne,
  injectLimit,
  assessRisk,
  // 兼容旧入口
  check: async (sql, mode, opts = {}) => pipeline.run({ sql, mode, ...opts }),
};
