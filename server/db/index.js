/**
 * 驱动注册表
 */
const sqlite = require('./drivers/sqlite');
const mysql = require('./drivers/mysql');
const postgres = require('./drivers/postgres');
const mssql = require('./drivers/mssql');

const DRIVERS = { sqlite, mysql, postgresql: postgres, mssql };

const DB_TYPES = [
  { id: 'sqlite', label: 'SQLite', fields: ['database'] },
  { id: 'mysql', label: 'MySQL / MariaDB', fields: ['host', 'port', 'user', 'password', 'database'] },
  { id: 'postgresql', label: 'PostgreSQL', fields: ['host', 'port', 'user', 'password', 'database'] },
  { id: 'mssql', label: 'SQL Server', fields: ['host', 'port', 'user', 'password', 'database'] },
];

function get(type) {
  const d = DRIVERS[type];
  if (!d) throw new Error(`不支持的数据库类型: ${type}`);
  return d;
}

module.exports = { DRIVERS, DB_TYPES, get };
