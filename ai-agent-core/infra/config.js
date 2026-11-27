/**
 * 配置存储（v2）：数据源（providers）与全局设置持久化到 data/config.json。
 *
 * v1 的 connections 会在首次加载时自动迁移为 inproc 内置 Provider，
 * 原有 id 保持不变，因此前端与旧书签不会失效。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = process.env.AI_DB_AGENT_DATA_DIR
  ? path.resolve(process.env.AI_DB_AGENT_DATA_DIR)
  : path.join(__dirname, '..', '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS = {
  version: 2,
  llm: {
    provider: 'demo', // demo | llamaserver
    modelFile: '',
    deepModelFile: '', // 可选：深档专用模型（留空则两档共用同一模型，差异来自提示词与预算）
    temperature: 0.2,
    maxSteps: 8,
    router: true,
    timeoutMs: 180000, // 单次模型调用超时；大模型档在慢机器上需要调大
  },
  security: {
    confirmWrites: true,
    maxRows: 200,
    timeoutMs: 30000,
    explainPreflight: false,
  },
  providers: [],
  embedClients: [],
  audit: { enabled: true, maxEntries: 500 },
};

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function migrateConnection(conn) {
  const { id, name, type, mode, password, createdAt, ...rest } = conn;
  return {
    id: id || crypto.randomUUID(),
    name: name || `${type} 数据源`,
    kind: 'builtin',
    type,
    transport: 'inproc',
    dialect: type === 'postgresql' ? 'postgres' : type,
    mode: mode === 'readwrite' ? 'readwrite' : 'readonly',
    config: { ...rest, password: password || '' },
    guard: {},
    createdAt: createdAt || new Date().toISOString(),
  };
}

function normalizeProvider(p) {
  if (!p || !p.id || !p.kind) return null;
  return {
    id: p.id,
    name: p.name || '未命名数据源',
    kind: p.kind, // builtin | stdio | http | mcp
    type: p.type || null,
    transport: p.transport || (p.kind === 'builtin' ? 'inproc' : p.kind === 'mcp' ? 'mcp' : p.kind),
    dialect: p.dialect || p.type || 'unknown',
    mode: p.mode === 'readwrite' ? 'readwrite' : 'readonly',
    config: p.config || {},
    options: p.options || {},
    guard: p.guard || {},
    createdAt: p.createdAt || new Date().toISOString(),
  };
}

function load() {
  ensureDataDir();
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { raw = {}; }
  const legacy = Array.isArray(raw.connections) ? raw.connections.map(migrateConnection) : [];
  const providers = [
    ...legacy,
    ...(Array.isArray(raw.providers) ? raw.providers.map(normalizeProvider).filter(Boolean) : []),
  ];
  // 去重（后出现的覆盖先出现的）
  const byId = new Map();
  for (const p of providers) byId.set(p.id, p);

  const cfg = {
    ...DEFAULTS,
    ...raw,
    llm: { ...DEFAULTS.llm, ...(raw.llm || {}) },
    security: { ...DEFAULTS.security, ...(raw.security || {}) },
    audit: { ...DEFAULTS.audit, ...(raw.audit || {}) },
    providers: [...byId.values()],
    embedClients: Array.isArray(raw.embedClients) ? raw.embedClients : [],
  };
  delete cfg.connections;
  cfg.version = 2;
  return cfg;
}

function save(cfg) {
  ensureDataDir();
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
}

function update(fn) {
  const cfg = load();
  const result = fn(cfg);
  save(cfg);
  return result;
}

function newId(prefix = 'ds') {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

/** 数据源对外视图：隐藏密码，只暴露 hasPassword */
function sanitizeProvider(p) {
  if (!p) return p;
  const cfg = { ...(p.config || {}) };
  const hasPassword = Boolean(cfg.password);
  delete cfg.password;
  if (cfg.headers && typeof cfg.headers === 'object') {
    cfg.headers = Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, v ? '***' : '']));
  }
  return { ...p, config: cfg, hasPassword };
}

/** 合并数据源更新：空密码表示保留原密码 */
function mergeProviderPatch(existing, patch) {
  const next = { ...existing, ...patch };
  next.config = { ...(existing.config || {}), ...(patch.config || {}) };
  if (patch.config && !patch.config.password && existing.config?.password) next.config.password = existing.config.password;
  if (patch.config?.headers && existing.config?.headers) {
    next.config.headers = { ...existing.config.headers, ...patch.config.headers };
  }
  next.mode = next.mode === 'readwrite' ? 'readwrite' : 'readonly';
  return next;
}

module.exports = {
  DATA_DIR,
  CONFIG_FILE,
  DEFAULTS,
  load,
  save,
  update,
  newId,
  sanitizeProvider,
  mergeProviderPatch,
  migrateConnection,
};
