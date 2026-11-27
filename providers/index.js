/**
 * 内置 Provider 注册表（providers/）
 * 内置驱动 = Provider Protocol 的第一种实现，不再被 Agent 私有依赖。
 */
const sqlite = require('./sqlite');
const mysql = require('./mysql');
const postgres = require('./postgres');
const mssql = require('./mssql');

const MODULES = { sqlite, mysql, postgresql: postgres, postgres, mssql };

const TYPES = [
  { id: 'sqlite', label: sqlite.label, dialect: sqlite.dialect, fields: sqlite.fields },
  { id: 'mysql', label: mysql.label, dialect: mysql.dialect, fields: mysql.fields },
  { id: 'postgresql', label: postgres.label, dialect: postgres.dialect, fields: postgres.fields },
  { id: 'mssql', label: mssql.label, dialect: mssql.dialect, fields: mssql.fields },
];

function moduleFor(type) {
  const mod = MODULES[type];
  if (!mod) throw new Error(`不支持的数据源类型: ${type}`);
  return mod;
}

/** 用一份配置创建一个内置 Provider 实例（不注册） */
function create(type, opts) {
  const mod = moduleFor(type);
  return mod.create(opts);
}

/** 用表单参数测试连接（无需持久化） */
async function test({ type, config }) {
  const mod = moduleFor(type);
  try {
    return await mod.driver.testConnection(config);
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { TYPES, create, test, moduleFor };
