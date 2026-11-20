/** 最终一致性检查：内部 require 引用与 package.json 依赖 */
const fs = require('fs');
const path = require('path');
const files = ['server/index.js', 'server/llm/index.js', 'server/llm/llamaserver.js', 'server/llm/agent.js', 'server/llm/demo-agent.js', 'server/llm/tool-parse.js'];
let bad = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const reqs = [...src.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)].map((m) => m[1]);
  for (const r of reqs) {
    const resolved = path.resolve(path.dirname(f), r);
    const candidates = [resolved, resolved + '.js', resolved + '.json', path.join(resolved, 'index.js')];
    if (!candidates.some((c) => fs.existsSync(c))) { console.log(`${f} -> 缺失依赖: ${r}`); bad++; }
  }
}
console.log(bad === 0 ? '内部依赖完整 OK' : `有 ${bad} 处缺失`);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
console.log('dependencies:', JSON.stringify(pkg.dependencies));
const leftovers = fs.existsSync('node_modules/node-llama-cpp') ? 'node-llama-cpp 仍存在' : 'node_modules 已清理';
console.log(leftovers);
