/**
 * Agent 循环 —— 以 AI 为主体的执行引擎
 *
 * 复杂分析优化（相对早期版本）：
 *  1. Schema 前置注入：服务端取表结构直接放进系统消息，砍掉 get_schema 整轮 LLM 往返（省 30-50% 时间）
 *  2. 复杂度自动路由：简单任务 → 3B 模型秒回；复杂分析 → 7B 模型深度分析（单次会话内热切换）
 *  3. 合并指令：要求多指标合并进单条 SQL，减少 run_sql 轮次
 *  4. 生成上限收紧 + 精炼回答指令
 *
 * 安全：所有 SQL 执行前过 guard.check()；写操作按配置可能需要用户确认（confirm 流程）。
 */
const configStore = require('../config');
const guard = require('../db/guard');
const dbRegistry = require('../db');
const llm = require('./index');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_sql',
      description: '在当前数据库连接上执行 SQL。只读连接只能执行 SELECT 等查询；读写连接可执行 INSERT/UPDATE/DELETE/CREATE 等，破坏性操作需要用户确认。表结构已在系统消息中给出，无需再获取。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '要执行的 SQL 语句（可以多条，用分号分隔）' },
          reason: { type: 'string', description: '执行这条 SQL 的简短理由（中文），会在界面上展示给用户' },
        },
        required: ['sql'],
      },
    },
  },
];

