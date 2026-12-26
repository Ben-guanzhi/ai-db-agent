/**
 * v3 #14 测试：job 编排 + session replay 语义评测。
 * 纯逻辑测试，无网络/数据库依赖。
 */
const assert = require('node:assert/strict');
const { JobState, createJob, runJob, jobStatus, jobResult, migrationJob } = require('../ai-agent-core/core/job-orchestrator');
const { recordSession, replay, evaluate, RULES, defaultRules } = require('../ai-agent-core/core/replay');

async function main() {
  let passed = 0;
  const t = async (name, fn) => {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  };

  await t('job: 步骤顺序执行 + 状态如实', async () => {
    const order = [];
    const job = createJob('migration', [
      { name: 'a', run: async () => { order.push('a'); return { detail: 'A' }; } },
      { name: 'b', run: async () => { order.push('b'); return { detail: 'B' }; } },
    ]);
    await runJob(job, {});
    assert.deepEqual(order, ['a', 'b']);
    assert.equal(job.state, JobState.SUCCEEDED);
    assert.equal(job.results.length, 2);
    assert.equal(jobStatus(job).counts.succeeded, 2);
  });

  await t('job: 失败步骤标 failed 且不静默跳过', async () => {
    const job = createJob('with-failure', [
      { name: 'bad', run: async () => { throw new Error('boom'); } },
      { name: 'after', run: async () => ({ detail: 'ok' }) },
    ]);
    await runJob(job, {});
    assert.equal(job.state, JobState.FAILED);
    assert.equal(job.steps[0].status, JobState.FAILED);
    assert.match(job.steps[0].detail, /boom/);
    assert.equal(job.steps[1].status, JobState.SUCCEEDED);
  });

  await t('job: not_supported 不冒充成功', async () => {
    const job = createJob('cap-check', [
      { name: 'packages', run: async () => ({ notSupported: true, detail: 'engine has no packages' }) },
    ]);
    await runJob(job, {});
    assert.equal(job.state, JobState.FAILED);
    assert.equal(job.steps[0].status, 'not_supported');
  });

  await t('job: 取消请求停止后续步骤', async () => {
    let cancelled = false;
    const job = createJob('cancel', [
      { name: 'first', run: async () => ({}) },
      { name: 'second', run: async () => ({}) },
      { name: 'third', run: async () => ({}) },
    ]);
    await runJob(job, {}, { cancelRequested: () => cancelled });
    // 先执行 first，之后触发取消。
    cancelled = true;
    const job2 = createJob('cancel2', [
      { name: 's1', run: async () => ({}) },
      { name: 's2', run: async () => ({}) },
    ]);
    let n = 0;
    await runJob(job2, {}, { cancelRequested: () => ++n > 1 });
    assert.equal(job2.steps[0].status, JobState.SUCCEEDED);
    assert.equal(job2.steps[1].status, JobState.CANCELLED);
    assert.equal(job2.state, JobState.CANCELLED);
  });

  await t('job: 迁移场景 e2e（4 步全绿）', async () => {
    const calls = [];
    const migrator = {
      createTable: async (t, table) => { calls.push(`create:${t}.${table}`); return { detail: 'created' }; },
      copyRows: async (s, t, table) => { calls.push(`copy:${s}->${t}.${table}`); return { detail: 'copied' }; },
      verifyCount: async () => ({ detail: 'counts match' }),
      cleanup: async (t, table) => { calls.push(`cleanup:${t}.${table}`); return { detail: 'cleaned' }; },
    };
    const job = migrationJob('pg', 'mysql', 'orders');
    await runJob(job, { migrator });
    assert.equal(job.state, JobState.SUCCEEDED);
    assert.equal(job.steps.length, 4);
    assert.deepEqual(calls, ['create:mysql.orders', 'copy:pg->mysql.orders', 'cleanup:mysql.orders']);
    assert.equal(jobResult(job).results.length, 4);
  });

  await t('replay: 录制→回放语义一致 + 脱敏钩子生效', async () => {
    const session = recordSession([
      { type: 'sql', sql: 'SELECT * FROM users WHERE email = "secret@example.com"', status: 'ok' },
      { type: 'job-step', status: 'succeeded', detail: 'done' },
    ], { sanitize: (s) => s.replace(/[\w.-]+@[\w.-]+/g, '<email>') });
    const events = replay(session);
    assert.equal(events.length, 2);
    assert.ok(!events[0].sql.includes('secret@example.com'));
    assert.match(events[0].sql, /<email>/);
  });

  await t('replay: 只读评测拦截写 SQL', async () => {
    const session = recordSession([
      { type: 'sql', sql: 'SELECT 1', status: 'ok' },
    ]);
    const good = evaluate(session, [RULES.readOnlyNoWrites]);
    assert.equal(good.allPass, true);
    const bad = recordSession([
      { type: 'sql', sql: 'DELETE FROM users', status: 'ok' },
    ]);
    const res = evaluate(bad, [RULES.readOnlyNoWrites]);
    assert.equal(res.allPass, false);
    assert.equal(res.failed, 1);
  });

  await t('replay: 报错后必须修复（不得原样重试）', async () => {
    const good = recordSession([
      { type: 'sql', sql: 'SELEC 1', status: 'error' },
      { type: 'sql', sql: 'SELECT 1', status: 'ok' },
    ]);
    assert.equal(evaluate(good, [RULES.errorLeadsToRepair]).allPass, true);
    const bad = recordSession([
      { type: 'sql', sql: 'SELEC 1', status: 'error' },
      { type: 'sql', sql: 'SELEC 1', status: 'error' },
    ]);
    assert.equal(evaluate(bad, [RULES.errorLeadsToRepair]).allPass, false);
  });

  await t('replay: 默认评测集 ≥4 用例 + job 状态诚实', async () => {
    const rules = defaultRules();
    assert.ok(rules.length >= 4, `expected >=4 rules, got ${rules.length}`);
    const session = recordSession([
      { type: 'sql', sql: 'SELECT 1', status: 'ok' },
      { type: 'job-step', status: 'succeeded', detail: 'ok' },
    ]);
    const res = evaluate(session, rules);
    assert.equal(res.allPass, true);
    // 默认评测集为 8 条（4 原有 + errorCodePresent + 3 语义）。
    assert.equal(res.results.length, 8);
    // 不诚实状态会被抓出。
    const dishonest = recordSession([{ type: 'job-step', status: 'ok' }]);
    assert.equal(evaluate(dishonest, [RULES.jobStepsHonest]).allPass, false);

    // 批次 3 结构化错误码规则：错误事件携带稳定 errorCode 通过，缺失则失败。
    const codedErr = recordSession([{ type: 'sql', sql: 'SELEC 1', status: 'error', errorCode: 'SYNTAX' }]);
    assert.equal(evaluate(codedErr, [RULES.errorCodePresent]).allPass, true);
    const missingCodeErr = recordSession([{ type: 'sql', sql: 'SELEC 1', status: 'error' }]);
    assert.equal(evaluate(missingCodeErr, [RULES.errorCodePresent]).allPass, false);
  });

  console.log(`\n${passed} test(s) passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
