#!/usr/bin/env node
/**
 * v4 #14 CI 入口：评测门禁「警告模式一周 → 硬化」的自动切换器。
 *
 * 设计动机（architecture-redesign-v4 §六 迁移与回滚）：
 *   评测门禁先警告模式一周，校准评测集质量，防止阈值误伤合法合并；
 *   一周期满后切到 --harden 硬门禁。
 *
 * 硬编码「谁在什么时候手动改 CI」会漂移，因此把切换条件做成可验证的数据门：
 *   - 读取 data/eval-trend.jsonl 的 warn 模式记录；
 *   - 若存在跨度 ≥ WARN_PERIOD_DAYS 且全绿的校准证据 → 以 harden 模式运行；
 *   - 否则以 warn 模式运行，并明确打印「尚在警告期 + 硬化将自动生效的日期」。
 *
 * 这样：日历一周未到时不会冒充硬门禁（诚实铁律），日历到了又无需人肉改 CI。
 * EVAL_GATE_FORCE_MODE=warn|harden 可显式覆盖（用于演练/回滚，见 v4 §六）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { runGate } = require('../ai-agent-core/core/eval-gate');

const CORPUS = path.join(__dirname, '..', 'eval', 'corpus');
const TREND = path.join(__dirname, '..', 'data', 'eval-trend.jsonl');
const WARN_PERIOD_DAYS = Number(process.env.EVAL_WARN_DAYS || '7');
const THRESHOLD = Number(process.env.EVAL_GATE_THRESHOLD || '1');

function readWarnSpans(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { count: 0, days: 0, allGreen: false, first: null, last: null }; }
  const stamps = [];
  let allGreen = true;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.mode !== 'warn') continue;
    stamps.push(Date.parse(e.at));
    if (e.blocked || e.passRate < THRESHOLD) allGreen = false;
  }
  const valid = stamps.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const days = valid.length >= 2 ? (valid[valid.length - 1] - valid[0]) / 86400000 : 0;
  return { count: valid.length, days, allGreen, first: valid[0] || null, last: valid[valid.length - 1] || null };
}

function main() {
  const spans = readWarnSpans(TREND);
  const calibrated = spans.count >= 2 && spans.days >= WARN_PERIOD_DAYS && spans.allGreen;
  const forced = process.env.EVAL_GATE_FORCE_MODE;
  let mode;
  let reason;
  if (forced === 'harden' || forced === 'warn') {
    mode = forced;
    reason = `forced by EVAL_GATE_FORCE_MODE=${forced}`;
  } else if (calibrated) {
    mode = 'harden';
    reason = `warn calibration satisfied: ${spans.days.toFixed(1)}d >= ${WARN_PERIOD_DAYS}d, ${spans.count} green runs`;
  } else {
    mode = 'warn';
    if (spans.first && !spans.allGreen) {
      reason = 'warn calibration incomplete: a non-green run exists; threshold needs review';
    } else {
      const remain = spans.first ? WARN_PERIOD_DAYS - spans.days : WARN_PERIOD_DAYS;
      const due = spans.last ? new Date(spans.last + remain * 86400000).toISOString().slice(0, 10) : 'n/a';
      reason = `warn calibration in progress: ${spans.days.toFixed(1)}d/${WARN_PERIOD_DAYS}d, ${spans.count} run(s); auto-harden ~${due}`;
    }
  }

  const report = runGate(CORPUS, { mode, threshold: THRESHOLD });
  console.log(`[eval-gate-ci] mode=${report.mode} reason="${reason}"`);
  console.log(`[eval-gate-ci] passRate=${(report.passRate * 100).toFixed(1)}% rules=${report.passedRules}/${report.totalRules} sessions=${report.sessions}`);
  for (const f of report.failing) {
    for (const r of f.failedRules) console.error(`  FAIL ${f.file}: ${r.name}: ${r.reason}`);
  }
  if (mode === 'warn' && report.failing.length) {
    console.error('[eval-gate-ci] warn mode: failing rules are reported but do not block (calibration period)');
  }
  if (report.blocked) {
    console.error(`[eval-gate-ci] BLOCKED: passRate ${report.passRate} < threshold ${report.threshold}`);
    process.exit(1);
  }
}

main();
