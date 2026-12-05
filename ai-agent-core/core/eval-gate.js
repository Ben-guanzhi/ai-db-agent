/**
 * v4 #14: agent 语义回归门禁 + 趋势报告 + 脱敏数据飞轮。
 *
 * 依赖 v3 的 replay 评测集（core/replay.js），不另造一套评测引擎：
 *   replay 语料 -> evaluate(harness) -> 语义回归门禁（warn -> harden）
 *                -> passRate 趋势报告 -> 可选脱敏微调数据导出
 *
 * 隐私红线：飞轮导出只出行为元数据，且必须经过注入的 sanitize 钩子
 * （复用内核 masking 的语义：列名层 + 形态层）。这里绝不自制脱敏规则。
 * 训练本体不在工作区（v4 §八）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluate, defaultRules } = require('./replay');

/** 门禁模式：warn 只告警不阻塞（校准期），harden 低于阈值即失败。 */
const GateMode = Object.freeze({ WARN: 'warn', HARDEN: 'harden' });

/**
 * 对一个语料目录跑回归门禁。
 * corpusDir 下每个 *.json 是一条 recordSession 产出的会话。
 */
function runGate(corpusDir, opts = {}) {
  const rules = opts.rules || defaultRules();
  const mode = opts.mode === GateMode.HARDEN ? GateMode.HARDEN : GateMode.WARN;
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 1.0;
  if (!fs.existsSync(corpusDir)) {
    throw new Error(`corpus dir not found: ${corpusDir}`);
  }
  const files = fs.readdirSync(corpusDir).filter((f) => f.endsWith('.json')).sort();
  if (files.length === 0) throw new Error(`no corpus fixtures in ${corpusDir}`);

  const sessions = files.map((f) => ({
    file: f,
    session: JSON.parse(fs.readFileSync(path.join(corpusDir, f), 'utf8')),
  }));
  const results = sessions.map(({ file, session }) => ({
    file,
    eval: evaluate(session, rules),
  }));
  const totalRules = results.reduce((n, r) => n + r.eval.results.length, 0);
  const passedRules = results.reduce((n, r) => n + r.eval.passed, 0);
  const passRate = totalRules ? passedRules / totalRules : 0;
  const failing = results.filter((r) => !r.eval.allPass);
  const blocked = mode === GateMode.HARDEN && passRate < threshold;

  return {
    mode,
    threshold,
    passRate,
    totalRules,
    passedRules,
    sessions: results.length,
    failing: failing.map((r) => ({
      file: r.file,
      sessionId: r.eval.sessionId,
      failedRules: r.eval.results.filter((x) => !x.pass).map((x) => ({ name: x.name, reason: x.reason })),
    })),
    blocked,
  };
}

/**
 * 趋势报告：把每次 passRate 追加为 JSONL，并生成人类可读的 Markdown。
 * 报告进 docs/（可提交），原始 JSONL 进 data/（gitignore，运行时数据）。
 */
function writeTrend(report, opts = {}) {
  const jsonlPath = opts.jsonlPath || path.join('data', 'eval-trend.jsonl');
  const mdPath = opts.mdPath || path.join('docs', 'eval-trend.md');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  const entry = {
    at: new Date().toISOString(),
    mode: report.mode,
    passRate: Number(report.passRate.toFixed(4)),
    sessions: report.sessions,
    totalRules: report.totalRules,
    passedRules: report.passedRules,
    blocked: report.blocked,
  };
  fs.appendFileSync(jsonlPath, JSON.stringify(entry) + '\n');

  let history = [];
  if (fs.existsSync(jsonlPath)) {
    history = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  const lines = [
    '# Agent 语义评测趋势（v4 #14）',
    '',
    '门禁由 `warn` 校准一周后硬化为 `harden`；低于阈值的运行阻塞合并。',
    '',
    '| 时间 | 模式 | 通过率 | 会话数 | 规则通过 | 阻塞 |',
    '|---|---|---|---|---|---|',
    ...history.map((h) => `| ${h.at} | ${h.mode} | ${(h.passRate * 100).toFixed(1)}% | ${h.sessions} | ${h.passedRules}/${h.totalRules} | ${h.blocked ? '是' : '否'} |`),
    '',
  ];
  fs.writeFileSync(mdPath, lines.join('\n'));
  return { jsonlPath, mdPath };
}

/**
 * 数据飞轮：把 replay 语料导出为微调数据管道的输入。
 * 只出数据、不出凭据/行数据；导出前必须经 sanitize 复检（内核 masking 语义）。
 * 返回导出记录数；实际训练不在工作区。
 */
function exportFineTune(corpusDir, opts = {}) {
  if (typeof opts.sanitize !== 'function') {
    throw new Error('exportFineTune requires a sanitize hook (kernel masking semantics); never self-mask');
  }
  if (!fs.existsSync(corpusDir)) throw new Error(`corpus dir not found: ${corpusDir}`);
  const outPath = opts.outPath || path.join('data', 'finetune-export.jsonl');
  const files = fs.readdirSync(corpusDir).filter((f) => f.endsWith('.json')).sort();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const out = fs.openSync(outPath, 'w');
  let count = 0;
  try {
    for (const f of files) {
      const session = JSON.parse(fs.readFileSync(path.join(corpusDir, f), 'utf8'));
      for (const e of session.events || []) {
        if (e.type !== 'sql' || !e.sql) continue;
        // 复检：即便语料已脱敏，导出时再过一次 sanitize，防止后续工具
        // 写入的新语料绕过录制钩子。这是「只出数据」的最底线。
        const safe = opts.sanitize(String(e.sql));
        fs.writeSync(out, JSON.stringify({ instruction: 'generate sql', input: e.status, output: safe }) + '\n');
        count++;
      }
    }
  } finally {
    fs.closeSync(out);
  }
  return { outPath, count };
}

module.exports = { GateMode, runGate, writeTrend, exportFineTune };
