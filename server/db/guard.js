/**
 * SQL 权限守卫 —— 只读/读写模式的核心安全层
 *
 * 设计：
 *  1. 语句切分（感知字符串/注释/引号），逐条分类
 *  2. 只读模式：仅放行查询类语句（SELECT / WITH...SELECT / SHOW / EXPLAIN / DESCRIBE / PRAGMA 读 / TABLE / VALUES）
 *  3. 读写模式：放行 DML + DDL；破坏性语句（DROP TABLE / TRUNCATE / ALTER DROP COLUMN 等）必须用户确认
 *  4. 始终拦截：GRANT / REVOKE / DROP DATABASE / DROP SCHEMA / 多语句混入未授权类型
 *
 * 守卫只是第一层；驱动层还叠加了只读会话等纵深防御（见各驱动）。
 */

// ---------- 语句切分 ----------

/**
 * 把 SQL 文本切成单条语句。识别：
 *  - 单引号 / 双引号 / 反引号 / [方括号] 包裹的内容
 *  - 行注释 -- 与 #、块注释 /* *\/（引号内不切分）
 */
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
        if (c === "'" && n === "'") { cur += "''"; i += 2; continue; } // 转义 ''
        if (c === '\\') { cur += c + n; i += 2; continue; }            // 反斜杠转义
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

/** 去掉语句开头所有注释，返回裸语句 */
function stripLeadingComments(stmt) {
  let s = stmt.replace(/^\s+/, '');
  for (;;) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('#')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end === -1 ? '' : s.slice(end + 2);
    } else {
      break;
    }
    s = s.replace(/^\s+/, '');
  }
  return s;
}

const QUERY_KEYWORDS = new Set(['SELECT', 'TABLE', 'VALUES']);
const DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'LOAD', 'CALL', 'EXEC', 'EXECUTE']);
const DDL_KEYWORDS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'VACUUM', 'ANALYZE']);
const ALWAYS_BLOCKED = new Set(['GRANT', 'REVOKE']);

/**
 * 对单条（裸）语句分类。
 * 返回 { verb, kind: 'query'|'write'|'ddl'|'blocked'|'unknown', destructive }
 */
function classifyOne(stmt) {
  const bare = stripLeadingComments(stmt);
  let first = (bare.match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0] || '').toUpperCase();

  // WITH (CTE)：解析最外层的主操作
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
    const kind = QUERY_KEYWORDS.has(verb) ? 'query' : 'write';
    return { verb, kind, destructive: false };
  }

  // PRAGMA：带 = 或写值的是写操作
  if (first === 'PRAGMA') {
    const isWrite = /=/.test(bare.replace(/^(\s*PRAGMA\s+\w+)/i, ''));
    return { verb: 'PRAGMA', kind: isWrite ? 'write' : 'query', destructive: false };
  }

  if (ALWAYS_BLOCKED.has(first)) return { verb: first, kind: 'blocked', destructive: true };

  // DROP 的目标是库/模式 → 一律拦截；其余 DROP 标记为破坏性
  if (first === 'DROP') {
    if (/\bDROP\s+(DATABASE|SCHEMA)\b/i.test(bare)) return { verb: 'DROP', kind: 'blocked', destructive: true };
    return { verb: 'DROP', kind: 'ddl', destructive: true };
  }

  if (first === 'TRUNCATE') return { verb: 'TRUNCATE', kind: 'ddl', destructive: true };
  if (first === 'ALTER' && /\bDROP\s+(COLUMN|CONSTRAINT|INDEX|KEY)\b/i.test(bare)) {
    return { verb: 'ALTER', kind: 'ddl', destructive: true };
  }

  if (QUERY_KEYWORDS.has(first)) return { verb: first, kind: 'query', destructive: false };
  if (first === 'SHOW' || first === 'DESCRIBE' || first === 'DESC' || first === 'EXPLAIN') {
    return { verb: first, kind: 'query', destructive: false };
  }
  if (first === 'USE' || first === 'SET') return { verb: first, kind: 'session', destructive: false };
  if (DML_KEYWORDS.has(first)) return { verb: first, kind: 'write', destructive: false };
  if (DDL_KEYWORDS.has(first)) return { verb: first, kind: 'ddl', destructive: false };
  return { verb: first || '?', kind: 'unknown', destructive: false };
}

/**
 * 对整个 SQL 文本做守卫检查。
 * @param {string} sql - 原始 SQL（可多条）
 * @param {'readonly'|'readwrite'} mode - 连接权限模式
 * @param {object} [opts] - { confirmWrites: boolean } 读写模式下写操作是否需要确认
 * @returns {{ allowed: boolean, needsConfirm: boolean, kind: string, verbs: string[], reason: string, statements: string[] }}
 */
function check(sql, mode, opts = {}) {
  const confirmWrites = opts.confirmWrites !== false;
  const statements = splitStatements(sql);
  if (!statements.length) {
    return { allowed: false, needsConfirm: false, kind: 'unknown', verbs: [], reason: 'SQL 为空', statements };
  }

  const verbs = [];
  let kind = 'query';
  let needsConfirm = false;

  for (const stmt of statements) {
    const info = classifyOne(stmt);
    verbs.push(info.verb);

    if (info.kind === 'blocked') {
      return {
        allowed: false, needsConfirm: false, kind: 'blocked', verbs,
        reason: `语句被安全策略禁止：${info.verb}（GRANT/REVOKE/DROP DATABASE 等始终拦截）`,
        statements,
      };
    }
    if (info.kind === 'unknown') {
      return {
        allowed: false, needsConfirm: false, kind: 'unknown', verbs,
        reason: `无法识别的语句类型：${info.verb}，为安全起见已拦截`,
        statements,
      };
    }

    if (mode === 'readonly' && info.kind !== 'query' && info.kind !== 'session') {
      return {
        allowed: false, needsConfirm: false, kind: info.kind, verbs,
        reason: `只读模式禁止执行 ${info.verb} 语句`,
        statements,
      };
    }
    // session 类（USE/SET）在只读模式允许，但只允许影响会话；写库类一律走 write 分支

    if (info.destructive) needsConfirm = true;
    if (info.kind !== 'query') {
      if (kind === 'query') kind = info.kind;
      if (confirmWrites) needsConfirm = needsConfirm || info.kind !== 'session';
    }
  }

  return { allowed: true, needsConfirm, kind, verbs, reason: '', statements };
}

module.exports = { splitStatements, stripLeadingComments, classifyOne, check };
