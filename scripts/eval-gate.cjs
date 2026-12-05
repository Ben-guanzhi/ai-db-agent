#!/usr/bin/env node
/**
 * v4 #14 CLI: replay 语料 -> 语义回归门禁 -> 趋势报告 -> 可选脱敏数据导出。
 *
 * 用法：
 *   node scripts/eval-gate.cjs                          # warn 模式（校准期）
 *   node scripts/eval-gate.cjs --harden                  # 硬化门禁（跨平台）
 *   node scripts/eval-gate.cjs --export                  # 额外导出脱敏微调数据
 *
 * 脱敏钩子必须注入：生产链路应由 facade/mcp-facade 的 data.mask 提供
 * （复用内核 masking），此处默认用形态层最小兜底，只为离线语法测试，
 * 不替代内核脱敏（红线：禁止 agent 层自制脱敏规则）。
 */
const path = require('node:path');
const { GateMode, runGate, writeTrend, exportFineTune } = require('../ai-agent-core/core/eval-gate');

const CORPUS = path.join(__dirname, '..', 'eval', 'corpus');
const harden = process.argv.includes('--harden') || process.env.EVAL_GATE_MODE === 'harden';
const mode = harden ? GateMode.HARDEN : GateMode.WARN;
const threshold = Number(process.env.EVAL_GATE_THRESHOLD || '1');

// 离线兜底脱敏：仅用于本脚本在无 facade 环境下的语法自检。生产必须在
// 外部注入内核 masking 语义的 sanitize（见 exportFineTune 的调用点）。
const fallbackSanitize = (s) => String(s).replace(/[\w.-]+@[\w.-]+/g, '<email>').replace(/\b\d{11,19}\b/g, '<number>');

function main() {
  const report = runGate(CORPUS, { mode, threshold });
  const trend = writeTrend(report);
  console.log(`[eval-gate] mode=${report.mode} passRate=${(report.passRate * 100).toFixed(1)}% ` +
    `rules=${report.passedRules}/${report.totalRules} sessions=${report.sessions}`);
  for (const f of report.failing) {
    for (const r of f.failedRules) {
      console.error(`  FAIL ${f.file}: ${r.name}: ${r.reason}`);
    }
  }
  console.log(`[eval-gate] trend -> ${trend.jsonlPath}, ${trend.mdPath}`);

  if (process.argv.includes('--export')) {
    const exported = exportFineTune(CORPUS, { sanitize: fallbackSanitize });
    console.log(`[eval-gate] finetune export -> ${exported.outPath} (${exported.count} records, masked)`);
  }

  if (report.blocked) {
    console.error(`[eval-gate] BLOCKED: passRate ${report.passRate} < threshold ${report.threshold}`);
    process.exit(1);
  }
}

main();
