/**
 * 契约门禁：内部引用完整性 + 分层依赖方向 + 外部依赖声明（机械化强制，不靠口头约定）。
 *
 * 方向规则（对齐架构红线与 Prisma lint:deps 思路）：
 *   1. providers/ 绝不反向依赖 ai-agent-core/（宿主能力如确认令牌校验器由参数注入）。
 *   2. sdk/ 是自包含独立包（@ai-db-agent/sdk）：不得相对引用 sdk/ 之外的文件，
 *      也不得 require/import ai-agent-core 或 providers。
 *   3. ai-agent-core/infra、llm 不依赖 api、transport、providers。
 *   4. ai-agent-core/core 不依赖 api、transport、providers（core 经 registry 消费 Provider facade）。
 *   5. 所有非内置外部模块（require 与静态 ESM import/from）必须在所属 package.json 声明
 *      dependencies / devDependencies / peerDependencies（可选动态 import('...') 视为插件除外）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');

const ROOT_DIR = path.join(__dirname, '..');
const ROOTS = ['ai-agent-core', 'providers', 'scripts', 'sdk'];
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|cjs|mjs)$/.test(entry.name)) files.push(full);
  }
}
for (const root of ROOTS) {
  const abs = path.join(ROOT_DIR, root);
  if (fs.existsSync(abs)) walk(abs);
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const sdkPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'sdk', 'package.json'), 'utf8'));

function declaredDeps(pkg) {
  return new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ]);
}

function pkgNameOf(spec) {
  return spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
}

function normalizeRel(p) {
  return path.relative(ROOT_DIR, p).replace(/\\/g, '/');
}

const violations = [];
let checked = 0;
let externalChecked = 0;

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const relFromRoot = normalizeRel(f);
  const isCjsOrJs = /\.(js|cjs)$/.test(f);
  const isInside = (prefix) => relFromRoot === prefix || relFromRoot.startsWith(`${prefix}/`);

  // 去掉注释避免扫描注释里的示例 require/import；正则用拼接构造避免本文件自匹配。
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specs = [];
  const reqRe = new RegExp('requ' + 'ire\\(\\s*[\'"]([^\'"]+)[\'"]\\s*\\)', 'g');
  for (const m of code.matchAll(reqRe)) {
    specs.push({ kind: 'require', spec: m[1] });
  }
  // 只查行首静态 ESM（import ... from / import 'x' / export ... from）；动态 import() 允许加载可选插件
  const esmFromRe = new RegExp('^\\s*(?:im' + 'port|ex' + 'port)\\b[^;\\n]*?\\bfrom\\s*[\'"]([^\'"]+)[\'"]', 'gm');
  const esmBareRe = new RegExp('^\\s*im' + 'port\\s*[\'"]([^\'"]+)[\'"]', 'gm');
  for (const m of code.matchAll(esmFromRe)) specs.push({ kind: 'import', spec: m[1] });
  for (const m of code.matchAll(esmBareRe)) specs.push({ kind: 'import', spec: m[1] });

  for (const { spec } of specs) {
    checked++;
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const resolved = spec.startsWith('/') ? spec : path.resolve(path.dirname(f), spec);
      const candidates = [resolved, `${resolved}.js`, `${resolved}.cjs`, `${resolved}.mjs`, `${resolved}.json`, path.join(resolved, 'index.js')];
      if (!candidates.some((c) => fs.existsSync(c))) {
        violations.push(`${relFromRoot} -> 缺失依赖: ${spec}`);
        continue;
      }
      const targetAbs = candidates.find((c) => fs.existsSync(c));
      const targetRel = normalizeRel(targetAbs);

      // 规则 1：providers 禁反向依赖 ai-agent-core
      if (isInside('providers') && targetRel.startsWith('ai-agent-core/')) {
        violations.push(`${relFromRoot} -> 禁止反向依赖 ai-agent-core：${spec}（宿主能力请经参数注入）`);
      }
      // 规则 2：sdk 自包含，禁止引用 sdk/ 外部文件
      if (isInside('sdk') && !targetRel.startsWith('sdk/')) {
        violations.push(`${relFromRoot} -> SDK 不得引用 sdk/ 外部模块：${spec}`);
      }
      // 规则 3：infra / llm 不依赖 api / transport / providers
      if (/^ai-agent-core\/(infra|llm)\//.test(relFromRoot)
        && /^(ai-agent-core\/(api|transport)\/|providers\/)/.test(targetRel)) {
        violations.push(`${relFromRoot} -> 下层模块不得依赖 api/transport/providers：${spec}`);
      }
      // 规则 4：core 不依赖 api / transport / providers
      if (isInside('ai-agent-core/core') && /^(ai-agent-core\/(api|transport)\/|providers\/)/.test(targetRel)) {
        violations.push(`${relFromRoot} -> core 不得依赖 api/transport/providers：${spec}`);
      }
      continue;
    }

    if (isBuiltin(spec)) continue;
    externalChecked++;
    const pkgName = pkgNameOf(spec);
    const isSdk = isInside('sdk');
    if (isSdk && (pkgName === 'ai-agent-core' || pkgName === 'providers')) {
      violations.push(`${relFromRoot} -> SDK 不得依赖宿主内部包：${spec}`);
    }
    const declared = declaredDeps(isSdk ? sdkPkg : rootPkg);
    if (!declared.has(pkgName)) {
      violations.push(`${relFromRoot} -> 外部依赖未在 ${isSdk ? 'sdk/' : ''}package.json 声明: ${spec}`);
    }
  }
}

const pass = violations.length === 0;
console.log(pass
  ? `契约门禁 OK（${files.length} 个文件 / ${checked} 处内部与模块引用，${externalChecked} 处外部依赖声明；分层方向规则全通过）`
  : `契约门禁失败：发现 ${violations.length} 处违规\n  ${violations.join('\n  ')}`);

process.exitCode = pass ? 0 : 1;
