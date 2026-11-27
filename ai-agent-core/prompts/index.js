/**
 * 提示词模板库加载器。
 * 模板独立于代码：{{var}} 插值、{{#each list}} 列表、{{#if key}} 条件。
 * 修改 md 文件即可调整 Agent 行为，无需重启（文件按 mtime 缓存）。
 */
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const cache = new Map();

function loadTemplate(name) {
  const file = path.join(DIR, name.endsWith('.md') ? name : `${name}.md`);
  const stat = fs.statSync(file);
  const cached = cache.get(file);
  if (cached && cached.mtime === stat.mtimeMs) return cached.text;
  const text = fs.readFileSync(file, 'utf8');
  cache.set(file, { mtime: stat.mtimeMs, text });
  return text;
}

function eachBlock(text, key, items) {
  const re = new RegExp(`\\{\\{#each ${key}\\}\\}([\\s\\S]*?)\\{\\{\\/each\\}\\}`, 'g');
  return text.replace(re, (_, body) => items.map((item) => {
    let out = body;
    for (const [k, v] of Object.entries(item || {})) {
      out = out.replace(new RegExp(`\\{\\{\\s*${escapeRe(k)}\\s*\\}\\}`, 'g'), String(v ?? ''));
    }
    return out;
  }).join(''));
}

function ifBlock(text, key, value) {
  const re = new RegExp(`\\{\\{#if ${key}\\}\\}([\\s\\S]*?)\\{\\{\\/if\\}\\}`, 'g');
  return text.replace(re, (_, body) => (value ? body : ''));
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 渲染模板 */
function render(name, vars = {}) {
  let text = loadTemplate(name);
  for (const [key, value] of Object.entries(vars)) {
    if (Array.isArray(value)) text = eachBlock(text, key, value);
    else text = ifBlock(text, key, value);
  }
  text = text.replace(/\{\{#if \w+\}\}[\s\S]*?\{\{\/if\}\}/g, '');
  text = text.replace(/\{\{#each \w+\}\}[\s\S]*?\{\{\/each\}\}/g, '');
  text = text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const value = key.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), vars);
    return value == null ? '' : String(value);
  });
  return text.trim();
}

/** 工具清单文档（动态工具注入段） */
function toolsDoc(tools = []) {
  const items = tools.map((t) => ({
    name: t.name,
    description: t.description || '',
    parameters: JSON.stringify(t.parameters || {}, null, 0),
    when_to_use: t.when_to_use || '按需调用。',
  }));
  return render('system.tools-dynamic', { tools: items });
}

/** 内置工具定义（文档用途 + 与注册表对齐的 when_to_use 来源） */
function builtinToolDocs() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, 'tools.json'), 'utf8'));
  } catch {
    return [];
  }
}

function listTemplates() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.md') || f.endsWith('.json'));
}

module.exports = { render, toolsDoc, builtinToolDocs, listTemplates, DIR };
