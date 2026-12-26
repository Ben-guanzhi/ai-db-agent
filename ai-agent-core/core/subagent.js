/**
 * 子代理独立上下文分析（批次 5，借鉴 Claude Code subagent）。
 *
 * 解决的问题：跨库/多表复杂分析子任务若在主会话里跑几十步工具调用，
 * 中间 Schema/查询/试错结果会撑爆本地小模型上下文并污染主对话记忆。
 *
 * 设计不变式：
 *  1. 独立上下文：子代理拥有全新的 `history: []` 内存会话对象（不写主会话的 session.history / _tree 叶子）；
 *     子代理自己的中间 tool 消息只活在本轮子任务的 `messages` 里，结束后释放。
 *  2. 只读强制：剥离只读 Provider 之外的 facade；SQL 工具必须经过 GuardPipeline 以
 *     `mode:'readonly', confirmWrites:false` 复核，`pipeline` 判定非 `query`/`session` 语句一律拒绝执行——
 *     子代理绝不触发写挂起（永不返回 needs_confirmation 给子任务内部）。
 *  3. 预算封顶：独立 maxSteps（默认 ≤8，硬上限 15）与总超时（默认 90s），超步/超时如实标注。
 *  4. 只回传摘要：返回主会话的只有 `{ status, summary, findings, toolsUsed, queriesRun, steps, durationMs }`
 *     （summary 截断上限 4000 字），主会话 context 中只新增一条 run_subagent 工具结果。
 */

const { runAgentTurn } = require('./agent-loop');
const { pipeline } = require('../registry/guard-pipeline');

const MAX_SUBAGENT_STEPS = 15;
const MAX_SUMMARY_CHARS = 4000;

/** 包装一个 facade 使其在子代理中严格只读：拦截一切非 query 执行与危险 session 语句 */
function wrapReadonlyFacade(facade) {
  // 原型继承 facade：保留 execute/schema 等方法与内部状态，仅覆写 mode 与 execute（强制走只读守卫）
  const wrapped = Object.create(facade);
  Object.defineProperty(wrapped, 'mode', { value: 'readonly', enumerable: true });
  Object.defineProperty(wrapped, 'execute', {
    value: async function subagentExecute(params = {}) {
      const sql = String(params.sql || '');
      const verdict = await pipeline.run({
        sql,
        provider: facade,
        mode: 'readonly',
        purpose: params.purpose || '子代理只读分析',
        confirmWrites: false,
        maxRows: Number(params.maxRows || facade.capabilities?.maxRows || 200),
      });
      if (!verdict.allowed || verdict.kind !== 'query') {
        const err = new Error(
          verdict.allowed
            ? `子代理只读策略：仅允许纯查询 SELECT，拒绝 ${verdict.kind}（${verdict.verbs?.join(',') || ''}）类语句`
            : (verdict.reason || '子代理只读策略拒绝执行该语句'),
        );
        err.code = 'SUBAGENT_READONLY_DENIED';
        throw err;
      }
      return facade.execute({
        ...params,
        sql: verdict.effectiveSql,
        kind: 'query',
        mode: 'readonly',
        skipConfirm: true,
        checkedHooks: verdict.checkedHooks,
        actor: params.actor || 'subagent',
      });
    },
    enumerable: true,
  });
  return wrapped;
}

/**
 * 运行一个只读分析子代理。
 * @param {object} opts
 * @param {string} opts.task 子任务指令（自然语言，例如「对比 A 库与 B 库近 30 天订单金额差异，给出结论」）
 * @param {Array} opts.providers 可用的 facade 列表（内部会被包装成强制只读）
 * @param {number} [opts.maxSteps=8] 最大工具循环步数（上限 15）
 * @param {number} [opts.timeoutMs=90000] 总超时毫秒
 * @param {Function} [opts.chatImpl] 可选自定义 llm.chat（测试或隔离模型档位）
 * @param {string} [opts.modelFile] 可选模型覆盖
 */
async function runSubagent({
  task,
  providers = [],
  maxSteps = 8,
  timeoutMs = 90000,
  chatImpl = null,
  modelFile = undefined,
} = {}) {
  const startedAt = Date.now();
  const cleanTask = String(task || '').trim();
  if (!cleanTask) {
    return { status: 'error', summary: '子任务描述不能为空', findings: [], queriesRun: [], steps: 0, durationMs: 0 };
  }

  const safeProviders = providers.map(wrapReadonlyFacade);
  // 独立子会话：绝不与父 session 共享 history 引用、_tree 或 pending 状态
  const subSession = { id: `sub_${startedAt.toString(36)}`, history: [], pending: null, pendingQueue: [], turns: 0 };

  const boundedSteps = Math.max(1, Math.min(Number(maxSteps) || 8, MAX_SUBAGENT_STEPS));
  const boundedTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 90000, 300000));

  // 预算与模型隔离通过 llmOverride 传入 runAgentTurn（不改全局 configStore），超时用 Promise.race 兜底。
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true }), boundedTimeout);
  });

  try {
    const turnPromise = runAgentTurn({
      session: subSession,
      question: `[子代理只读分析任务] ${cleanTask}\n要求：仅执行只读查询（SELECT），不要尝试修改数据；完成后用简洁中文给出结论摘要（含关键数字与依据）。`,
      providers: safeProviders,
      confirmMode: 'agent',
      llmOverride: {
        isSubagent: true,
        maxSteps: boundedSteps,
        ...(chatImpl ? { chat: chatImpl } : {}),
        ...(modelFile ? { modelFile } : {}),
      },
    });
    const res = await Promise.race([turnPromise, timeoutPromise]);
    const durationMs = Date.now() - startedAt;
    if (res?.__timeout) {
      return {
        status: 'timeout',
        summary: `子任务在 ${boundedTimeout}ms 内未完成，已按时限中止返回（未修改任何数据）。`,
        findings: [],
        queriesRun: [],
        steps: 0,
        durationMs,
        truncated: true,
      };
    }

    const trace = Array.isArray(res.trace) ? res.trace : [];
    const queriesRun = trace
      .filter((t) => t.type === 'query' || t.type === 'execute')
      .map((t) => ({ title: t.title, summary: String(t.payload || '').slice(0, 200) }))
      .slice(0, 20);
    const toolsUsed = [...new Set(trace.filter((t) => t.type === 'tool').map((t) => String(t.title || '').replace(/^调用\s*/, '')))];

    // 子会话若内部出现意外 needs_confirmation（理论上只读 wrapper 已杜绝），降级为 error 且绝不留挂起给主会话
    const status = res.status === 'needs_confirmation' ? 'error' : (res.status || 'done');
    const rawSummary = String(res.answer || '子任务未产出文本结论');
    return {
      status,
      summary: rawSummary.slice(0, MAX_SUMMARY_CHARS),
      truncated: rawSummary.length > MAX_SUMMARY_CHARS,
      findings: queriesRun.slice(0, 8).map((q) => q.summary),
      toolsUsed,
      queriesRun,
      steps: Number(res.meta?.steps || 0),
      durationMs,
      boundedMaxSteps: boundedSteps,
    };
  } catch (e) {
    return {
      status: 'error',
      summary: `子任务执行异常：${String(e.message || e)}`,
      findings: [],
      toolsUsed: [],
      queriesRun: [],
      steps: 0,
      durationMs: Date.now() - startedAt,
      errorCode: e.code || 'SUBAGENT_ERROR',
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { runSubagent, wrapReadonlyFacade, MAX_SUBAGENT_STEPS, MAX_SUMMARY_CHARS };