/** 兜底工具：模型坚持要 schema 时仍可用（但提示词引导它不要用） */
const SCHEMA_TOOL = {
  type: 'function',
  function: {
    name: 'get_schema',
    description: '（通常不需要）重新获取表结构。表结构已在系统消息给出，仅在系统消息缺失时使用。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};

const SYSTEM_PROMPT = `你是"AI 数据库管家"，一个以 AI 为主体的数据库操作助手。用户用自然语言提出需求，你负责理解意图并操作数据库。

表结构已在下方系统消息中给出——直接写 SQL，不要调用 get_schema，不要猜测列名，也不要反问用户表名。

工作规则：
1. 查询类需求：直接用 run_sql 执行 SELECT 并解读结果。用中文清晰回答（关键数字加粗、表格用 Markdown 表格）。
2. 【效率】多个统计指标尽量合并进一条 SQL（用多个聚合列或子查询），减少执行轮次。
3. 写操作（INSERT/UPDATE/DELETE/CREATE 等）仅当连接为读写模式时可用；执行前用 reason 字段说明你要做什么。
4. SQL 要规范：避免 SELECT *；模糊查询注意转义。
5. 只有当用户需求本身有歧义（比如"把那个人的工资调一下"）才追问用户；表结构信息永远以系统消息为准。
6. 当前连接信息与权限模式会在系统消息中给出，请遵守权限约束，只读模式绝不尝试写操作。
7. 调用工具必须通过 API 的 tool_calls 机制完成，绝对不要在回答正文里写 JSON 代码块来表示工具调用。
8. 【简洁】回答控制在 200 字以内：结论 + 关键数据表格即可，不要复述 SQL、不要客套话。`;

/** 7B 深度分析模式附加指令 */
const DEEP_SUFFIX = `

【深度分析模式】本次任务较复杂，请：
- 优先用一条合并了多个维度的 SQL 完成主要分析
- 若结果需要二次加工（对比/排名/占比），可再执行 1-2 条后续 SQL
- 回答给出结构化结论：总体结论 → 数据表格 → 一句话洞察`;

/**
 * 复杂度评估：决定用哪个模型。
 * 简单任务（单表/单指标/列举）→ 小模型快速；复杂任务（多表/多指标/对比/趋势）→ 大模型深度。
 */
function assessComplexity(text) {
  const t = String(text || '');
  const complexPatterns = [
    /分析|洞察|对比|比较|排名|趋势|占比|贡献|相关性|异常|画像|报告|总结|评估|诊断/,
    /每个.{0,6}(和|与|及).{0,6}(每个|各)|多维度|以及|同时|还要|并且/,
    /各\w{1,6}的\w{1,8}(和|与|及)\w{1,8}/,
    // 多指标组合：如"人数和平均薪资"、"薪资与人数"
    /(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|计数|分布)\w{0,8}(和|与|及|、)\w{0,4}(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|薪资|工资|计数|分布|占比)/,
  ];
  const simplePatterns = [
    /^(看看|查看|列出|显示|查找|查询|有(哪些|多少)|多少|数一下|找)/,
    /^(帮我)?(查|看|列|显示)/,
  ];
  const isComplex = complexPatterns.some((p) => p.test(t));
  const isSimple = !isComplex && simplePatterns.some((p) => p.test(t)) && t.length < 30;
  return isComplex ? 'deep' : 'fast';
}

/** 读取模型文件映射（models 目录中的大小模型按文件名识别） */
function pickModelFile(cfg, tier) {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', '..', 'models');
  const models = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.gguf'));
  if (!models.length) return cfg.modelFile;
  const bySize = [...models].sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size);
  const notBig = (f) => !/7b|8b|14b|32b|coder/i.test(f);
  // 深度档：优先 Coder（SQL 专精，MoE 速度快）> 通用大模型（7B/8B）> 最大文件
  const big =
    models.find((f) => /coder/i.test(f)) ||
    models.find((f) => /7b|8b|14b|32b/i.test(f)) ||
    bySize[0];
  // 快速档：按优先级 qwen3 > 4b > 3b/1.5b（排除深度档已占用的文件）
  const small =
    models.find((f) => /qwen3/i.test(f) && notBig(f)) ||
    models.find((f) => /4b/i.test(f) && notBig(f)) ||
    models.find((f) => /3b|1\.5b|1b/i.test(f) && notBig(f)) ||
    bySize[bySize.length - 1];
  if (tier === 'deep') return big || cfg.modelFile;
  return small || cfg.modelFile;
}

/**
 * 把 LLM 的工具调用轮次执行到底（不依赖模型端 agent 循环，由服务端托管）
 */
async function runAgentTurn({ connectionId, history, userMessage, pendingConfirm = null, progress = null }) {
  const cfg = configStore.load();
  const conn = cfg.connections.find((c) => c.id === connectionId);
  if (!conn) throw new Error('数据库连接不存在或已被删除');

  const mode = conn.mode || 'readonly';
  const driver = dbRegistry.get(conn.type);
  const setPhase = (phase) => { if (progress) progress.phase = phase; };

  // ---------- 复杂度路由 ----------
  const tier = assessComplexity(userMessage || (pendingConfirm ? '继续' : ''));
  const routedModelFile = cfg.llm.provider === 'llamaserver' ? pickModelFile(cfg.llm, tier) : cfg.llm.modelFile;
  const llmCfg = { ...cfg.llm, modelFile: routedModelFile };

  // ---------- Schema 前置注入（服务端直取，不经过 LLM） ----------
  let schemaCompact = null;
  try {
    const schema = await driver.getSchema(conn);
    schemaCompact = {
      tables: schema.tables.map((t) => ({
        name: t.name,
        type: t.type,
        columns: t.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk || undefined })),
      })),
    };
  } catch (e) {
    schemaCompact = { error: String(e.message || e) };
  }

  // ---------- 会话消息组装 ----------
  const connInfo = [
    `【当前数据库连接】类型: ${conn.type} | 名称: ${conn.name} | 权限模式: ${mode === 'readonly' ? '只读（仅允许查询）' : '读写（允许写操作）'} | ${describeTarget(conn)}`,
    `【数据库表结构】${JSON.stringify(schemaCompact)}`,
  ].join('\n');
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT + (tier === 'deep' ? DEEP_SUFFIX : '') },
    { role: 'system', content: connInfo },
    ...history,
  ];
  if (userMessage) messages.push({ role: 'user', content: userMessage });

  const trace = []; // 给前端的执行轨迹
  const steps = [];
  trace.push({ type: 'info', title: 'Schema 前置注入', payload: `${(schemaCompact.tables || []).length || 0} 张表（跳过 get_schema 轮次）· 模型路由: ${tier === 'deep' ? '7B 深度分析' : '3B 快速'}` });

  // ---------- 处理待确认的写操作 ----------
  if (pendingConfirm) {
    const decision = pendingConfirm.decision; // 'approve' | 'reject'
    const sql = pendingConfirm.sql;
    const { allowed, kind } = guard.check(sql, mode, { confirmWrites: false });
    if (decision === 'approve' && allowed) {
      trace.push({ type: 'sql', title: '用户已确认，执行写操作', sql });
      let result;
      try {
        result = await driver.execute(conn, sql, mode === 'readonly');
        trace.push({ type: 'result', title: '执行成功', payload: summarizeResult(result) });
        const ack = `用户已批准并成功执行了 SQL：\n\`\`\`sql\n${sql}\n\`\`\`\n受影响行数：${result.rowCount ?? 0}。请向用户简要确认结果。`;
        messages.push({ role: 'user', content: `[系统] ${ack}` });
      } catch (e) {
        trace.push({ type: 'error', title: '执行失败', payload: String(e.message || e) });
        messages.push({ role: 'user', content: `[系统] 用户批准的 SQL 执行失败：${e.message}` });
      }
    } else {
      trace.push({ type: 'info', title: '用户拒绝', payload: `已放弃执行：${sql.slice(0, 120)}` });
      messages.push({ role: 'user', content: '[系统] 用户拒绝了这次写操作，请告知用户操作已取消，并询问是否调整方案。' });
    }
    steps.push({ kind: 'confirm', decision, sql });
  }

  // ---------- Agent 主循环 ----------
  const maxSteps = cfg.llm.maxSteps || 8;
  let step = 0;
  let finalText = null;
  const executedWrites = []; // 本轮已确认执行的写 SQL（供前端复盘展示）

  while (step < maxSteps) {
    step++;
    if (progress) { progress.text = ''; }
    setPhase('thinking');
    // schema 工具仅在小模型可能坚持要用时提供兜底
    const tools = tier === 'deep' ? TOOLS : [...TOOLS, SCHEMA_TOOL];
    const reply = await llm.chat(llmCfg, messages, { tools, progress });
    steps.push({ kind: 'llm', step, toolCalls: reply.toolCalls?.map((t) => t.name) || [] });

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
        if (call.name === 'get_schema') {
          // schema 已前置注入：直接返回缓存，不重新查询
          trace.push({ type: 'info', title: 'Schema 已前置注入（缓存返回）', payload: '无需重复获取' });
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(schemaCompact) });
        } else if (call.name === 'run_sql') {
          let args = {};
          try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : (call.arguments || {}); } catch { /* ignore */ }
          const sql = String(args.sql || '');
          const reason = String(args.reason || '');

          const verdict = guard.check(sql, mode, { confirmWrites: cfg.security.confirmWrites });
          if (!verdict.allowed) {
            trace.push({ type: 'blocked', title: '权限守卫拦截', payload: { sql, reason: verdict.reason } });
            messages.push({ role: 'tool', tool_call_id: call.id, content: `[守卫拦截] ${verdict.reason}。请调整 SQL 或告知用户权限不足。` });
            continue;
          }

          if (verdict.needsConfirm) {
            trace.push({ type: 'confirm', title: '等待用户确认', payload: { sql, reason, verbs: verdict.verbs } });
            return {
              status: 'needs_confirmation',
              sql,
              reason,
              verbs: verdict.verbs,
              trace,
              messages,
              history: buildHistory(messages, history),
            };
          }

          trace.push({ type: 'sql', title: '执行 SQL', sql, reason });
          setPhase('run_sql');
          try {
            const result = await driver.execute(conn, sql, mode === 'readonly');
            const summary = summarizeResult(result);
            trace.push({ type: 'result', title: '执行成功', payload: summary });
            if (verdict.kind !== 'query') executedWrites.push(sql);
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(summary) });
          } catch (e) {
            trace.push({ type: 'error', title: '执行失败', payload: String(e.message || e) });
            messages.push({ role: 'tool', tool_call_id: call.id, content: `[SQL 错误] ${e.message}。请修正后重试或向用户说明。` });
          }
        } else {
          messages.push({ role: 'tool', tool_call_id: call.id, content: `未知工具: ${call.name}` });
        }
      }
      continue;
    }

    // 没有工具调用 → 最终回答
    finalText = reply.content;
    break;
  }

  if (finalText === null) {
    finalText = '（达到单次任务最大步数限制，已停止。可以让我继续，或把需求拆小一些。）';
  }

  return {
    status: 'done',
    answer: finalText,
    trace,
    executedWrites,
    history: buildHistory(messages, history),
    meta: { tier, modelFile: path3basename(routedModelFile) },
  };
}

