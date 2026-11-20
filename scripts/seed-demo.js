/**
 * 初始化演示数据库 data/demo.sqlite
 * 场景：一家公司的人事/项目数据，便于演示 AI 查询、统计、插入等操作
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = process.argv[2] ? path.resolve(process.argv[2]) : path.join(DATA_DIR, 'demo.sqlite');

fs.mkdirSync(path.dirname(FILE), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(FILE + suffix, { force: true }); } catch { /* ignore */ }
}

const db = new DatabaseSync(FILE);

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE departments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  location TEXT
);

CREATE TABLE employees (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  title TEXT,
  salary REAL NOT NULL,
  hired_at TEXT NOT NULL
);

CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  budget REAL NOT NULL,
  status TEXT CHECK (status IN ('planning','active','done','cancelled')) DEFAULT 'planning'
);

CREATE TABLE employee_projects (
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  role TEXT,
  PRIMARY KEY (employee_id, project_id)
);
`);

const departments = [
  [1, '研发部', '北京'],
  [2, '市场部', '上海'],
  [3, '财务部', '北京'],
  [4, '人事部', '远程'],
];
const employees = [
  [1, '张伟', 1, '高级工程师', 28000, '2021-03-15'],
  [2, '李娜', 1, '前端工程师', 21000, '2022-07-01'],
  [3, '王强', 1, '测试工程师', 18000, '2023-01-10'],
  [4, '赵敏', 2, '市场经理', 24000, '2020-11-20'],
  [5, '刘洋', 2, '运营专员', 15000, '2023-05-08'],
  [6, '陈静', 3, '会计', 16000, '2021-09-01'],
  [7, '杨帆', 4, 'HRBP', 17000, '2022-04-18'],
  [8, '周婷', 1, '架构师', 35000, '2019-06-03'],
];
const projects = [
  [1, '核心系统重构', 1200000, 'active'],
  [2, '官网改版', 300000, 'done'],
  [3, '数据中台', 900000, 'active'],
  [4, '年度营销活动', 450000, 'planning'],
  [5, '内部工具链', 150000, 'cancelled'],
];
const employeeProjects = [
  [1, 1, '负责人'], [2, 1, '成员'], [3, 1, '成员'],
  [2, 2, '负责人'], [8, 2, '顾问'],
  [1, 3, '成员'], [8, 3, '负责人'], [6, 3, '成员'],
  [4, 4, '负责人'], [5, 4, '成员'],
  [3, 5, '成员'],
];

const ins = (table, cols, rows) => {
  const stmt = db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
  for (const r of rows) stmt.run(...r);
};
ins('departments', ['id', 'name', 'location'], departments);
ins('employees', ['id', 'name', 'department_id', 'title', 'salary', 'hired_at'], employees);
ins('projects', ['id', 'name', 'budget', 'status'], projects);
ins('employee_projects', ['employee_id', 'project_id', 'role'], employeeProjects);

const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
console.log(`演示数据库已生成: ${FILE}`);
console.log(`  departments=${count('departments')}  employees=${count('employees')}  projects=${count('projects')}  employee_projects=${count('employee_projects')}`);
db.close();
