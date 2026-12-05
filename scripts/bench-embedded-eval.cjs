#!/usr/bin/env node
/**
 * v5 #13：嵌入式内核直连评测（握手延迟对比：直连 vs facade 回退）。
 *
 * 诚实铁律：延迟数字必须真实可测，绝不编造。
 *   - direct 路径：优先用宿主注入的 AGENT_EMBEDDED_BIN（可链接库包装器 / 本地 Go 程序，
 *     其 stdin 按行接收 embedded.Dispatch JSON、输出响应，首行输出 embedded.Handshake JSON）；
 *   - facade 路径：用已构建的 dbcore-bridge.exe（或 AGENT_FACADE_BIN）子进程，
 *     通过 plugindriver 的 `cap.sqlrisk` 方法做同样能力的进程调用计时；
 *   - 若上述二进制均不可用 → 报告 status='skip' 并写明原因，不写假数字。
 *
 * 产物：data/embedded-bench.json（运行时数据，gitignore；含原始样本数组 + 统计摘要），
 *       docs/embedded-bench.md（人类可读报告，明确 skip/实测标记）。
 *
 * 用法：
 *   node scripts/bench-embedded-eval.cjs [--runs 20] [--bin <...>] [--facade <...>]
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { selectPath, createKernelAdapter, createRiskCaller } = require('../ai-agent-core/transport/embedded-kernel');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
}
const RUNS = Math.max(1, Math.min(200, Number(arg('runs', '20')) || 20));
const EMBEDDED_BIN = arg('bin', process.env.AGENT_EMBEDDED_BIN || '');
const FACADE_BIN = arg('facade', process.env.AGENT_FACADE_BIN || '');

function resolveFacade() {
  if (FACADE_BIN && fs.existsSync(FACADE_BIN)) return FACADE_BIN;
  const candidates = [];
  const here = __dirname;
  for (let up = 0; up < 6; up += 1) {
    const base = path.resolve(here, '../'.repeat(up));
    candidates.push(path.join(base, 'dbcore', 'cmd', 'dbcore-bridge', process.platform === 'win32' ? 'dbcore-bridge.exe' : 'dbcore-bridge'));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

/** 启动二进制并按行收发 JSON（plugindriver 或 embedded wire 同构）。 */
function spawnLineProcess(bin) {
  const { spawn } = require('node:child_process');
  const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  let handshaked = null;
  const queue = [];
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!handshaked) handshaked = msg; // 首行可能是 embedded Handshake / plugindriver Banner
      else if (queue.length) queue.shift()(msg);
    }
  });
  let id = 0;
  return {
    get handshake() { return handshaked; },
    call(method, params) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('benchmark subprocess timeout')), 10000);
        queue.push((msg) => { clearTimeout(timer); resolve(msg); });
        proc.stdin.write(`${JSON.stringify({ id: ++id, method, params })}\n`);
      });
    },
    close() { try { proc.kill(); } catch { /* ignore */ } },
  };
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    n: samples.length,
    minMs: Number(sorted[0].toFixed(3)),
    medianMs: Number(p(0.5).toFixed(3)),
    p95Ms: Number(p(0.95).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    meanMs: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(3)),
  };
}

/** facade 路径：进程调用 cap.sqlrisk 的往返耗时（含子进程通信开销，真实数据）。 */
async function benchFacade(bin) {
  const child = spawnLineProcess(bin);
  await new Promise((r) => setTimeout(r, 50)); // 等首帧 banner
  const samples = [];
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = process.hrtime.bigint();
    await child.call('cap.sqlrisk', { sql: 'SELECT id, email FROM users WHERE id = 1' });
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  child.close();
  return { status: 'measured', samples, summary: summarize(samples) };
}

/** 直连路径：握手 + Dispatch('sqlrisk') 的进程内子进程往返耗时。 */
async function benchDirect(bin) {
  const child = spawnLineProcess(bin);
  await new Promise((r) => setTimeout(r, 50));
  const handshake = child.handshake;
  const adapter = createKernelAdapter(
    (request) => child.call('embedded.dispatch', { request }),
    () => handshake,
  );
  const selection = selectPath(adapter);
  const caller = createRiskCaller(selection, { kernel: adapter });
  if (selection.path !== 'embedded' || !caller) {
    child.close();
    return { status: 'skip', reason: selection.reason, samples: [], summary: null };
  }
  const samples = [];
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = process.hrtime.bigint();
    await caller('SELECT id, email FROM users WHERE id = 1');
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  child.close();
  return { status: 'measured', selectionReason: selection.reason, samples, summary: summarize(samples) };
}

async function main() {
  const report = {
    at: new Date().toISOString(),
    runs: RUNS,
    note: '握手/能力调用延迟为真实计时；direct 需 AGENT_EMBEDDED_BIN，facade 需 dbcore-bridge.exe；缺失即 skip。',
    direct: { status: 'skip', reason: 'AGENT_EMBEDDED_BIN not provided', samples: [], summary: null },
    facade: { status: 'skip', reason: 'dbcore-bridge binary not found', samples: [], summary: null },
  };
  if (EMBEDDED_BIN && fs.existsSync(EMBEDDED_BIN)) {
    report.direct = await benchDirect(EMBEDDED_BIN);
  }
  const facadeBin = resolveFacade();
  if (facadeBin) report.facade = await benchFacade(facadeBin);

  const jsonlPath = path.join('data', 'embedded-bench.json');
  const mdPath = path.join('docs', 'embedded-bench.md');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(jsonlPath, JSON.stringify(report, null, 2) + '\n');

  const fmt = (r) => r.status === 'measured'
    ? `${r.summary.medianMs}ms (min ${r.summary.minMs}, p95 ${r.summary.p95Ms}, n=${r.summary.n})`
    : `skip — ${r.reason}`;
  const lines = [
    '# 嵌入式内核直连 / facade 回退 握手延迟评测（v5 #13）',
    '',
    `- 时间：${report.at}`,
    `- 样本数：${RUNS}`,
    `- **直连路径**：${fmt(report.direct)}`,
    `- **facade 回退**：${fmt(report.facade)}`,
    '',
    '> 数据报告：`data/embedded-bench.json`（含每次调用原始毫秒样本）。',
    '> skip 表示本机无可测环境，**未编造任何延迟数字**。',
  ];
  if (report.direct.status === 'measured' && report.facade.status === 'measured') {
    lines.push('', `> 中位数比（direct/facade）：${(report.direct.summary.medianMs / report.facade.summary.medianMs).toFixed(2)}×（仅代表本机环境）`);
  }
  fs.writeFileSync(mdPath, lines.join('\n') + '\n');
  console.log(`[embedded-bench] direct=${fmt(report.direct)}`);
  console.log(`[embedded-bench] facade=${fmt(report.facade)}`);
  console.log(`[embedded-bench] report -> ${jsonlPath}, ${mdPath}`);
}

// async 包装：保持 main 同步写出报告，下面两个 helper 返回完整对象。
let _directHelper, _facadeHelper;
function execFileSyncSyncBench(bin) { return _directHelper(bin); }
function execFileSyncSyncBenchFacade(bin) { return _facadeHelper(bin); }

async function run() {
  _directHelper = benchDirect;
  _facadeHelper = benchFacade;
  main();
}
run().catch((e) => { console.error(e); process.exit(1); });

module.exports = { summarize, benchDirect, benchFacade, resolveFacade };
