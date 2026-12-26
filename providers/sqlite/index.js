/**
 * SQLite 内置 Provider —— node:sqlite（零依赖）
 * 驱动层兜底：只读模式下开启 PRAGMA query_only。
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const { BaseProvider } = require('../_kit/provider');
const { blockWritesTo } = require('../_kit/hooks');

const dialect = 'sqlite';
const label = 'SQLite';
const fields = [
  { name: 'database', label: '数据库文件路径', required: true, placeholder: 'D:\\data\\demo.sqlite' },
];

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function open(cfg, readOnly) {
  const file = cfg.database;
  if (!file) throw new Error('SQLite 数据库文件路径为空');
  return new DatabaseSync(file, { readOnly });
}

async function testConnection(cfg) {
  if (!cfg.database) return { ok: false, error: '请填写 SQLite 数据库文件路径' };
  if (cfg.database !== ':memory:' && !fs.existsSync(cfg.database)) {
    return { ok: false, error: `数据库文件不存在: ${cfg.database}` };
  }
  let db;
  try {
    db = open(cfg, true);
    db.prepare('SELECT 1').get();
    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n;
    return { ok: true, info: { file: cfg.database, tables } };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { db && db.close(); } catch { /* ignore */ }
  }
}

async function execute(cfg, sql, readOnly) {
  // node:sqlite 是主线程同步 API，执行期间无法被异步信号抢占，如实声明 cancellable=false。
  const db = open(cfg, readOnly);
  try {
    if (readOnly) db.exec('PRAGMA query_only = ON');
    const trimmed = String(sql).trim().replace(/;\s*$/, '');
    const upper = trimmed.slice(0, 12).toUpperCase();
    const isQuery = /^(SELECT|WITH|EXPLAIN|PRAGMA|SHOW|VALUES|TABLE)\b/.test(upper);
    if (isQuery) {
      const rows = db.prepare(trimmed).all();
      return { rows, rowCount: rows.length, fields: rows.length ? Object.keys(rows[0]) : [] };
    }
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    db.exec(trimmed);
    const changes = db.prepare('SELECT total_changes() AS n').get().n - before;
    return { rows: [], rowCount: changes, fields: [], changes };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

async function getSchema(cfg) {
  const db = open(cfg, true);
  try {
    const tables = db.prepare(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all();
    const result = [];
    for (const t of tables) {
      const ident = quoteIdent(t.name);
      const cols = db.prepare(`PRAGMA table_info(${ident})`).all()
        .map((c) => ({ name: c.name, type: c.type || '', nullable: !c.notnull, pk: Boolean(c.pk), default: c.dflt_value }));
      let ddl = '';
      try { ddl = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(t.name)?.sql || ''; } catch { /* ignore */ }
      // 外键关系：Agent 只能靠它决定 JOIN 条件，缺了就必然猜
      let foreignKeys = [];
      try {
        foreignKeys = db.prepare(`PRAGMA foreign_key_list(${ident})`).all()
          .map((fk) => ({ column: fk.from, refTable: fk.table, refColumn: fk.to }));
      } catch { /* ignore */ }
      let rowCount = null;
      try { rowCount = db.prepare(`SELECT COUNT(*) AS n FROM ${ident}`).get().n; } catch { /* ignore */ }
      result.push({ name: t.name, type: t.type, columns: cols, rowCount, ddl, foreignKeys });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function create({ id, name, connection, mode, options = {}, guard = {}, confirm = null }) {
  const provider = new BaseProvider({ id, name, dialect, driver: { testConnection, execute, getSchema }, connection, mode, confirm, ...options });
  if (guard.blockedTables?.length) provider.addGuardHook(blockWritesTo(guard.blockedTables), 'blockedTables');
  return provider;
}

const driver = { testConnection, execute, getSchema, cancellable: false };
module.exports = { type: 'sqlite', dialect, label, fields, create, driver };
