/**
 * MySQL / MariaDB 驱动（mysql2/promise）
 */
const mysql = require('mysql2/promise');

const kind = 'mysql';

async function makePool(cfg) {
  return mysql.createPool({
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port || 3306),
    user: cfg.user || 'root',
    password: cfg.password || '',
    database: cfg.database || undefined,
    connectionLimit: 4,
    connectTimeout: 8000,
    multipleStatements: false,
    timezone: 'Z',
  });
}

async function testConnection(cfg) {
  let pool;
  try {
    pool = await makePool(cfg);
    const [rows] = await pool.query('SELECT VERSION() AS v');
    return { ok: true, info: { version: rows?.[0]?.v } };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { pool && (await pool.end()); } catch { /* ignore */ }
  }
}

async function execute(cfg, sql, readOnly) {
  const pool = await makePool(cfg);
  try {
    const conn = await pool.getConnection();
    try {
      if (readOnly || cfg.mode === 'readonly') {
        await conn.query('SET SESSION TRANSACTION READ ONLY'); // 纵深防御：会话级只读
      }
      const trimmed = sql.trim();
      const upper = trimmed.slice(0, 10).toUpperCase();
      const isQuery = upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.startsWith('SHOW') ||
        upper.startsWith('EXPLAIN') || upper.startsWith('DESCRIBE') || upper.startsWith('DESC') || upper.startsWith('VALUES') || upper.startsWith('TABLE');
      if (isQuery) {
        const [rows, fields] = await conn.query(trimmed);
        const flat = Array.isArray(rows) ? rows : [rows];
        return { rows: flat, rowCount: flat.length, fields: (fields || []).map((f) => f.name) };
      }
      const [result] = await conn.query(trimmed);
      const affected = result?.affectedRows ?? 0;
      return { rows: [], rowCount: affected, fields: [], changes: affected };
    } finally {
      conn.release();
    }
  } finally {
    try { await pool.end(); } catch { /* ignore */ }
  }
}

async function getSchema(cfg) {
  const pool = await makePool(cfg);
  try {
    if (!cfg.database) throw new Error('请在连接配置中指定数据库名');
    const [tables] = await pool.query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS approx_rows
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`, [cfg.database]);
    const result = [];
    for (const t of tables) {
      const [cols] = await pool.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS \`key\`, COLUMN_DEFAULT AS dflt, EXTRA
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [cfg.database, t.name]);
      result.push({
        name: t.name,
        type: t.type === 'VIEW' ? 'view' : 'table',
        approxRows: t.approx_rows,
        columns: cols.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable === 'YES', pk: c.key === 'PRI', default: c.dflt, extra: c.extra })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await pool.end(); } catch { /* ignore */ }
  }
}

module.exports = { kind, testConnection, execute, getSchema };
