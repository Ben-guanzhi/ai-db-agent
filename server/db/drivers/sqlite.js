/**
 * SQLite 驱动（node:sqlite，零依赖）
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');

const kind = 'sqlite';

/** 验证连接配置（会真正打开文件） */
async function testConnection(cfg) {
  const file = cfg.database;
  if (!file) return { ok: false, error: '请填写 SQLite 数据库文件路径' };
  if (file !== ':memory:' && !fs.existsSync(file)) return { ok: false, error: `数据库文件不存在: ${file}` };
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT 1').get();
    db.close();
    return { ok: true, info: { file } };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

function open(cfg) {
  const file = cfg.database;
  if (!file) throw new Error('SQLite 数据库文件路径为空');
  const readOnly = cfg.mode === 'readonly';
  const db = new DatabaseSync(file, { readOnly });
  return db;
}

async function execute(cfg, sql, readOnly) {
  let db;
  try {
    db = open(cfg);
    const forcedReadOnly = readOnly || cfg.mode === 'readonly';
    if (forcedReadOnly) db.exec('PRAGMA query_only = ON'); // 纵深防御：会话级只读
    const trimmed = sql.trim();
    const upper = trimmed.slice(0, 12).toUpperCase();
    const isQuery = upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.startsWith('EXPLAIN') ||
      upper.startsWith('PRAGMA') || upper.startsWith('SHOW') || upper.startsWith('VALUES') || upper.startsWith('TABLE');
    if (isQuery) {
      const rows = db.prepare(trimmed).all();
      return { rows, rowCount: rows.length, fields: rows.length ? Object.keys(rows[0]) : [] };
    }
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    db.exec(trimmed);
    const changes = db.prepare('SELECT total_changes() AS n').get().n - before;
    return { rows: [], rowCount: changes, fields: [], changes };
  } finally {
    try { db && db.close(); } catch { /* ignore */ }
  }
}

async function getSchema(cfg) {
  const db = open(cfg);
  try {
    const tables = db.prepare(`SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();
    const result = [];
    for (const t of tables) {
      const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(t.name).slice(1, -1)})`).all()
        .map((c) => ({ name: c.name, type: c.type || '', nullable: !c.notnull, pk: Boolean(c.pk), default: c.dflt_value }));
      let ddl = '';
      try { ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(t.name)?.sql || ''; } catch { /* ignore */ }
      let rowCount = null;
      try { rowCount = db.prepare(`SELECT COUNT(*) AS n FROM "${t.name.replace(/"/g, '""')}"`).get().n; } catch { /* ignore */ }
      result.push({ name: t.name, type: t.type, columns: cols, rowCount, ddl });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

module.exports = { kind, testConnection, execute, getSchema };
