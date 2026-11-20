/**
 * SQL Server 驱动（mssql）
 */
const sql = require('mssql');

const kind = 'mssql';

async function makePool(cfg) {
  const config = {
    server: cfg.host || '127.0.0.1',
    port: Number(cfg.port || 1433),
    user: cfg.user || 'sa',
    password: cfg.password || '',
    database: cfg.database || 'master',
    options: { encrypt: false, trustServerCertificate: true, connectTimeout: 8000 },
    pool: { max: 4 },
  };
  return new sql.ConnectionPool(config).connect();
}

async function testConnection(cfg) {
  let pool;
  try {
    pool = await makePool(cfg);
    const r = await pool.request().query('SELECT @@VERSION AS v');
    return { ok: true, info: { version: r.recordset?.[0]?.v } };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { pool && (await pool.close()); } catch { /* ignore */ }
  }
}

async function execute(cfg, sqlText, readOnly) {
  const pool = await makePool(cfg);
  try {
    const req = pool.request();
    if (readOnly || cfg.mode === 'readonly') {
      await req.query('SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED');
    }
    const trimmed = sqlText.trim();
    const upper = trimmed.slice(0, 10).toUpperCase();
    const isQuery = upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.startsWith('EXPLAIN');
    const r = await req.query(trimmed);
    if (isQuery) {
      return { rows: r.recordset, rowCount: r.recordset.length, fields: r.recordset.length ? Object.keys(r.recordset[0]) : [] };
    }
    return { rows: [], rowCount: r.rowsAffected?.[0] ?? 0, fields: [], changes: r.rowsAffected?.[0] ?? 0 };
  } finally {
    try { await pool.close(); } catch { /* ignore */ }
  }
}

async function getSchema(cfg) {
  const pool = await makePool(cfg);
  try {
    const tables = await pool.request().query(
      `SELECT t.name, t.type_desc, p.rows AS approx_rows
       FROM sys.objects t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0,1)
       WHERE t.type IN ('U','V') ORDER BY t.name`);
    const result = [];
    for (const t of tables.recordset) {
      const cols = await pool.request()
        .input('tn', sql.NVarChar, t.name)
        .query(`SELECT c.name, ty.name AS type, c.is_nullable, c.max_length
                FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
                WHERE c.object_id = OBJECT_ID(@tn) ORDER BY c.column_id`);
      const pkCols = await pool.request()
        .input('tn', sql.NVarChar, t.name)
        .query(`SELECT col.name FROM sys.indexes i
                JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
                WHERE i.object_id = OBJECT_ID(@tn) AND i.is_primary_key = 1`);
      const pkSet = new Set(pkCols.recordset.map((r) => r.name));
      result.push({
        name: t.name,
        type: t.type_desc === 'VIEW' ? 'view' : 'table',
        approxRows: t.approx_rows,
        columns: cols.recordset.map((c) => ({ name: c.name, type: c.type, nullable: Boolean(c.is_nullable), pk: pkSet.has(c.name) })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await pool.close(); } catch { /* ignore */ }
  }
}

module.exports = { kind, testConnection, execute, getSchema };
