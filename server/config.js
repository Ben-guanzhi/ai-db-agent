/**
 * 配置存储 —— 连接配置与全局设置持久化到 data/config.json
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS = {
  llm: {
    provider: 'demo', // demo | inprocess（内置引擎） | openai（Ollama / LM Studio / vLLM 等本地服务）
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: '',
    modelFile: '', // provider=inprocess 时使用 models/ 下的 GGUF 文件名
    apiKey: '', // 本地服务通常留空
    temperature: 0.2,
    maxSteps: 8,
  },
  security: {
    confirmWrites: true, // 读写模式下，写 SQL 是否需要用户逐条确认
  },
  connections: [],
};

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  ensureDataDir();
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    cfg = {};
  }
  const merged = {
    ...DEFAULTS,
    ...cfg,
    llm: { ...DEFAULTS.llm, ...(cfg.llm || {}) },
    security: { ...DEFAULTS.security, ...(cfg.security || {}) },
    connections: Array.isArray(cfg.connections) ? cfg.connections : [],
  };
  return merged;
}

function save(cfg) {
  ensureDataDir();
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
}

function newId() {
  return crypto.randomUUID();
}

function update(fn) {
  const cfg = load();
  const result = fn(cfg);
  save(cfg);
  return result;
}

/** 对外返回的连接对象：隐藏密码明文 */
function sanitizeConnection(conn) {
  if (!conn) return conn;
  const { password, ...rest } = conn;
  return { ...rest, hasPassword: Boolean(password) };
}

/** 合并连接更新：空密码表示保留原密码 */
function mergeConnectionPatch(existing, patch) {
  const next = { ...existing, ...patch };
  if (!patch.password && existing.password) next.password = existing.password;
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
  sanitizeConnection,
  mergeConnectionPatch,
};
