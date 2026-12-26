/**
 * PostgreSQL 内置 Provider（pg）
 * 驱动层兜底：只读模式使用 BEGIN TRANSACTION READ ONLY。
 */
const { Client } = require('pg');
const net = require('node:net');
const { BaseProvider } = require('../_kit/provider');
const { blockWritesTo } = require('../_kit/hooks');

const dialect = 'postgres';
const label = 'PostgreSQL';
const fields = [
  { name: 'host', label: '主机', required: true, placeholder: '127.0.0.1' },
  { name: 'port', label: '端口', required: false, placeholder: '5432', type: 'number' },
  { name: 'user', label: '用户名', required: true, placeholder: 'postgres' },
  { name: 'password', label: '密码', required: false, type: 'password' },
  { name: 'database', label: '数据库名', required: true, placeholder: 'postgres' },
];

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

/** PostgreSQL CancelRequest 协议报文（16 字节，无需密码/认证握手）。 */
function sendPgCancel(cfg, processID, secretKey) {
  return new Promise((resolve) => {
    if (!processID || secretKey === undefined || secretKey === null) return resolve();
    const buf = Buffer.alloc(16);
    buf.writeInt32BE(16, 0);
    buf.writeInt32BE(80877102, 4);
    buf.writeInt32BE(processID, 8);
    buf.writeInt32BE(secretKey, 12);
    const sock = net.createConnection({
      host: cfg.host || '127.0.0.1',
      port: Number(cfg.port || 5432),
    });
    const done = () => { try { sock.destroy(); } catch { /* ignore */ } resolve(); };
    const timer = setTimeout(done, 1500);
    sock.once('connect', () => sock.end(buf));
    sock.once('close', () => { clearTimeout(timer); done(); });
    sock.once('error', () => { clearTimeout(timer); done(); });
  });
}

async function execute(cfg, sql, readOnly, opts = {}) {
  const signal = opts.signal;
  const client = await makeClient(cfg);
  let inTx = false;
  let aborted = false;
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    // 先发协议级 CancelRequest 让服务端中止当前语句；随后关闭本连接，
    // 确保超时 Promise 之外不会留下卡死事务的会话。
    sendPgCancel(cfg, client.processID, client.secretKey).finally(() => {
      try { client.end().catch(() => {}); } catch { /* ignore */ }
    });
  };
  try {
    if (readOnly) { await client.query('BEGIN TRANSACTION READ ONLY'); inTx = true; }
    if (signal?.aborted) { onAbort(); throw new Error('查询已被取消'); }
    signal?.addEventListener('abort', onAbort, { once: true });
    const trimmed = String(sql).trim().replace(/;\s*$/, '');
    const isQuery = /^\s*(SELECT|WITH|SHOW|EXPLAIN|VALUES|TABLE)\b/i.test(trimmed);
    const r = await client.query(trimmed);
    if (inTx && !aborted) { await client.query('ROLLBACK'); inTx = false; }
    if (isQuery) {
      return { rows: r.rows || [], rowCount: r.rowCount ?? (r.rows || []).length, fields: (r.fields || []).map((f) => f.name) };
    }
    return { rows: [], rowCount: r.rowCount ?? 0, fields: [], changes: r.rowCount ?? 0 };
  } catch (e) {
    try { if (inTx && !aborted) await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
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
    let fkRows = [];
    try {
      const fks = await client.query(
        `SELECT rel.relname AS t, att.attname AS c, frel.relname AS rt, fatt.attname AS rc
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_class frel ON frel.oid = con.confrelid
         JOIN pg_namespace n ON n.oid = rel.relnamespace
         JOIN LATERAL unnest(con.conkey, con.confkey) AS k(attnum, fattnum) ON true
         JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
         JOIN pg_attribute fatt ON fatt.attrelid = con.confrelid AND fatt.attnum = k.fattnum
         WHERE con.contype = 'f' AND n.nspname = 'public'`);
      fkRows = fks.rows || [];
    } catch { fkRows = []; }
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
        foreignKeys: fkRows.filter((f) => f.t === t.name).map((f) => ({ column: f.c, refTable: f.rt, refColumn: f.rc })),
      });
    }
    return { tables: result, views: result.filter((t) => t.type === 'view').map((t) => t.name) };
  } finally {
    try { await client.end(); } catch { /* ignore */ }
  }
}

function create({ id, name, connection, mode, options = {}, guard = {}, confirm = null }) {
  const provider = new BaseProvider({ id, name, dialect, driver: { testConnection, execute, getSchema }, connection, mode, confirm, ...options });
  if (guard.blockedTables?.length) provider.addGuardHook(blockWritesTo(guard.blockedTables), 'blockedTables');
  return provider;
}

const driver = { testConnection, execute, getSchema, cancellable: true };
module.exports = { type: 'postgresql', dialect, label, fields, create, driver };
