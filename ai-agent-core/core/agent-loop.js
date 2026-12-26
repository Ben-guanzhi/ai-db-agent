/**
 * Agent 主循环 —— 编排与执行分离。
 *
 * Agent 只负责：理解意图 → 选择动态工具 → 守卫判定 → 交给 Provider 执行 → 解读。
 * 执行权（连接、权限、事务）始终归 Provider；拓扑 B 下甚至归客户端。
 *
 * 关键流程：
 *   1. 复杂度路由 + Schema 服务端前置注入（省掉 get_schema 往返）
 *   2. 动态工具集（来自本轮所有 Provider 的能力协商）
 *   3. 守卫管道（语义 → 数据源钩子 → 资源护栏 → 确认令牌）
 *   4. 写操作：签发确认令牌，挂起会话等用户批准（或回调客户端确认）
 *   5. 失败即修复：SQL 错误→修正重试（≤2 次），仍失败如实说明
 *   6. 会话记忆压缩（>6 轮）
 */
const fs = require('node:fs');
const path = require('node:path');
const configStore = require('../infra/config');
const llm = require('../llm/provider');
const prompts = require('../prompts');
const router = require('./router');
const memory = require('./memory');
const answerCheck = require('./answer-check');
const confirm = require('./confirm');
const { pipeline } = require('../registry/guard-pipeline');
const { registry } = require('../registry/tool-registry');
const { createTrace } = require('../infra/trace');
// v5 #13：semantic profile 消费（可选注入）+ 内核风险直连（不破坏既有输出）。
const { enrichSchema } = require('./semantic-profile');
const { assessWithSemantics } = require('./kernel-risk');
const { formatToolError, extractCodeFromError, traceToReplayEvents } = require('./tool-error');
const { messageToNodeSpec } = require('./session-tree');

/** 非破坏性追加消息到会话树（只追加增量节点；不删除任何已落盘历史） */
function treeAppendMessage(session, msg) {
  const tree = session?._tree;
  if (!tree) return null;
  const spec = messageToNodeSpec(msg);
  if (!spec) return null;
  return tree.append(spec.type, spec.payload);
}

const MAX_REPAIRS = 2;