function path3basename(p) {
  return String(p || '').split(/[\\/]/).pop();
}

function describeTarget(conn) {
  switch (conn.type) {
    case 'sqlite': return `文件: ${conn.database}`;
    case 'mysql': case 'postgresql': case 'mssql': return `${conn.host}:${conn.port || ''} 库: ${conn.database || '(未指定)'} 用户: ${conn.user}`;
    default: return '';
  }
}

function summarizeResult(result) {
  const previewRows = (result.rows || []).slice(0, 20);
  return {
    rowCount: result.rowCount,
    changes: result.changes,
    fields: result.fields,
    rowsPreview: previewRows,
    truncated: (result.rows || []).length > 20,
  };
}

/** 压缩历史：保留 user/assistant 文本与结论，去掉中间工具消息（避免上下文膨胀） */
function buildHistory(messages, prevHistory) {
  const out = [...prevHistory];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !m.content.startsWith('[系统]') && m.content.trim());
  const finalAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && !m.tool_calls && m.content);
  if (lastUser && finalAssistant && out[out.length - 1]?.content !== finalAssistant.content) {
    out.push({ role: 'user', content: lastUser.content });
    out.push({ role: 'assistant', content: finalAssistant.content });
  }
  return out.slice(-20); // 最多保留 20 条
}

module.exports = { runAgentTurn, TOOLS, assessComplexity };
