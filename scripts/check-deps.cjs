/** 一致性检查：内部 require 引用与 package.json 依赖 */
const fs = require('node:fs');
const path = require('node:path');

const ROOTS = ['ai-agent-core', 'providers', 'scripts'];
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.cjs')) files.push(full);
  }
}
for (const root of ROOTS) walk(path.join(__dirname, '..', root));

let bad = 0;
let checked = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const reqs = [...src.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)].map((m) => m[1]);
  for (const r of reqs) {
    checked++;
    const resolved = path.resolve(path.dirname(f), r);
    const candidates = [resolved, `${resolved}.js`, `${resolved}.json`, path.join(resolved, 'index.js')];
    if (!candidates.some((c) => fs.existsSync(c))) {
      console.log(`${path.relative(path.join(__dirname, '..'), f)} -> 缺失依赖: ${r}`);
      bad++;
    }
  }
}
console.log(bad === 0 ? `内部依赖完整 OK（${files.length} 个文件 / ${checked} 处引用）` : `有 ${bad} 处缺失`);

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
console.log('dependencies:', JSON.stringify(pkg.dependencies));
process.exitCode = bad === 0 ? 0 : 1;
