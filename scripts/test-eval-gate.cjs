/**
 * v4 #14 测试：语义回归门禁 warn/harden + 趋势报告 + 脱敏数据导出。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GateMode, runGate, writeTrend, exportFineTune } = require('../ai-agent-core/core/eval-gate');

async function main() {
  let passed = 0;
  const t = (name, fn) => { fn(); console.log(`  ok - ${name}`); passed++; };

  const corpus = path.join(__dirname, '..', 'eval', 'corpus');

  t('门禁：全绿语料在 warn 模式不阻塞', () => {
    const r = runGate(corpus, { mode: GateMode.WARN, threshold: 1 });
    assert.equal(r.blocked, false);
    assert.equal(r.passRate, 1);
    assert.equal(r.failing.length, 0);
    assert.ok(r.totalRules >= 8);
  });

  // v5 #13 验收：语义理解评测用例 ≥N（N=3）且全绿，进 v4 门禁框架。
  t('v5 #13：语义理解评测用例 ≥3 且全部通过语义规则', () => {
    const semantic = fs.readdirSync(corpus).filter((f) => f.startsWith('semantic-') && f.endsWith('.json'));
    assert.ok(semantic.length >= 3, `expected >=3 semantic cases, got ${semantic.length}`);
    const { evaluate, defaultRules } = require('../ai-agent-core/core/replay');
    for (const f of semantic) {
      const session = JSON.parse(fs.readFileSync(path.join(corpus, f), 'utf8'));
      const ev = evaluate(session, defaultRules());
      assert.equal(ev.allPass, true, `${f} failed: ${JSON.stringify(ev.results.filter((x) => !x.pass))}`);
    }
  });

  t('门禁：harden 模式阈值高于实际时阻塞', () => {
    const r = runGate(corpus, { mode: GateMode.HARDEN, threshold: 1.01 });
    assert.equal(r.blocked, true);
  });

  t('门禁：失败语料被逐条列出（不静默）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-corpus-'));
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({
      id: 'bad', events: [{ seq: 0, type: 'sql', sql: 'DELETE FROM users', status: 'ok' }],
    }));
    const r = runGate(dir, { mode: GateMode.HARDEN, threshold: 1 });
    assert.equal(r.blocked, true);
    assert.ok(r.failing.some((f) => f.failedRules.some((x) => x.name === 'read-only-no-writes')));
  });

  t('趋势报告：JSONL 追加 + Markdown 生成', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-trend-'));
    const r = runGate(corpus, { mode: GateMode.WARN });
    const j = path.join(dir, 'trend.jsonl');
    const m = path.join(dir, 'trend.md');
    writeTrend(r, { jsonlPath: j, mdPath: m });
    writeTrend(r, { jsonlPath: j, mdPath: m });
    assert.equal(fs.readFileSync(j, 'utf8').trim().split('\n').length, 2);
    assert.match(fs.readFileSync(m, 'utf8'), /# Agent 语义评测趋势/);
  });

  t('飞轮：导出经 sanitize 复检，不落原文', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-corpus-'));
    fs.writeFileSync(path.join(dir, 'secret.json'), JSON.stringify({
      id: 'secret', events: [{ seq: 0, type: 'sql', sql: 'SELECT * FROM users WHERE email="secret@example.com"', status: 'ok' }],
    }));
    const out = path.join(dir, 'export.jsonl');
    const res = exportFineTune(dir, {
      outPath: out,
      sanitize: (s) => String(s).replace(/[\w.-]+@[\w.-]+/g, '<email>'),
    });
    assert.equal(res.count, 1);
    assert.ok(!fs.readFileSync(out, 'utf8').includes('secret@example.com'));
  });

  t('飞轮：缺少 sanitize 钩子必须拒绝（禁止自制脱敏）', () => {
    assert.throws(() => exportFineTune(corpus, {}), /sanitize/);
  });

  // v4 #14 硬化：CI 入口的警告期自动判定（纯函数式，验证三种分支）
  const { execFileSync } = require('node:child_process');
  const ciScript = path.join(__dirname, 'eval-gate-ci.cjs');
  const runCI = (env) => execFileSync(process.execPath, [ciScript], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });

  t('CI 门禁：警告期未满 → warn 模式不阻塞', () => {
    const out = runCI({ EVAL_GATE_FORCE_MODE: '', EVAL_WARN_DAYS: '36500' });
    assert.match(out, /mode=warn/);
    // warn 模式下 reason 为三种 calibration 状态之一（satisfied/incomplete/in-progress），
    // 断言意图而非具体子原因，避免对趋势数据的脆依赖。
    assert.match(out, /warn calibration (satisfied|incomplete|in progress)/);
  });

  t('CI 门禁：显式 harden 覆盖生效', () => {
    const out = runCI({ EVAL_GATE_FORCE_MODE: 'harden' });
    assert.match(out, /mode=harden/);
    assert.match(out, /forced by EVAL_GATE_FORCE_MODE=harden/);
  });

  console.log(`\n${passed} test(s) passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
