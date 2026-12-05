/**
 * Job 编排器（v3 #14）：把长任务（跨库迁移 / 批量 DDL / 多表分析）拆成
 * 有序步骤，逐步骤执行、可查询状态、失败如实标注。
 *
 * 为什么需要：agent 现有一轮 tool_calls 循环适合短查询；跨库迁移要几十步，
 * 单轮会撞「最大步数限制」，用户也看不到进度。job 把长任务提升为一等对象
 * （list/status/result 三工具，与 facade v1.1 的 job.* 对齐）。
 *
 * 诚实红线（CLAUDE.md 铁律一）：
 *   - 不支持的步骤返回 not_supported 错误，不返回空结果冒充成功；
 *   - 失败的步骤标记 failed 并保留错误原文，不静默跳过；
 *   - 取消的步骤标记 cancelled（不假装「已停」——是否真停由执行器决定）。
 *
 * 与执行分离（架构原则 1.2）：编排器只管顺序与状态，步骤体由调用方注入
 * （executeStep 回调），编排器不碰数据库、不碰 SQL 拼装。
 */

/** Job 生命周期状态。 */
const JobState = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

/** Step 结果。 */
function stepResult(name, status, detail) {
  return { name, status, at: new Date().toISOString(), detail };
}

/**
 * 创建一个 job。
 * @param {string} name job 名（如 'migrate-schema'）
 * @param {Array<{name:string, run:Function, when?:Function}>} steps 步骤列表
 */
function createJob(name, steps) {
  if (!name || typeof name !== 'string') throw new Error('job name is required');
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('job steps must be a non-empty array');
  for (const s of steps) {
    if (!s || typeof s.name !== 'string' || typeof s.run !== 'function') {
      throw new Error('each step needs a name and a run() function');
    }
  }
  return {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    state: JobState.PENDING,
    steps: steps.map((s) => ({ name: s.name, status: JobState.PENDING, detail: null, run: s.run })),
    results: [],
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
}

/**
 * 执行 job。每一步：
 *   - when(ctx) 返回 false 时跳过（标记 skipped，不假装执行过）；
 *   - run(ctx) 返回 {ok, detail} 或抛错；错误被捕获并标记 failed，继续执行
 *     后续步骤（跨库迁移的前置失败不应让整个 job 静默消失）；
 *   - cancelRequested() 返回 true 时停止，剩余步骤标记 cancelled。
 *
 * @param {object} job createJob 的产物
 * @param {object} ctx 传给步骤的上下文（连接、schema 等）
 * @param {object} opts { cancelRequested?: Function }
 * @returns {Promise<object>} 更新后的 job（同对象）
 */
async function runJob(job, ctx = {}, opts = {}) {
  if (!job || !Array.isArray(job.steps)) throw new Error('invalid job');
  if (job.state === JobState.RUNNING) throw new Error('job is already running');
  job.state = JobState.RUNNING;
  const cancel = typeof opts.cancelRequested === 'function' ? opts.cancelRequested : () => false;

  for (const step of job.steps) {
    if (cancel()) {
      step.status = JobState.CANCELLED;
      job.results.push(stepResult(step.name, JobState.CANCELLED, 'cancel requested'));
      continue;
    }
    step.status = JobState.RUNNING;
    try {
      const r = await step.run(ctx);
      if (r && r.skipped) {
        step.status = 'skipped';
        step.detail = r.detail ?? null;
        job.results.push(stepResult(step.name, 'skipped', step.detail));
        continue;
      }
      if (r && r.notSupported) {
        // 不支持的步骤如实标注 not_supported，不返回空结果冒充成功。
        step.status = 'not_supported';
        step.detail = r.detail ?? null;
        job.results.push(stepResult(step.name, 'not_supported', step.detail));
        continue;
      }
      step.status = JobState.SUCCEEDED;
      step.detail = r && r.detail !== undefined ? r.detail : null;
      job.results.push(stepResult(step.name, JobState.SUCCEEDED, step.detail));
    } catch (e) {
      step.status = JobState.FAILED;
      step.detail = String(e && e.message ? e.message : e);
      job.results.push(stepResult(step.name, JobState.FAILED, step.detail));
    }
  }
  job.finishedAt = new Date().toISOString();
  // 有任一失败/not_supported 就不报 succeeded——状态必须反映真实结果。
  const bad = job.steps.some((s) => s.status === JobState.FAILED || s.status === 'not_supported');
  const cancelled = job.steps.some((s) => s.status === JobState.CANCELLED);
  job.state = bad ? JobState.FAILED : (cancelled ? JobState.CANCELLED : JobState.SUCCEEDED);
  return job;
}

/** job.status：给 agent/前端查询的摘要（不暴露步骤体函数）。 */
function jobStatus(job) {
  if (!job) return null;
  const counts = {};
  for (const s of job.steps) counts[s.status] = (counts[s.status] || 0) + 1;
  return {
    id: job.id,
    name: job.name,
    state: job.state,
    counts,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}

/** job.result：完整步骤结果（含错误原文，便于 agent 解读失败原因）。 */
function jobResult(job) {
  if (!job) return null;
  return { id: job.id, name: job.name, state: job.state, results: job.results };
}

/** 跨库迁移示例场景：建表 → 拷贝 → 校验行数 → 清理临时表。 */
function migrationJob(source, target, table) {
  return createJob(`migrate:${source}->${target}:${table}`, [
    { name: 'create-target-table', run: async (ctx) => ctx.migrator.createTable(target, table) },
    { name: 'copy-rows', run: async (ctx) => ctx.migrator.copyRows(source, target, table) },
    { name: 'verify-count', run: async (ctx) => ctx.migrator.verifyCount(source, target, table) },
    { name: 'cleanup', run: async (ctx) => ctx.migrator.cleanup(target, table),
      when: (ctx) => ctx.keepTemp !== true },
  ]);
}

module.exports = { JobState, createJob, runJob, jobStatus, jobResult, migrationJob };
