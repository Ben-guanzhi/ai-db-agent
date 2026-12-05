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
  trace.push({ at: new Date().toISOString(), ...entry });
  if (progress && Array.isArray(progress.trace)) progress.trace.push({ at: new Date().toISOString(), ...entry });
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
  const llmCfg = { ...cfg.llm, modelFile: routeInfo.modelFile, temperature: routeInfo.temperature };
  const tierDetail = routeInfo.promptTemplate
    ? `｜协议 ${routeInfo.promptTemplate}｜温度 ${routeInfo.temperature}｜预算 ${routeInfo.maxSteps} 步`
    : '';
  pushTrace(trace, progress, {
    type: 'route',
    title: `${routeInfo.tierLabel}・模型 ${routeInfo.modelFile ? routeInfo.modelFile.split(/[\\/]/).pop() : '演示引擎'}`,
    payload: `复杂度 ${routeInfo.route}（置信度 ${routeInfo.confidence}）${tierDetail}`,
  });

  // ---------- 1. 动态工具集 ----------
  const { tools, handlers, flat } = registry.buildFor(providers);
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

  const messages = resume
    ? [...(session.pending?.messages || [])]
    : [
      { role: 'system', content: systemMain },
      { role: 'system', content: toolsBlock },
      { role: 'system', content: schemaBlock },
      ...session.history,
      ...(question ? [{ role: 'user', content: question }] : []),
    ];
  span.mark('prompt', `${messages.length} 条消息`);

  // ---------- 4. 恢复待确认操作 ----------
  if (resume) {
    const pending = session.pending;
    if (!pending) {
      return { status: 'error', answer: '没有待确认的操作（可能已过期）。', trace, history: session.history };
    }
    const facade = providers.find((p) => p.id === pending.providerId) || providers[0];
    if (resume.decision === 'approve') {
      try {
        const verdict = await pipeline.run({
          sql: pending.sql,
          provider: facade,
          mode: facade.mode,
          purpose: pending.purpose,
          confirmWrites: security.confirmWrites,
          confirmToken: resume.token || pending.token,
          maxRows: security.maxRows,
        });
        if (!verdict.allowed) {
          pushTrace(trace, progress, { type: 'blocked', title: '守卫再次拦截', payload: verdict.reason });
          messages.push({
            role: 'tool',
            tool_call_id: pending.toolCallId,
            name: pending.toolName,
            content: `[守卫拦截] ${verdict.reason}。不要重试同一操作。`,
          });
        } else {
          pushTrace(trace, progress, { type: 'sql', title: '用户已确认，执行写操作', sql: pending.sql, provider: facade.name });
          setPhase(progress, 'run_sql', '执行已确认的写操作…');
          const result = await execute(facade, {
            sql: verdict.effectiveSql,
            purpose: pending.purpose,
            kind: verdict.kind,
            mode: facade.mode,
            confirmToken: resume.token || pending.token,
            actor: 'user-approved',
          });
          const summary = summarizeResult(result);
          pushTrace(trace, progress, { type: 'result', title: '写操作完成', payload: `${summary.changes ?? summary.rowCount} 行受影响` });
          messages.push({
            role: 'tool',
            tool_call_id: pending.toolCallId,
            name: pending.toolName,
            content: JSON.stringify(summary),
          });
          messages.push({
            role: 'user',
            content: `[系统] 用户已批准并成功执行了写操作，影响 ${summary.changes ?? summary.rowCount} 行。请简要告知用户结果，并建议一条验证查询。`,
          });
        }
      } catch (e) {
        pushTrace(trace, progress, { type: 'error', title: '写操作执行失败', payload: String(e.message || e) });
        messages.push({
          role: 'tool',
          tool_call_id: pending.toolCallId,
          name: pending.toolName,
          content: `[SQL 错误] ${e.message || e}`,
        });
      }
    } else {
      pushTrace(trace, progress, { type: 'confirm', title: '用户拒绝了写操作', payload: pending.sql.slice(0, 160) });
      messages.push({
        role: 'tool',
        tool_call_id: pending.toolCallId,
        name: pending.toolName,
        content: '[用户拒绝] 用户拒绝了这次写操作，不要重试同一操作。',
      });
      messages.push({ role: 'user', content: '[系统] 用户拒绝了这次写操作，请告知用户操作已取消，并询问是否调整方案。' });
    }
    session.pending = null;
  }

  // ---------- 5. 主循环 ----------
  const maxSteps = Math.max(1, Math.min(Number(routeInfo.maxSteps) || Number(cfg.llm.maxSteps) || 8, 30));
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

  while (step < maxSteps) {
    step++;
    setPhase(progress, 'thinking', '模型推理中…');
    let reply;
    try {
      reply = await llm.chat(llmCfg, messages, {
        tools,
        progress,
        timeoutMs: llmCfg.timeoutMs, // 可在设置/配置中放宽，大模型档在慢机器上需要更久
        maxTokens: routeInfo.maxTokens, // deep 档回答更长（≤300 字结构化）
        demoContext: {
          question,
          providers: providers.map((p, i) => ({ id: p.id, name: p.name, mode: p.mode, dialect: p.dialect, schema: schemas[i] })),
          tools: flat,
        },
      });
    } catch (e) {
      pushTrace(trace, progress, { type: 'error', title: '模型调用失败', payload: String(e.message || e) });
      return {
        status: 'error',
        answer: `模型调用失败：${e.message || e}`,
        trace,
        history: buildHistory(messages, session.history),
        meta: resultMeta,
      };
    }

    if (reply.toolCalls?.length) {
      messages.push({
        role: 'assistant',
        content: reply.content || '',
        tool_calls: reply.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments) },
        })),
      });

      for (const call of reply.toolCalls) {
        const resolve = handlers.get(call.name);
        const args = parseArgs(call.arguments);
        pushTrace(trace, progress, { type: 'tool', title: `调用 ${call.name}`, payload: args.sql ? String(args.sql).slice(0, 240) : '' });

        if (!resolve) {
          messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[未知工具] ${call.name} 不在本轮工具清单中` });
          continue;
        }
        const target = resolve();

        // --- 内置工具 ---
        if (target.kind === 'meta') {
          if (target.base === 'list_providers') {
            const payload = providers.map((p) => ({
              name: p.name, id: p.id, dialect: p.dialect, mode: p.mode,
              capabilities: p.capabilities,
              tools: flat.filter((t) => t.providerId === p.id).map((t) => t.name),
            }));
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: JSON.stringify(payload) });
          }
          continue;
        }

        const facade = target.provider;

        // --- 表结构工具 ---
        if (target.kind === 'schema') {
          try {
            const schema = await facade.schema({ table: args.table });
            pushTrace(trace, progress, { type: 'schema', title: `重新读取 Schema・${facade.name}`, payload: `${(schema.tables || []).length} 张表` });
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              name: call.name,
              content: JSON.stringify(compactSchema(facade, schema, semanticProfile)),
            });
          } catch (e) {
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[SQL 错误] ${e.message || e}` });
          }
          continue;
        }

        // --- EXPLAIN 预检 ---
        if (target.kind === 'explain') {
          const verdict = await pipeline.run({
            sql: args.sql, provider: facade, mode: facade.mode, purpose: args.purpose || '',
            confirmWrites: false, maxRows: security.maxRows,
          });
          if (!verdict.allowed) {
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[守卫拦截] ${verdict.reason}` });
            continue;
          }
          try {
            const plan = await facade.explain(args.sql);
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: JSON.stringify(plan).slice(0, 4000) });
          } catch (e) {
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[SQL 错误] ${e.message || e}` });
          }
          continue;
        }

        // --- 执行工具 ---
        const sql = String(args.sql || '');
        const purpose = String(args.purpose || '');
        let token = args.confirmToken || null;

        // v5 #13：语义分级 + 内核 sqlrisk 上下文提示。只进 trace，不改 allow/deny：
        // 主判据仍由 guard pipeline（物理结构分类）+ facade 内核（执行期 sqlrisk）承担。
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
            pushTrace(trace, progress, { type: 'error', title: '语义风险提示失败', payload: String(e.message || e) });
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
            payload: verdict.reason,
            stages: verdict.stages,
          });
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.name,
            content: `[守卫拦截] ${verdict.reason}。不要尝试绕过，请如实告知用户权限限制。`,
          });
          continue;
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
              risk: verdict.risk,
            });
            if (result?.status === 'rejected') {
              pushTrace(trace, progress, { type: 'confirm', title: '客户端拒绝执行', payload: result.reason || '被客户端确认流程拒绝' });
              messages.push({
                role: 'tool',
                tool_call_id: call.id,
                name: call.name,
                content: '[用户拒绝] 客户端确认流程拒绝了这次操作，不要重试。',
              });
              continue;
            }
            const summary = summarizeResult({ kind: verdict.kind, ...result });
            pushTrace(trace, progress, { type: 'result', title: '客户端执行完成', payload: `${summary.rowCount ?? 0} 行` });
            if (verdict.kind !== 'query') executedWrites.push({ providerId: facade.id, sql: verdict.effectiveSql });
            else queryRowCounts.push(Number(summary.rowCount) || 0);
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: JSON.stringify(summary) });
          } catch (e) {
            pushTrace(trace, progress, { type: 'error', title: '客户端执行失败', payload: String(e.message || e) });
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[SQL 错误] ${e.message || e}` });
          }
          continue;
        }

        // 拓扑 A：写操作需要用户逐条确认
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
            payload: { sql: verdict.effectiveSql, risk: verdict.risk, token: issued.token, stages: verdict.stages },
          });
          session.pending = {
            question: question || session.pending?.question || '',
            messages,
            toolCallId: call.id,
            toolName: call.name,
            providerId: facade.id,
            providerName: facade.name,
            sql: verdict.effectiveSql,
            originalSql: sql,
            purpose,
            token: issued.token,
            tokenExpiresAt: issued.expiresAt,
            risk: verdict.risk,
            kind: verdict.kind,
            stages: verdict.stages,
          };
          return {
            status: 'needs_confirmation',
            sql: verdict.effectiveSql,
            purpose,
            risk: verdict.risk,
            token: issued.token,
            tokenExpiresAt: issued.expiresAt,
            providerId: facade.id,
            providerName: facade.name,
            reason: verdict.reason,
            stages: verdict.stages,
            trace,
            history: session.history,
            meta: resultMeta,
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
            actor: 'agent',
          });
          const summary = summarizeResult(result);
          pushTrace(trace, progress, {
            type: 'result',
            title: '执行成功',
            payload: `${summary.rowCount ?? 0} 行${summary.changes != null ? ` · 影响 ${summary.changes}` : ''}${result.tookMs != null ? ` · ${result.tookMs}ms` : ''}`,
          });
          if (verdict.kind !== 'query') executedWrites.push({ providerId: facade.id, sql: verdict.effectiveSql });
          else { executedQueries.push(verdict.effectiveSql); queryRowCounts.push(Number(summary.rowCount) || 0); }
          messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: JSON.stringify(summary) });
        } catch (e) {
          pushTrace(trace, progress, { type: 'error', title: '执行失败', payload: String(e.message || e) });
          repairs++;
          if (repairs > MAX_REPAIRS) {
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `[SQL 错误] ${e.message || e}` });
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
            messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: `${hint}\n\n[SQL 错误] ${e.message || e}` });
          }
        }
      }
      continue;
    }

    finalText = reply.content;
    break;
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
  const history = buildHistory(messages, session.history);
  session.history = await memory.maybeCompress({
    history,
    llmCfg,
    callLLM: (msgs) => llm.chat({ ...llmCfg, router: false }, msgs, {}),
  });
  session.turns++;

  return {
    status: 'done',
    answer: finalText,
    trace,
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
