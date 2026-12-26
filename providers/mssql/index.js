/**
 * SQL Server 内置 Provider（mssql）
 * 驱动层兜底：只读模式使用 READ UNCOMMITTED 会话（不锁表）。
 */
const sql = require('mssql');
const { BaseProvider } = require('../_kit/provider');
const { blockWritesTo } = require('../_kit/hooks');

const dialect = 'mssql';
const label = 'SQL Server';
const fields = [
  { name: 'host', label: '主机', required: true, placeholder: '127.0.0.1' },
  { name: 'port', label: '端口', required: false, placeholder: '1433', type: 'number' },
  { name: 'user', label: '用户名', required: true, placeholder: 'sa' },
  { name: 'password', label: '密码', required: false, type: 'password' },
  { name: 'database', label: '数据库名', required: true },
];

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

async function execute(cfg, sqlText, readOnly, opts = {}) {
  const signal = opts.signal;
  const pool = await makePool(cfg);
  let req = null;
  let aborted = false;
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    try { req?.cancel(); } catch { /* ignore */ }
    try { pool.close(); } catch { /* ignore */ }
  };
  try {
    if (signal?.aborted) { onAbort(); throw new Error('查询已被取消'); }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (readOnly) await pool.request().query('SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED');
    req = pool.request();
    const trimmed = String(sqlText).trim().replace(/;\s*$/, '');
    const r = await req.query(trimmed);
    if (/^\s*(SELECT|WITH|EXPLAIN)\b/i.test(trimmed)) {
      return { rows: r.recordset || [], rowCount: (r.recordset || []).length, fields: r.recordset?.length ? Object.keys(r.recordset[0]) : [] };
    }
    return { rows: [], rowCount: r.rowsAffected?.[0] ?? 0, fields: [], changes: r.rowsAffected?.[0] ?? 0 };
  } finally {
    signal?.removeEventListener('abort', onAbort);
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
    let fkRows = [];
    try {
      const fks = await pool.request().query(
        `SELECT OBJECT_NAME(fkc.parent_object_id) AS t, pc.name AS c,
                OBJECT_NAME(fkc.referenced_object_id) AS rt, rc.name AS rc
         FROM sys.foreign_key_columns fkc
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id`);
      fkRows = fks.recordset || [];
    } catch { fkRows = []; }
    const result = [];
    for (const t of tables.recordset) {
      const cols = await pool.request()
        .input('name', sql.NVarChar, t.name)
        .query(`SELECT c.name, ty.name AS type, c.is_nullable, c.is_identity
                FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
                WHERE c.object_id = OBJECT_ID(@name) ORDER BY c.column_id`);
      const pks = await pool.request()
        .input('name', sql.NVarChar, t.name)
        .query(`SELECT c.name FROM sys.indexes i
                JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                WHERE i.is_primary_key = 1 AND OBJECT_NAME(i.object_id) = @name`);
      const pkSet = new Set(pks.recordset.map((r) => r.name));
      result.push({
        name: t.name,
        type: t.type_desc === 'VIEW' ? 'view' : 'table',
        approxRows: t.approx_rows,
        columns: cols.recordset.map((c) => ({ name: c.name, type: c.type, nullable: Boolean(c.is_nullable), pk: pkSet.has(c.name) })),
        foreignKeys: fkRows.filter((f) => f.t === t.name).map((f) => ({ column: f.c, refTable: f.rt, refColumn: f.rc })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await pool.close(); } catch { /* ignore */ }
  }
}

function create({ id, name, connection, mode, options = {}, guard = {}, confirm = null }) {
  const provider = new BaseProvider({ id, name, dialect, driver: { testConnection, execute, getSchema }, connection, mode, confirm, ...options });
  if (guard.blockedTables?.length) provider.addGuardHook(blockWritesTo(guard.blockedTables), 'blockedTables');
  return provider;
}

const driver = { testConnection, execute, getSchema, cancellable: true };
module.exports = { type: 'mssql', dialect, label, fields, create, driver };
