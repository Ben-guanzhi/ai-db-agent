/**
 * PostgreSQL 驱动（pg）
 */
const { Client } = require('pg');

const kind = 'postgres';

async function makeClient(cfg) {
  const client = new Client({
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port || 5432),
    user: cfg.user || 'postgres',
    password: cfg.password || '',
    database: cfg.database || 'postgres',
    connectionTimeoutMillis: 8000,
  });
  await client.connect();
  return client;
}

async function testConnection(cfg) {
  let client;
  try {
    client = await makeClient(cfg);
    const r = await client.query('SELECT version() AS v');
    return { ok: true, info: { version: r.rows?.[0]?.v } };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { client && (await client.end()); } catch { /* ignore */ }
  }
}

async function execute(cfg, sql, readOnly) {
  const client = await makeClient(cfg);
  try {
    if (readOnly || cfg.mode === 'readonly') {
      await client.query('BEGIN TRANSACTION READ ONLY'); // 纵深防御：事务级只读
    }
    const trimmed = sql.trim();
    const upper = trimmed.slice(0, 10).toUpperCase();
    const isQuery = upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.startsWith('SHOW') ||
      upper.startsWith('EXPLAIN') || upper.startsWith('VALUES') || upper.startsWith('TABLE');
    if (isQuery) {
      const r = await client.query(trimmed);
      if (readOnly || cfg.mode === 'readonly') await client.query('ROLLBACK');
      return { rows: r.rows, rowCount: r.rowCount, fields: r.fields.map((f) => f.name) };
    }
    const r = await client.query(trimmed);
    if (readOnly || cfg.mode === 'readonly') await client.query('ROLLBACK');
    return { rows: [], rowCount: r.rowCount, fields: [], changes: r.rowCount };
  } catch (e) {
    try { if (readOnly || cfg.mode === 'readonly') await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    try { await client.end(); } catch { /* ignore */ }
  }
}

async function getSchema(cfg) {
  const client = await makeClient(cfg);
  try {
    const tables = await client.query(
      `SELECT c.relname AS name, c.relkind AS kind, c.reltuples::bigint AS approx_rows
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`);
    const result = [];
    for (const t of tables.rows) {
      const cols = await client.query(
        `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t.name]);
      const pks = await client.query(
        `SELECT a.attname AS name
         FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = $1::regclass AND i.indisprimary`, [t.name]);
      const pkSet = new Set(pks.rows.map((r) => r.name));
      result.push({
        name: t.name,
        type: t.kind === 'v' || t.kind === 'm' ? 'view' : 'table',
        approxRows: t.approx_rows,
        columns: cols.rows.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable === 'YES', pk: pkSet.has(c.name), default: c.dflt })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await client.end(); } catch { /* ignore */ }
  }
}

module.exports = { kind, testConnection, execute, getSchema };