const FK_TABLE_RE = /FOREIGN\s+KEY\s*\(\s*([^)]+)\)\s*REFERENCES\s+([\w."`\[\]]+)\s*\(\s*([^)]+)\)/gi;
const FK_COLUMN_RE = /(?:^|[,()\s])\s*([\w"`\[\]]+)\s+[^,()]*?\bREFERENCES\s+([\w."`\[\]]+)\s*\(\s*([\w"`\[\]]+)\s*\)/gi;

function plainIdent(s) {
  return String(s || '').trim().replace(/^["`\[]+/, '').replace(/["`\]]+$/, '').trim();
}

/**
 * 从 provider 的 foreignKeys 或 DDL 文本提取可用的连接关系。
 * 模型只会照着 relations 写 JOIN；缺失时它只能猜列名（历史错误的主因）。
 */
function collectRelations(table) {
  const out = [];
  const seen = new Set();
  const add = (column, refTable, refColumn) => {
    const from = plainIdent(column);
    const to = `${plainIdent(refTable)}.${plainIdent(refColumn)}`;
    if (!from || !plainIdent(refTable) || !plainIdent(refColumn)) return;
    const key = `${from}->${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(`${from} → ${to}`);
  };
  for (const fk of table.foreignKeys || []) {
    if (typeof fk === 'string') { out.push(fk); continue; }
    add(fk.column || fk.from, fk.refTable || fk.table || fk.referencedTable, fk.refColumn || fk.to || fk.referencedColumn);
  }
  const ddl = String(table.ddl || '');
  if (ddl) {
    let m;
    FK_TABLE_RE.lastIndex = 0;
    while ((m = FK_TABLE_RE.exec(ddl)) !== null) {
      const cols = m[1].split(',');
      const refs = m[3].split(',');
      cols.forEach((c, i) => add(c, m[2], refs[i] ?? refs[0]));
    }
    FK_COLUMN_RE.lastIndex = 0;
    while ((m = FK_COLUMN_RE.exec(ddl)) !== null) add(m[1], m[2], m[3]);
  }
  return out.slice(0, 12);
}

function compactSchema(provider, schema, profile = null) {
  // v5 #13：注入 semantic profile 时富化列级分级；未注入则 enrichSchema 原样返回，
  // 既有 agent 输出（meta 字段）逐字不变。
  const enriched = profile ? enrichSchema(profile, schema) : schema;
  const tables = (enriched?.tables || []).slice(0, 40).map((t) => {
    const relations = collectRelations(t);
    return {
      name: t.name,
      type: t.type,
      columns: (t.columns || []).slice(0, 60).map((c) => ({
        name: c.name,
        type: c.type,
        pk: c.pk || undefined,
        nullable: c.nullable === false ? false : undefined,
        // 语义只作上下文提示，不参与 SQL 生成判据；无注入时不出现该字段。
        semantic: c.semantic || undefined,
      })),
      rowCount: t.rowCount ?? t.approxRows ?? undefined,
      relations: relations.length ? relations : undefined,
    };
  });
  const out = { provider: provider.name, providerId: provider.id, dialect: provider.dialect, mode: provider.mode, tables };
  if (enriched?.semanticProfile) out.semanticProfile = enriched.semanticProfile;
  return out;
}

function buildProvidersPrompt(providers, tools) {
  return providers.map((p) => ({
    name: p.name,
    dialect: p.dialect,
    mode: p.mode,
    tools: tools.filter((t) => t.providerId === p.id).map((t) => t.name).join(', ') || '（无）',
  }));
}

function buildHistory(messages, prevHistory = []) {
  const out = [...prevHistory];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !String(m.content).startsWith('[系统]') && String(m.content).trim());
  const finalAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && !m.tool_calls && String(m.content || '').trim());
  if (lastUser && finalAssistant) {
    const duplicate = out[out.length - 2]?.content === lastUser.content && out[out.length - 1]?.content === finalAssistant.content;
    if (!duplicate) {
      out.push({ role: 'user', content: lastUser.content });
      out.push({ role: 'assistant', content: finalAssistant.content });
    }
  }
  return out.slice(-20);
}

function summarizeResult(result) {
  const rows = result.rows || [];
  const preview = rows.slice(0, 20);
  return {
    rowCount: result.rowCount ?? rows.length,
    changes: result.changes ?? (result.kind && result.kind !== 'query' ? result.rowCount : undefined),
    fields: result.fields || (preview.length ? Object.keys(preview[0]) : []),
    rowsPreview: preview,
    truncated: Boolean(result.truncated) || rows.length > 20,
    tookMs: result.tookMs,
    schemaVersion: result.schemaVersion,
  };
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function setPhase(progress, phase, text = '') {
  if (!progress) return;
  progress.phase = phase;
  progress.text = text;
  if (typeof progress.onChange === 'function') progress.onChange(progress);
}

function pushTrace(trace, progress, entry) {
  const enriched = { ...entry };
  // 激活 replay.js 的 errorCode：所有 error / blocked 轨迹统一带稳定错误码
  if (enriched.errorCode === undefined) {
    if (enriched.type === 'error') enriched.errorCode = 'TOOL_ERROR';
    else if (enriched.type === 'blocked') enriched.errorCode = 'GUARD_DENIED';
  }
  trace.push({ at: new Date().toISOString(), ...enriched });
  if (progress && Array.isArray(progress.trace)) progress.trace.push({ at: new Date().toISOString(), ...enriched });
}

function summarizeForLlmError(e, { dialect = '', extraHint = '' } = {}) {
  const code = extractCodeFromError(e, 'EXECUTE_FAILED');
  return {
    code,
    content: formatToolError({
      code,
      message: String(e?.message || e),
      extraHint,
      dialect,
    }),
  };
}

function repairHint({ error, dialect, mode, retries, toolName, args }) {
  return prompts.render('repair', {
    dialect,
    mode,
    retries,
    tool_name: toolName,
    args: JSON.stringify(args || {}).slice(0, 500),
    error: String(error || '').slice(0, 800),
  });
}

/**
 * 运行一轮 Agent。
 *
 * @param {object} opts
 * @param {object} opts.session         会话（history / pending / providerIds）
 * @param {string} [opts.question]     用户问题（resume 模式可为空）
 * @param {Array}  opts.providers      本轮 Provider facade
 * @param {object} [opts.resume]       { decision:'approve'|'reject', token }
 * @param {object} [opts.progress]     进度对象（turn.progress，可带 onChange）
 * @param {Function} [opts.executor]   (facade, params) => result；缺省直接走 facade.execute
 * @param {'agent'|'client'} [opts.confirmMode]  'client' = 拓扑 B，执行权在客户端
 * @param {Function} [opts.onToken]    签发令牌回调（用于审计/展示）
 * @param {object} [opts.semanticProfile]  可选 L0 semantic profile（最小集）；缺省行为不变
 * @param {Function} [opts.kernelRisk] 可选内核 sqlrisk 入口（embedded 直连或 facade db.risk）；
 *        仅提供语义确认提示，主判据仍由 guard pipeline + facade 内核承担
 */
async function runAgentTurn({
  session,
  question = '',
  providers = [],
  resume = null,
  progress = null,
  executor = null,
  confirmMode = 'agent',
  onToken = null,
  semanticProfile = null,
  kernelRisk = null,
  llmOverride = null,
}) {
  const cfg = configStore.load();
  const security = cfg.security;
  const trace = [];
  const span = createTrace('turn');
  const execute = executor || ((facade, params) => facade.execute(params));

  if (!providers.length) {
    return {
      status: 'done',
      answer: '当前会话还没有接入可用的数据源。先在左侧添加一个数据库，我就能开始工作。',
      trace: [{ type: 'info', title: '无可用数据源', payload: '请先接入 Provider' }],
      history: session.history,
    };
  }

  const routeInfo = router.route(question || session.pending?.question || '', cfg.llm);
  const llmCfg = { ...cfg.llm, modelFile: llmOverride?.modelFile || routeInfo.modelFile, temperature: routeInfo.temperature };
  const tierDetail = routeInfo.promptTemplate
    ? `｜协议 ${routeInfo.promptTemplate}｜温度 ${routeInfo.temperature}｜预算 ${routeInfo.maxSteps} 步`
    : '';
  pushTrace(trace, progress, {
    type: 'route',
    title: `${routeInfo.tierLabel}・模型 ${routeInfo.modelFile ? routeInfo.modelFile.split(/[\\/]/).pop() : '演示引擎'}`,
    payload: `复杂度 ${routeInfo.route}（置信度 ${routeInfo.confidence}）${tierDetail}`,
  });

  // ---------- 1. 动态工具集（子代理禁用 run_subagent 防止递归套娃） ----------
  const isSubagentTurn = Boolean(llmOverride?.isSubagent);
  const { tools, handlers, flat } = registry.buildFor(providers, isSubagentTurn ? { excludeBuiltinNames: ['run_subagent'] } : {});
  const toolNames = new Set(tools.map((t) => t.function.name));
  pushTrace(trace, progress, {
    type: 'tools',
    title: '动态工具发现',
    payload: `${tools.length} 个工具（来自 ${providers.length} 个数据源）`,
  });

  // ---------- 2. Schema 前置注入 ----------
  setPhase(progress, 'schema', '读取表结构…');
  const schemas = [];
  for (const provider of providers) {
    try {
      const schema = await provider.schema();
      schemas.push(compactSchema(provider, schema, semanticProfile));
      pushTrace(trace, progress, {
        type: 'schema',
        title: `Schema・${provider.name}`,
        payload: `${(schema.tables || []).length} 张表${schema.version ? ` · ${schema.version}` : ''}${semanticProfile ? ' · semantic profile 已注入' : ''}`,
      });
    } catch (e) {
      schemas.push({ provider: provider.name, providerId: provider.id, dialect: provider.dialect, error: String(e.message || e) });
      pushTrace(trace, progress, { type: 'error', title: `Schema 读取失败・${provider.name}`, payload: String(e.message || e) });
    }
  }

  // ---------- 3. 提示词组装 ----------
  const providersPrompt = buildProvidersPrompt(providers, flat);
  const mixedMode = providers.some((p) => p.mode === 'readwrite');
  let systemMain = prompts.render('system.main', {
    provider_count: providers.length,
    providers: providersPrompt,
    dialect: providers.length === 1 ? providers[0].dialect : providers.map((p) => p.dialect).join('/'),
    mode: providers.length === 1 ? providers[0].mode : 'mixed',
    schema: '已通过独立系统消息注入',
  });
  // deep 档：追加分析协议（拆解 / 交叉验证 / 结构化输出），fast 档不注入
  if (routeInfo.promptTemplate) systemMain += `\n\n${prompts.render(routeInfo.promptTemplate, {})}`;
  if (mixedMode) systemMain += `\n\n${prompts.render('system.rw', {})}`;
  if (providers.length > 1) {
    systemMain += `\n\n${prompts.render('handoff', { question: question || '（延续上一轮）', providers: providers.map((p) => p.name).join('、') })}`;
  }
  const toolsBlock = prompts.toolsDoc(flat);
  const schemaBlock = `【可用数据源与表结构】\n${JSON.stringify(schemas)}\n说明：relations 为 "本表列 → 被引用表.列"，是唯一可信的连接依据；未列出的列之间没有外键关系，不要凭列名臆测 JOIN。`;

  const tree = session._tree || null;
  const treeHistory = !resume && tree ? tree.contextMessages().messages : session.history;
  const messages = resume
    ? JSON.parse(JSON.stringify(session.pending?.messages || []))
    : [
      { role: 'system', content: systemMain },
      { role: 'system', content: toolsBlock },
      { role: 'system', content: schemaBlock },
      ...treeHistory,
      ...(question ? [{ role: 'user', content: question }] : []),
    ];
  // 记录本轮已落盘到会话树的 tool_call_id / 非 tool 消息引用（树只存 user/assistant/tool，不存临时 system 消息）
  const recordedToolIds = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  if (tree) {
    if (!resume && question) {
      tree.append('user', { content: question, providerIds: providers.map((p) => p.id) });
    }
    // 持久化当前轮 providerIds 供重启后恢复会话数据源范围
    if (!resume) {
      session.providerIds = providers.map((p) => p.id);
    }
  }
  span.mark('prompt', `${messages.length} 条消息`);

  const maxSteps = Math.max(1, Math.min(
    Number(llmOverride?.maxSteps) || Number(routeInfo.maxSteps) || Number(cfg.llm.maxSteps) || 8,
    isSubagentTurn ? 15 : 30,
  ));
  const chatLLM = typeof llmOverride?.chat === 'function'
    ? llmOverride.chat
    : (mCfg, msgs, mOpts) => llm.chat(mCfg, msgs, mOpts);
  let step = 0;
  let finalText = null;
  let repairs = 0;
  const executedWrites = [];
  const executedQueries = [];
  const queryRowCounts = []; // 本轮成功查询各自的行数，供 deep 档校验依据行数
  let resultMeta = {
    route: routeInfo.route,
    modelFile: routeInfo.modelFile,
    promptTemplate: routeInfo.promptTemplate,
    temperature: routeInfo.temperature,
    maxSteps,
    steps: 0,
  };

  function pushTool(callId, toolName, content) {
    const tm = { role: 'tool', tool_call_id: callId, name: toolName, content };
    messages.push(tm);
    if (!recordedToolIds.has(callId)) {
      recordedToolIds.add(callId);
      treeAppendMessage(session, tm);
    }
  }

  /** 写操作挂起快照写入会话树（type:'confirm'，重启/切换叶子后可精确恢复挂起队列） */
  function persistPendingSnapshot(state) {
    if (!tree) return;
    tree.append('confirm', {
      state: 'suspended',
      pending: state.pending ? JSON.parse(JSON.stringify({ ...state.pending, messages: undefined })) : null,
      pendingQueue: JSON.parse(JSON.stringify(session.pendingQueue || [])),
      deferredCalls: JSON.parse(JSON.stringify(session.deferredCalls || [])),
      allPendingItems: JSON.parse(JSON.stringify(session.allPendingItems || [])),
      allBatchCalls: JSON.parse(JSON.stringify(session.allBatchCalls || [])),
      originalToolCalls: JSON.parse(JSON.stringify(session.originalToolCalls || [])),
      headMessages: JSON.parse(JSON.stringify(session.pending?.messages || [])),
    });
  }

  function clearPersistedPendingSnapshot() {
    if (!tree) return;
    tree.append('confirm', { state: 'resolved' });
  }


  /**
   * 执行单个工具调用（主循环、挂起恢复后的剩余队列共用）。
   * 返回 { action: 'done' } 或 { action: 'suspend', pendingItem }。
   */
  let subagentCallsCount = 0;

  async function runSingleTool(call, { approvedToken = null, approvedOnly = false } = {}) {
    const resolve = handlers.get(call.name);
    const args = parseArgs(call.arguments);
    pushTrace(trace, progress, { type: 'tool', title: `调用 ${call.name}`, payload: args.sql ? String(args.sql).slice(0, 240) : '' });

    if (!resolve) {
      pushTrace(trace, progress, { type: 'error', title: '未知工具', errorCode: 'UNKNOWN_TOOL', payload: call.name });
      pushTool(call.id, call.name, formatToolError({
        code: 'UNKNOWN_TOOL',
        message: `工具 ${call.name} 不在本轮工具清单中`,
        retryable: false,
      }));
      return { action: 'done' };
    }
    let target;
    try {
      target = resolve();
    } catch (e) {
      const err = summarizeForLlmError(e);
      pushTrace(trace, progress, { type: 'error', title: '工具解析失败', errorCode: err.code, payload: String(e.message || e) });
      pushTool(call.id, call.name, err.content);
      return { action: 'done' };
    }

    // --- 子代理独立上下文分析工具 ---
    if (target.kind === 'subagent') {
      if (isSubagentTurn) {
        pushTool(call.id, call.name, formatToolError({ code: 'SUBAGENT_NESTING_FORBIDDEN', message: '子代理内不允许再次嵌套调用子代理', retryable: false }));
        return { action: 'done' };
      }
      if (subagentCallsCount >= 2) {
        pushTool(call.id, call.name, formatToolError({ code: 'SUBAGENT_BUDGET_EXCEEDED', message: '单轮最多调用 2 次 run_subagent 子任务，请直接基于已返回的摘要作答', retryable: false }));
        return { action: 'done' };
      }
      const taskText = String(args.task || args.question || args.prompt || '').trim();
      if (!taskText) {
        pushTool(call.id, call.name, formatToolError({ code: 'BAD_ARGS', message: 'run_subagent 需要非空参数 task（子任务目标描述）', retryable: true }));
        return { action: 'done' };
      }
      subagentCallsCount++;
      setPhase(progress, 'execute', `子代理分析中：${taskText.slice(0, 40)}`);
      const { runSubagent } = require('./subagent');
      const selectedIds = Array.isArray(args.providerIds) ? args.providerIds.map(String) : null;
      const subProviders = selectedIds?.length ? providers.filter((p) => selectedIds.includes(p.id)) : providers;
      if (!subProviders.length) {
        pushTool(call.id, call.name, formatToolError({ code: 'NO_PROVIDER', message: '指定 providerIds 下没有可用数据源', retryable: false }));
        return { action: 'done' };
      }
      pushTrace(trace, progress, { type: 'tool', title: '子代理启动', payload: taskText.slice(0, 200) });
      const subRes = await runSubagent({
        task: taskText,
        providers: subProviders,
        maxSteps: Number(args.maxSteps) || 8,
        timeoutMs: Number(args.timeoutMs) || 90000,
      });
      pushTrace(trace, progress, {
        type: subRes.status === 'succeeded' || subRes.status === 'done' ? 'query' : 'info',
        title: `子代理完成（${subRes.status}）`,
        payload: `${subRes.steps} 步 / ${subRes.durationMs}ms`,
      });
      pushTool(call.id, call.name, JSON.stringify(subRes));
      return { action: 'done' };
    }

    // --- 内置工具 ---
    if (target.kind === 'meta') {
      if (target.base === 'list_providers') {
        const payload = providers.map((p) => ({
          name: p.name, id: p.id, dialect: p.dialect, mode: p.mode,
          capabilities: p.capabilities,
          tools: flat.filter((t) => t.providerId === p.id).map((t) => t.name),
        }));
        pushTool(call.id, call.name, JSON.stringify(payload));
      } else {
        pushTool(call.id, call.name, formatToolError({ code: 'UNKNOWN_TOOL', message: `内置工具 ${call.name} 未实现` }));
      }
      return { action: 'done' };
    }

    const facade = target.provider;

    // --- 表结构工具 ---
    if (target.kind === 'schema') {
      try {
        const schema = await facade.schema({ table: args.table });
        pushTrace(trace, progress, { type: 'schema', title: `重新读取 Schema・${facade.name}`, payload: `${(schema.tables || []).length} 张表` });
        pushTool(call.id, call.name, JSON.stringify(compactSchema(facade, schema, semanticProfile)));
      } catch (e) {
        const err = summarizeForLlmError(e, { dialect: facade.dialect });
        pushTrace(trace, progress, { type: 'error', title: 'Schema 读取失败', errorCode: err.code, payload: String(e.message || e) });
        pushTool(call.id, call.name, err.content);
      }
      return { action: 'done' };
    }

    // --- EXPLAIN 预检 ---
    if (target.kind === 'explain') {
      const verdict = await pipeline.run({
        sql: args.sql, provider: facade, mode: facade.mode, purpose: args.purpose || '',
        confirmWrites: false, maxRows: security.maxRows,
      });
      if (!verdict.allowed) {
        pushTrace(trace, progress, { type: 'blocked', title: 'EXPLAIN 被守卫拦截', errorCode: 'GUARD_DENIED', payload: verdict.reason, sql: args.sql });
        pushTool(call.id, call.name, formatToolError({ code: 'GUARD_DENIED', message: verdict.reason, retryable: false }));
        return { action: 'done' };
      }
      try {
        const plan = await facade.explain(args.sql);
        pushTool(call.id, call.name, JSON.stringify(plan).slice(0, 4000));
      } catch (e) {
        const err = summarizeForLlmError(e, { dialect: facade.dialect });
        pushTrace(trace, progress, { type: 'error', title: 'EXPLAIN 执行失败', errorCode: err.code, payload: String(e.message || e) });
        pushTool(call.id, call.name, err.content);
      }
      return { action: 'done' };
    }

    // --- 执行工具 ---
    const sql = String(args.sql || '');
    const purpose = String(args.purpose || '');
    let token = approvedToken || args.confirmToken || null;

    // v5 #13：语义分级 + 内核 sqlrisk 上下文提示。只进 trace，不改 allow/deny。
    if (semanticProfile && kernelRisk) {
      try {
        const riskHint = await assessWithSemantics({ sql, profile: semanticProfile, mode: facade.mode, kernelRisk });
        if (riskHint.available) {
          pushTrace(trace, progress, {
            type: 'semantic-risk',
            title: '语义分级 × 内核 sqlrisk（提示，不覆盖判据）',
            payload: riskHint.hint || `内核风险 ${riskHint.risk.level}；语义未命中高敏感列`,
            risk: riskHint.risk.level,
            sensitivity: riskHint.semantic.maxSensitivity,
          });
        }
      } catch (e) {
        pushTrace(trace, progress, { type: 'error', title: '语义风险提示失败', errorCode: 'KERNEL_RISK_FAILED', payload: String(e.message || e) });
      }
    }

    const verdict = await pipeline.run({
      sql,
      provider: facade,
      mode: facade.mode,
      purpose,
      confirmWrites: confirmMode === 'client' ? false : security.confirmWrites,
      confirmToken: token,
      maxRows: security.maxRows,
    });

    if (!verdict.allowed) {
      pushTrace(trace, progress, {
        type: 'blocked',
        title: '守卫拦截',
        sql: args.sql,
        errorCode: verdict.code || (facade.mode === 'readonly' && verdict.kind !== 'query' ? 'READONLY' : 'GUARD_DENIED'),
        payload: verdict.reason,
        stages: verdict.stages,
      });
      const code = verdict.code || (facade.mode === 'readonly' && verdict.kind !== 'query' ? 'READONLY' : 'GUARD_DENIED');
      pushTool(call.id, call.name, formatToolError({
        code,
        message: verdict.reason || '被权限守卫拦截',
        retryable: false,
      }));
      return { action: 'done' };
    }

    // 拓扑 B：执行权在客户端，Agent 签发令牌后回调，由客户端决定是否确认
    if (confirmMode === 'client') {
      if (verdict.kind !== 'query' && !token) {
        const issued = confirm.issue({
          providerId: facade.id,
          sql: verdict.effectiveSql,
          purpose,
          risk: verdict.risk,
        });
        token = issued.token;
        if (onToken) onToken(issued);
      }
      pushTrace(trace, progress, { type: 'sql', title: `回调客户端执行・${facade.name}`, sql: verdict.effectiveSql, reason: purpose });
      setPhase(progress, 'run_sql', '等待客户端执行…');
      try {
        const result = await execute(facade, {
          sql: verdict.effectiveSql,
          purpose,
          kind: verdict.kind,
          mode: facade.mode,
          confirmToken: token,
          checkedHooks: verdict.checkedHooks,
          risk: verdict.risk,
        });
        if (result?.status === 'rejected') {
          pushTrace(trace, progress, { type: 'confirm', title: '客户端拒绝执行', payload: result.reason || '被客户端确认流程拒绝' });
          pushTool(call.id, call.name, formatToolError({
            code: 'REJECTED_BY_USER',
            message: result.reason || '客户端确认流程拒绝了这次操作',
            retryable: false,
          }));
          return { action: 'done' };
        }
        const summary = summarizeResult({ kind: verdict.kind, ...result });
        pushTrace(trace, progress, { type: 'result', title: '客户端执行完成', payload: `${summary.rowCount ?? 0} 行` });
        if (verdict.kind !== 'query') executedWrites.push({ providerId: facade.id, sql: verdict.effectiveSql });
        else queryRowCounts.push(Number(summary.rowCount) || 0);
        pushTool(call.id, call.name, JSON.stringify(summary));
      } catch (e) {
        const err = summarizeForLlmError(e, { dialect: facade.dialect });
        pushTrace(trace, progress, { type: 'error', title: '客户端执行失败', sql: verdict.effectiveSql, errorCode: err.code, payload: String(e.message || e) });
        pushTool(call.id, call.name, err.content);
      }
      return { action: 'done' };
    }

    // 拓扑 A：写操作需要用户逐条确认
    if (verdict.needsConfirm && approvedToken) {
      // 已批准的令牌复核未通过（例如被非确认类型守卫节点改回 confirm）：不盲目执行，交回重新确认
      const reissued = confirm.issue({ providerId: facade.id, sql: verdict.effectiveSql, purpose, risk: verdict.risk });
      return {
        action: 'suspend',
        pendingItem: {
          providerId: facade.id, providerName: facade.name, sql: verdict.effectiveSql, originalSql: sql,
          purpose, toolCallId: call.id, toolName: call.name, args, token: reissued.token,
          tokenExpiresAt: reissued.expiresAt, risk: verdict.risk, kind: verdict.kind, reason: verdict.reason, stages: verdict.stages,
        },
      };
    }

    if (verdict.needsConfirm) {
      const issued = confirm.issue({
        providerId: facade.id,
        sql: verdict.effectiveSql,
        purpose,
        risk: verdict.risk,
      });
      if (onToken) onToken(issued);
      setPhase(progress, 'confirm', '等待用户确认写操作…');
      pushTrace(trace, progress, {
        type: 'confirm',
        title: `等待确认・${facade.name}`,
        sql: verdict.effectiveSql,
        payload: { sql: verdict.effectiveSql, risk: verdict.risk, token: issued.token, stages: verdict.stages },
      });
      return {
        action: 'suspend',
        pendingItem: {
          providerId: facade.id,
          providerName: facade.name,
          sql: verdict.effectiveSql,
          originalSql: sql,
          purpose,
          toolCallId: call.id,
          toolName: call.name,
          args,
          token: issued.token,
          tokenExpiresAt: issued.expiresAt,
          risk: verdict.risk,
          kind: verdict.kind,
          reason: verdict.reason,
          stages: verdict.stages,
        },
      };
    }

    pushTrace(trace, progress, {
      type: 'sql',
      title: `执行・${facade.name}`,
      sql: verdict.effectiveSql,
      reason: purpose,
      stages: verdict.stages,
      limitInjected: verdict.limitInjected,
    });
    setPhase(progress, 'run_sql', '执行 SQL…');
    try {
      const result = await execute(facade, {
        sql: verdict.effectiveSql,
        purpose,
        kind: verdict.kind,
        mode: facade.mode,
        confirmToken: token,
        checkedHooks: verdict.checkedHooks,
        actor: approvedToken ? 'user-approved' : 'agent',
      });
      const summary = summarizeResult(result);
      pushTrace(trace, progress, {
        type: 'result',
        title: '执行成功',
        sql: verdict.effectiveSql,
        payload: `${summary.rowCount ?? 0} 行${summary.changes != null ? ` · 影响 ${summary.changes}` : ''}${result.tookMs != null ? ` · ${result.tookMs}ms` : ''}`,
      });
      if (verdict.kind !== 'query') executedWrites.push({ providerId: facade.id, sql: verdict.effectiveSql });
      else { executedQueries.push(verdict.effectiveSql); queryRowCounts.push(Number(summary.rowCount) || 0); }
      pushTool(call.id, call.name, JSON.stringify(summary));
    } catch (e) {
      const err = summarizeForLlmError(e, { dialect: facade.dialect });
      pushTrace(trace, progress, { type: 'error', title: '执行失败', sql: verdict.effectiveSql, errorCode: err.code, payload: String(e.message || e) });
      repairs++;
      const messageText = `${err.content}`;
      if (repairs > MAX_REPAIRS) {
        pushTool(call.id, call.name, messageText);
        messages.push({
          role: 'user',
          content: `[系统] 已连续失败 ${repairs} 次，超过重试上限。请停止尝试，向用户说明失败原因与建议。`,
        });
      } else {
        const hint = repairHint({
          error: e.message || e,
          dialect: facade.dialect,
          mode: facade.mode,
          retries: repairs,
          toolName: call.name,
          args,
        });
        const retryable = err.code !== 'GUARD_DENIED' && err.code !== 'READONLY';
        pushTool(call.id, call.name, formatToolError({
          code: err.code,
          message: String(e.message || e),
          hint: `${hint}`,
          retryable,
          dialect: facade.dialect,
        }));
      }
    }
    return { action: 'done' };
  }
  // ---------- 4. 恢复待确认操作 ----------
  if (resume) {
    const pending = session.pending;
    if (!pending) {
      return { status: 'error', answer: '没有待确认的操作（可能已过期）。', trace, history: session.history };
    }

    // 深拷贝一份 pending.messages，避免直接修改快照后再次挂起时串改状态
    const restoreMessages = JSON.parse(JSON.stringify(session.pending.messages || []));
    messages.length = 0;
    messages.push(...restoreMessages);

    const allBatchCalls = session.allBatchCalls || [];
    const allPendingItems = session.allPendingItems || [];
    const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    const pendingByCallId = new Map(allPendingItems.map((it) => [it.toolCallId, it]));

    // 原顺序的未回执调用：优先按 allBatchCalls 原顺序；否则按 allPendingItems + deferredCalls 合并去重
    const orderedCalls = [];
    const seenCall = new Set();
    const pushOrdered = (c) => {
      if (!c || !c.id || answered.has(c.id) || seenCall.has(c.id)) return;
      seenCall.add(c.id);
      orderedCalls.push(c);
    };
    for (const c of allBatchCalls) pushOrdered(c);
    for (const it of allPendingItems) {
      pushOrdered({ id: it.toolCallId, name: it.toolName, arguments: JSON.stringify(it.args || { sql: it.originalSql, purpose: it.purpose }) });
    }
    pushOrdered({ id: pending.toolCallId, name: pending.toolName, arguments: JSON.stringify({ sql: pending.originalSql, purpose: pending.purpose }) });
    for (const c of session.deferredCalls || []) pushOrdered(c);

    // 本轮恢复决策解析：支持 { decision, token, toolCallId? }（单条）或 { items: [{token, decision}] }（批量）+ remainingDecision
    const decisionsByToken = new Map();
    const decisionsByCallId = new Map();
    if (Array.isArray(resume.items)) {
      for (const it of resume.items) {
        if (it.token && ['approve', 'reject'].includes(it.decision)) decisionsByToken.set(it.token, it.decision);
        if (it.toolCallId && ['approve', 'reject'].includes(it.decision)) decisionsByCallId.set(it.toolCallId, it.decision);
      }
    }
    if (['approve', 'reject'].includes(resume.decision)) {
      // token 优先定位具体队列项；未传 token（或传首项 token）时作用于队首
      const targetItem = resume.token
        ? (allPendingItems.find((it) => it.token === resume.token) || pending)
        : (resume.toolCallId ? (allPendingItems.find((it) => it.toolCallId === resume.toolCallId) || pending) : pending);
      decisionsByCallId.set(targetItem.toolCallId, resume.decision);
      if (targetItem.token) decisionsByToken.set(targetItem.token, resume.decision);
    } else if (resume.token) {
      const targetItem = allPendingItems.find((it) => it.token === resume.token);
      decisionsByToken.set(resume.token, 'approve');
      if (targetItem) decisionsByCallId.set(targetItem.toolCallId, 'approve');
    }
    const remainingAutoDecision = resume.remainingDecision === 'approve' || resume.remainingDecision === 'reject'
      ? resume.remainingDecision
      : null;

    // 重组当前 assistant 消息使其包含所有即将在本轮处理的 tool_calls，然后按顺序消费；
    // 遇到未做决策的下一个写挂起项时，裁剪 assistant.tool_calls 到「已回执 + 当前挂起项」并重存状态。
    const originalToolCallMap = new Map((session.originalToolCalls || []).map((tc) => [tc.id, tc]));
    const workingCalls = [];
    for (const call of orderedCalls) {
      const orig = originalToolCallMap.get(call.id);
      workingCalls.push(orig || (call.function ? call : { id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }));
    }

    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const originalFullTcs = (session.originalToolCalls || []).length
      ? session.originalToolCalls
      : (lastAssistant ? lastAssistant.tool_calls : []);
    if (lastAssistant) {
      // 当前已回执的 tool 消息对应的调用保持在前，后接 workingCalls（均取自原完整 tool_calls 定义，按原顺序）
      const orderedAll = originalFullTcs.length ? originalFullTcs : workingCalls.map((x) => x);
      lastAssistant.tool_calls = orderedAll.filter((tc) => answered.has(tc.id) || workingCalls.some((w) => w.id === tc.id));
    }

    let suspendState = null;
    let approvedThisTurn = 0;
    let rejectedThisTurn = 0;
    let skippedThisTurn = 0;
    for (let i = 0; i < workingCalls.length; i++) {
      const tc = workingCalls[i];
      const callObj = { id: tc.id, name: tc.function?.name || tc.name, arguments: tc.function?.arguments ?? tc.arguments };
      const pendItem = pendingByCallId.get(callObj.id);
      const tok = pendItem?.token || null;
      let decision = decisionsByCallId.get(callObj.id) || (tok ? decisionsByToken.get(tok) : undefined);
      if (!decision && remainingAutoDecision) decision = remainingAutoDecision;

      if (!decision) {
        // 未给出决策的已知待确认写项：继续挂起等待用户下一条决策，不擅自批准或拒绝
        if (!pendItem) {
          const res = await runSingleTool(callObj);
          if (res.action === 'suspend') {
            const restCalls = workingCalls.slice(i + 1).map((x) => ({ id: x.id, name: x.function?.name || x.name, arguments: x.function?.arguments ?? x.arguments }));
            suspendState = buildFreshSuspend(res.pendingItem, restCalls);
            break;
          }
          continue;
        }
        if (pendItem.tokenExpiresAt && Date.now() > Date.parse(pendItem.tokenExpiresAt)) {
          confirm.revoke(pendItem.token);
          const fresh = confirm.issue({ providerId: pendItem.providerId, sql: pendItem.sql, purpose: pendItem.purpose, risk: pendItem.risk });
          pendItem.token = fresh.token;
          pendItem.tokenExpiresAt = fresh.expiresAt;
        }
        const restCalls = workingCalls.slice(i + 1).map((x) => ({ id: x.id, name: x.function?.name || x.name, arguments: x.function?.arguments ?? x.arguments }));
        suspendState = buildFreshSuspend(pendItem, restCalls);
        skippedThisTurn++;
        break;
      }

      if (decision === 'reject') {
        if (tok) confirm.revoke(tok);
        rejectedThisTurn++;
        pushTrace(trace, progress, { type: 'confirm', title: '用户拒绝了写操作', sql: pendItem?.sql || '', payload: String(pendItem?.sql || '').slice(0, 160) });
        pushTool(callObj.id, callObj.name, formatToolError({
          code: 'REJECTED_BY_USER',
          message: '用户拒绝了这次写操作，不要重试同一操作。',
          retryable: false,
        }));
        continue;
      }

      // approve：走 runSingleTool（内部会再跑 pipeline 校验令牌与 SQL，并消费令牌）
      if (!tok) {
        pushTrace(trace, progress, { type: 'error', title: '缺少确认令牌', errorCode: 'TOKEN_EXPIRED', payload: pendItem?.sql || '' });
        pushTool(callObj.id, callObj.name, formatToolError({ code: 'TOKEN_EXPIRED', message: '确认令牌缺失或已失效，请重新发起写操作', retryable: false }));
        continue;
      }
      if (pendItem?.tokenExpiresAt && Date.now() > Date.parse(pendItem.tokenExpiresAt)) {
        pushTrace(trace, progress, { type: 'error', title: '确认令牌已过期', errorCode: 'TOKEN_EXPIRED', payload: pendItem.sql });
        pushTool(callObj.id, callObj.name, formatToolError({ code: 'TOKEN_EXPIRED', message: '确认令牌已过期，请重新发起写操作', retryable: false }));
        continue;
      }
      approvedThisTurn++;
      const res = await runSingleTool(callObj, { approvedToken: tok });
      if (res.action === 'suspend') {
        const restCalls = workingCalls.slice(i + 1).map((x) => ({ id: x.id, name: x.function?.name || x.name, arguments: x.function?.arguments ?? x.arguments }));
        suspendState = buildFreshSuspend(res.pendingItem, restCalls);
        break;
      }
    }

    // 统一在 tool 序列末尾写一条汇总 user 消息（不穿插在 tool 消息之间，保证 assistant+tool 紧邻配对）
    if (approvedThisTurn > 0 || rejectedThisTurn > 0) {
      const parts = [];
      if (approvedThisTurn > 0) parts.push(`用户已批准 ${approvedThisTurn} 个写操作（以实际工具执行结果为准，若失败请分析原因）`);
      if (rejectedThisTurn > 0) parts.push(`用户已拒绝 ${rejectedThisTurn} 个写操作（不要重试被拒绝的操作）`);
      messages.push({ role: 'user', content: `[系统] ${parts.join('；')}。请继续处理本轮其余已返回的工具结果并简要告知用户结果。` });
    }

    function buildFreshSuspend(currentItem, restCalls) {
      // 重新构造干净的 pending 存储：messages 只保留到当前 assistant 且 tool_calls 仅含「已回执 + currentItem」
      const answeredIds = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
      const lastAsst = [...messages].reverse().find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
      const keptCalls = lastAsst ? lastAsst.tool_calls.filter((tc) => answeredIds.has(tc.id)) : [];
      const curTc = workingCalls.find((tc) => tc.id === currentItem.toolCallId);
      if (curTc && !keptCalls.some((tc) => tc.id === curTc.id)) keptCalls.push(curTc);
      if (lastAsst) lastAsst.tool_calls = keptCalls;

      const nextQueue = [];
      for (const rc of restCalls) {
        const pre = pendingByCallId.get(rc.id);
        if (pre && !answeredIds.has(rc.id)) {
          nextQueue.push({ ...pre });
        }
      }
      session.pending = {
        question: currentItem.question || session.pending?.question || '',
        messages,
        toolCallId: currentItem.toolCallId,
        toolName: currentItem.toolName,
        providerId: currentItem.providerId,
        providerName: currentItem.providerName,
        sql: currentItem.sql,
        originalSql: currentItem.originalSql,
        purpose: currentItem.purpose,
        token: currentItem.token,
        tokenExpiresAt: currentItem.tokenExpiresAt,
        risk: currentItem.risk,
        kind: currentItem.kind,
        stages: currentItem.stages,
      };
      session.pendingQueue = nextQueue;
      session.deferredCalls = restCalls;
      session.allPendingItems = [currentItem, ...nextQueue];
      session.originalToolCalls = originalFullTcs;
      persistPendingSnapshot({ pending: session.pending });

      return {
        status: 'needs_confirmation',
        sql: currentItem.sql,
        purpose: currentItem.purpose,
        risk: currentItem.risk,
        token: currentItem.token,
        tokenExpiresAt: currentItem.tokenExpiresAt,
        providerId: currentItem.providerId,
        providerName: currentItem.providerName,
        reason: currentItem.reason,
        stages: currentItem.stages,
        pendingCount: 1 + nextQueue.length,
        queue: [
          { token: currentItem.token, sql: currentItem.sql, purpose: currentItem.purpose, risk: currentItem.risk, providerId: currentItem.providerId, providerName: currentItem.providerName, expiresAt: currentItem.tokenExpiresAt, toolCallId: currentItem.toolCallId },
          ...nextQueue.map((q) => ({ token: q.token, sql: q.sql, purpose: q.purpose, risk: q.risk, providerId: q.providerId, providerName: q.providerName, expiresAt: q.tokenExpiresAt, toolCallId: q.toolCallId })),
        ],
        trace,
        history: session.history,
        meta: resultMeta,
      };
    }

    if (suspendState) return suspendState;

    session.pending = null;
    session.pendingQueue = [];
    session.deferredCalls = [];
    session.allPendingItems = [];
    session.allBatchCalls = [];
    session.originalToolCalls = [];
    clearPersistedPendingSnapshot();
    void approvedThisTurn;
    void rejectedThisTurn;
  }

  // 主循环（runSingleTool 已在上方定义，处理 reply.toolCalls 并支持挂起）
  while (finalText === null && step < maxSteps) {
    step++;
    setPhase(progress, 'thinking', '模型推理中…');
    let reply;
    try {
      reply = await chatLLM(llmCfg, messages, {
        tools,
        progress,
        timeoutMs: llmCfg.timeoutMs,
        maxTokens: routeInfo.maxTokens,
        demoContext: {
          question,
          providers: providers.map((p, i) => ({ id: p.id, name: p.name, mode: p.mode, dialect: p.dialect, schema: schemas[i] })),
          tools: flat,
        },
      });
    } catch (e) {
      pushTrace(trace, progress, { type: 'error', title: '模型调用失败', errorCode: extractCodeFromError(e, 'LLM_ERROR'), payload: String(e.message || e) });
      return {
        status: 'error',
        answer: `模型调用失败：${e.message || e}`,
        trace,
        replayEvents: traceToReplayEvents(trace),
        history: buildHistory(messages, session.history),
        meta: resultMeta,
      };
    }

    if (reply.toolCalls?.length) {
      const assistantMsg = {
        role: 'assistant',
        content: reply.content || '',
        tool_calls: reply.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments) },
        })),
      };
      messages.push(assistantMsg);
      treeAppendMessage(session, assistantMsg);

      for (let ci = 0; ci < reply.toolCalls.length; ci++) {
        const call = reply.toolCalls[ci];
        const res = await runSingleTool(call);
        if (res.action === 'suspend') {
          const restCalls = reply.toolCalls.slice(ci + 1).map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
          const firstItem = res.pendingItem;
          // 对同批后续写操作做只读预扫描以一次性展示整批确认队列（不执行 SQL，只用 pipeline 判定 needsConfirm）：
          // pipeline.run 的 tokenNode 在 confirmToken=null 时只返回 confirm 决策不消费令牌，安全无副作用（resource/schema 只读内存）。
          const preScannedQueue = [];
          for (const rc of restCalls) {
            const h = handlers.get(rc.name);
            if (!h) continue;
            const tgt = h();
            if (tgt.kind !== 'execute') continue;
            const rArgs = parseArgs(rc.arguments);
            const v = await pipeline.run({
              sql: String(rArgs.sql || ''),
              provider: tgt.provider,
              mode: tgt.provider.mode,
              purpose: String(rArgs.purpose || ''),
              confirmWrites: true,
              confirmToken: null,
              maxRows: security.maxRows,
            });
            if (v.needsConfirm) {
              const issued = confirm.issue({ providerId: tgt.provider.id, sql: v.effectiveSql, purpose: String(rArgs.purpose || ''), risk: v.risk });
              preScannedQueue.push({
                providerId: tgt.provider.id,
                providerName: tgt.provider.name,
                sql: v.effectiveSql,
                originalSql: String(rArgs.sql || ''),
                purpose: String(rArgs.purpose || ''),
                toolCallId: rc.id,
                toolName: rc.name,
                args: rArgs,
                token: issued.token,
                tokenExpiresAt: issued.expiresAt,
                risk: v.risk,
                kind: v.kind,
                stages: v.stages,
              });
            }
          }

          // 构造干净状态：assistant.tool_calls 只保留「已回执 + 当前挂起」项，其余全部放 deferredCalls 待恢复后执行
          const answeredIds = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
          const keptTcs = assistantMsg.tool_calls.filter((tc) => answeredIds.has(tc.id));
          const curTc = assistantMsg.tool_calls[ci];
          if (curTc && !keptCallsHas(keptTcs, curTc.id)) keptTcs.push(curTc);
          assistantMsg.tool_calls = keptTcs;

          const fullToolCalls = reply.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments) },
          }));
          session.pending = {
            question: question || session.pending?.question || '',
            messages,
            toolCallId: firstItem.toolCallId,
            toolName: firstItem.toolName,
            providerId: firstItem.providerId,
            providerName: firstItem.providerName,
            sql: firstItem.sql,
            originalSql: firstItem.originalSql,
            purpose: firstItem.purpose,
            token: firstItem.token,
            tokenExpiresAt: firstItem.tokenExpiresAt,
            risk: firstItem.risk,
            kind: firstItem.kind,
            stages: firstItem.stages,
          };
          session.pendingQueue = preScannedQueue;
          session.deferredCalls = restCalls;
          session.allBatchCalls = reply.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
          session.originalToolCalls = fullToolCalls;
          session.allPendingItems = [firstItem, ...preScannedQueue];
          persistPendingSnapshot({ pending: session.pending });

          return {
            status: 'needs_confirmation',
            sql: firstItem.sql,
            purpose: firstItem.purpose,
            risk: firstItem.risk,
            token: firstItem.token,
            tokenExpiresAt: firstItem.tokenExpiresAt,
            providerId: firstItem.providerId,
            providerName: firstItem.providerName,
            reason: firstItem.reason,
            stages: firstItem.stages,
            pendingCount: 1 + preScannedQueue.length,
            queue: [
              { token: firstItem.token, sql: firstItem.sql, purpose: firstItem.purpose, risk: firstItem.risk, providerId: firstItem.providerId, providerName: firstItem.providerName, expiresAt: firstItem.tokenExpiresAt, toolCallId: firstItem.toolCallId },
              ...preScannedQueue.map((q) => ({ token: q.token, sql: q.sql, purpose: q.purpose, risk: q.risk, providerId: q.providerId, providerName: q.providerName, expiresAt: q.tokenExpiresAt, toolCallId: q.toolCallId })),
            ],
            trace,
            history: session.history,
            meta: resultMeta,
          };
        }
      }
      continue;
    }

    finalText = reply.content;
    break;
  }

  function keptCallsHas(list, id) {
    return list.some((tc) => tc.id === id);
  }

  if (finalText === null) {
    finalText = '（达到单次任务最大步数，已停止。可以把需求拆小一些，或让我继续。）';
  }

  // deep 档：确定性校验依据行数与核对句，不达标补写一次（演示引擎不参与）
  // 依据要对齐的是结果集，不是最后一条语句：deep 提示词自己会补一条 COUNT 核对，那条只返回 1 行
  if (routeInfo.promptTemplate === 'system.deep' && llmCfg.provider !== 'demo' && queryRowCounts.length) {
    const { expectedRows, issues } = answerCheck.checkAnswer(finalText, queryRowCounts);
    resultMeta = { ...resultMeta, answerCheck: issues.length ? 'retry' : 'passed' };
    if (issues.length) {
      pushTrace(trace, progress, { type: 'check', title: '深度格式校验未通过', payload: issues.join('；') });
      setPhase(progress, 'thinking', '补齐结构化回答…');
      try {
        const fixed = await llm.chat({ ...llmCfg, router: false }, [
          ...messages,
          { role: 'user', content: answerCheck.repairPrompt(expectedRows) },
        ], { timeoutMs: llmCfg.timeoutMs, maxTokens: routeInfo.maxTokens });
        const text = String(fixed.content || '').trim();
        const remaining = text ? answerCheck.checkAnswer(text, queryRowCounts).issues : issues;
        if (text && remaining.length < issues.length) finalText = text;
        if (text && remaining.length) {
          // 补写仍不通过：把原文落到 data/logs/deep-repair.log，事后才能分辨是标题解析问题还是内容不合格
          try {
            const dir = path.join(configStore.DATA_DIR, 'logs');
            fs.mkdirSync(dir, { recursive: true });
            fs.appendFileSync(path.join(dir, 'deep-repair.log'), `${JSON.stringify({
              at: new Date().toISOString(), rowCounts: queryRowCounts, expectedRows, issues, remaining, text,
            })}\n`, 'utf8');
          } catch { /* 记录失败不影响主流程 */ }
        }
        resultMeta = { ...resultMeta, answerCheck: remaining.length ? 'failed' : 'repaired' };
        pushTrace(trace, progress, remaining.length
          ? { type: 'check', title: '补写后仍有缺口', payload: remaining.join('；') }
          : { type: 'check', title: '补写已满足格式', payload: `依据 ${expectedRows} 行 + 核对句` });
      } catch (e) {
        resultMeta = { ...resultMeta, answerCheck: 'failed' };
        pushTrace(trace, progress, { type: 'error', title: '补写失败', payload: String(e.message || e) });
      }
    }
  }

  setPhase(progress, 'done', '');
  resultMeta = { ...resultMeta, steps: step, tools: tools.length };
  if (tree) {
    if (String(finalText || '').trim()) {
      treeAppendMessage(session, { role: 'assistant', content: finalText });
    }
    // 非破坏性压缩：达到阈值只追加 summary 节点（带 tailFromNodeId 保留尾部），原始消息永存于树中
    const derived = tree.derivedHistory();
    if (memory.pairCount(derived) >= memory.COMPRESS_AFTER_PAIRS) {
      const summaryText = await memory.buildSummaryText({
        history: derived,
        llmCfg,
        callLLM: (msgs) => llm.chat({ ...llmCfg, router: false }, msgs, {}),
      });
      const pathArr = tree.pathTo(tree.leafId);
      const msgIndices = pathArr
        .map((n, idx) => (n.type === 'user' || n.type === 'assistant' ? idx : -1))
        .filter((idx) => idx >= 0);
      const tailFromIdx = msgIndices[Math.max(0, msgIndices.length - Math.ceil(memory.KEEP_TAIL / 2))];
      tree.append('summary', {
        text: summaryText,
        ...(tailFromIdx !== undefined ? { tailFromNodeId: pathArr[tailFromIdx].id } : {}),
      });
    }
    session.history = tree.derivedHistory();
  } else {
    const history = buildHistory(messages, session.history);
    session.history = await memory.maybeCompress({
      history,
      llmCfg,
      callLLM: (msgs) => llm.chat({ ...llmCfg, router: false }, msgs, {}),
    });
  }
  session.turns++;

  return {
    status: 'done',
    answer: finalText,
    trace,
    replayEvents: traceToReplayEvents(trace),
    executedWrites,
    executedQueries,
    history: session.history,
    spans: span.summary(),
    meta: resultMeta,
  };
}

module.exports = {
  runAgentTurn,
  compactSchema,
  buildHistory,
  summarizeResult,
  MAX_REPAIRS,
};
