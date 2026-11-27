/**
 * MySQL / MariaDB 内置 Provider（mysql2/promise）
 * 驱动层兜底：只读模式设置 SESSION TRANSACTION READ ONLY。
 */
const mysql = require('mysql2/promise');
const { BaseProvider } = require('../_kit/provider');
const { blockWritesTo } = require('../_kit/hooks');

const dialect = 'mysql';
const label = 'MySQL / MariaDB';
const fields = [
  { name: 'host', label: '主机', required: true, placeholder: '127.0.0.1' },
  { name: 'port', label: '端口', required: false, placeholder: '3306', type: 'number' },
  { name: 'user', label: '用户名', required: true },
  { name: 'password', label: '密码', required: false, type: 'password' },
  { name: 'database', label: '数据库名', required: true },
];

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
      if (readOnly) await conn.query('SET SESSION TRANSACTION READ ONLY');
      const trimmed = String(sql).trim().replace(/;\s*$/, '');
      const isQuery = /^\s*(SELECT|WITH|SHOW|EXPLAIN|DESCRIBE|DESC|VALUES|TABLE)\b/i.test(trimmed);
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
    let fkRows = [];
    try {
      const [fks] = await pool.query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc
         FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY TABLE_NAME, ORDINAL_POSITION`, [cfg.database]);
      fkRows = fks || [];
    } catch { fkRows = []; }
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
        foreignKeys: fkRows.filter((f) => f.t === t.name).map((f) => ({ column: f.c, refTable: f.rt, refColumn: f.rc })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await pool.end(); } catch { /* ignore */ }
  }
}

function create({ id, name, connection, mode, options = {}, guard = {}, confirm = null }) {
  const provider = new BaseProvider({ id, name, dialect, driver: { testConnection, execute, getSchema }, connection, mode, confirm, ...options });
  if (guard.blockedTables?.length) provider.addGuardHook(blockWritesTo(guard.blockedTables), 'blockedTables');
  return provider;
}

module.exports = { type: 'mysql', dialect, label, fields, create, driver: { testConnection, execute, getSchema } };
