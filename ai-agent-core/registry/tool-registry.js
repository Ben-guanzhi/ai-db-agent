/**
 * 动态工具注册表（Tool Registry）
 *
 * 工具集 = 内置工具 ∪ Provider 工具 ∪ MCP 工具。
 * Provider 工具按「数据源前缀」命名（run_sql__demo_db），因此：
 *  - 多数据源时模型能明确选择在哪个库上执行；
 *  - 接入一个新 Provider，Agent 能力自动伸缩，无需改代码；
 *  - 断开 Provider，对应工具立即消失。
 */
const crypto = require('node:crypto');

const BUILTIN_TOOLS = [
  {
    name: 'list_providers',
    description: '列出当前会话已接入的数据源及其方言、权限模式、可用工具。仅在需要确认可用数据源时使用。',
    parameters: { type: 'object', properties: {}, required: [] },
    when_to_use: '用户询问有哪些数据库可用，或任务需要跨数据源协作时。',
    kind: 'meta',
  },
  {
    name: 'run_subagent',
    description:
      '启动一个独立上下文的只读子代理去执行复杂的跨库/多表探索子任务（例如对比多库数据、排查复杂表关联）。子代理拥有独立对话上下文与强制只读权限，不会污染当前会话记忆，也不会执行任何写操作；只返回最终摘要与关键发现。简单单表查询请直接用 run_sql。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子代理的明确分析子任务描述与期望输出' },
        providerIds: {
          type: 'array',
          items: { type: 'string' },
          description: '子代理可访问的数据源 id 列表；留空表示全部已连接数据源',
        },
        maxSteps: { type: 'number', description: '子代理最大工具调用轮数（默认 8，上限 15）' },
      },
      required: ['task'],
    },
    when_to_use: '复杂跨库对比或大量探索性子任务，且不希望子任务中间步骤占用主对话上下文时。',
    kind: 'subagent',
  },
];

const TOOL_NAME_MAX = 64; // function name 长度上限（OpenAI 兼容接口约定 64）
const SUFFIX_PREFIX_MAX = 16; // 不可读 id 保留的可读前缀长度（不含指纹）
const SUFFIX_HASH_LEN = 6;
// 已经是「干净短标识」的 id（demo_db、proto_rw、probe_1732345678）：后缀原样沿用
const READABLE_ID_RE = /^[a-z][a-z0-9_]{0,15}$/;

/** id 的稳定指纹，同一 id 永远得到同一后缀 */
function idHash(id) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, SUFFIX_HASH_LEN);
}

/** 按分隔符边界截断，避免出现 demo_db_ 这种尾随下划线 */
function trimAtBoundary(slug, max) {
  if (slug.length <= max) return slug;
  const cut = slug.slice(0, max);
  const at = cut.lastIndexOf('_');
  return at > 0 ? cut.slice(0, at) : cut;
}

/**
 * providerId → 工具名后缀。
 * - 干净短标识直接沿用（demo-db / demo_db → demo_db），既有工具名不变；
 * - UUID、长名称、含特殊字符 → 可读前缀 + 6 位指纹，如 71cf48a2-… → 71cf48a2_9b47_1844cd。
 * 不做「截断到若干字符」：指纹来自原始 id，不同 id 不会共用一个后缀，也不会留下尾随下划线。
 */
function slugify(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'ds';
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (READABLE_ID_RE.test(slug)) return slug;
  // 全特殊字符归一化后为空：回退 ds，避免拼出 "_指纹"
  const prefix = trimAtBoundary(slug, SUFFIX_PREFIX_MAX) || 'ds';
  return `${prefix}_${idHash(raw)}`;
}

/** 后缀已就绪时拼名字；长度不够只截 base，绝不截后缀 */
function joinName(base, suffix) {
  const tail = `__${suffix}`;
  return `${String(base || 'tool').slice(0, Math.max(1, TOOL_NAME_MAX - tail.length))}${tail}`;
}

function toolName(base, providerId) {
  return joinName(base, slugify(providerId));
}

/**
 * 为一批 facade 分配后缀。归一化后撞车的可读 id（demo-db 与 demo_db）双方都补指纹：
 * 结果与本轮数据源顺序无关，也避免同名工具在 handlers 里互相覆盖、导致某个库永远不可达。
 * @returns {Map<string, string>} providerId -> suffix
 */
function suffixMap(facades = []) {
  const count = new Map();
  for (const f of facades) count.set(slugify(f.id), (count.get(slugify(f.id)) || 0) + 1);
  const out = new Map();
  for (const f of facades) {
    const suffix = slugify(f.id);
    out.set(f.id, count.get(suffix) > 1 ? `${suffix}_${idHash(f.id)}` : suffix);
  }
  return out;
}

class ToolRegistry {
  constructor() {
    this.builtins = [...BUILTIN_TOOLS];
    this.providers = new Map(); // providerId -> { meta, tools: [] }
  }

  registerBuiltin(def) {
    if (!this.builtins.some((b) => b.name === def.name)) this.builtins.push(def);
  }

  /** 注册/更新一个 Provider 的工具（hello 协商得到的相对工具定义） */
  registerProvider(meta, tools = []) {
    this.providers.set(meta.id, {
      meta: {
        id: meta.id,
        name: meta.name,
        dialect: meta.dialect,
        mode: meta.mode,
        capabilities: meta.capabilities || {},
        transport: meta.transport || 'inproc',
      },
      tools: tools.map((t) => ({ ...t })),
    });
  }

  unregisterProvider(providerId) {
    this.providers.delete(providerId);
  }

  /**
   * 为给定 Provider facade 列表构建本轮工具集。
   * @param {Array} facades
   * @returns {{ tools: Array, handlers: Map, flat: Array }}
   */
  buildFor(facades = [], opts = {}) {
    const tools = [];
    const handlers = new Map();
    const flat = [];
    const suffixes = suffixMap(facades);

    for (const facade of facades) {
      const defs = typeof facade.tools === 'function' ? facade.tools() : (facade.tools || []);
      for (const def of defs) {
        const name = joinName(def.name, suffixes.get(facade.id));
        const llmDef = {
          type: 'function',
          function: {
            name,
            description: `[${facade.name}] ${def.description || ''}`.trim(),
            parameters: def.parameters || { type: 'object', properties: {}, required: [] },
          },
        };
        tools.push(llmDef);
        handlers.set(name, () => {
          const provider = facades.find((f) => f.id === facade.id);
          if (!provider) throw new Error(`数据源 ${facade.name} 已断开`);
          return {
            provider,
            tool: def,
            base: def.name,
            kind: def.name === 'run_sql' ? 'execute' : def.name === 'get_schema' ? 'schema' : def.name === 'explain_sql' ? 'explain' : 'custom',
          };
        });
        flat.push({
          name,
          base: def.name,
          providerId: facade.id,
          providerName: facade.name,
          dialect: facade.dialect,
          mode: facade.mode,
          description: def.description || '',
          when_to_use: def.when_to_use || '',
          parameters: def.parameters || {},
          kind: def.name === 'run_sql' ? 'execute' : def.name === 'get_schema' ? 'schema' : def.name === 'explain_sql' ? 'explain' : 'custom',
          mcpTool: def.mcpTool || null,
        });
      }
    }

    const excluded = new Set(opts.excludeBuiltinNames || []);
    for (const def of this.builtins) {
      if (excluded.has(def.name)) continue;
      tools.push({
        type: 'function',
        function: { name: def.name, description: def.description, parameters: def.parameters },
      });
      handlers.set(def.name, () => ({ builtin: def, base: def.name, kind: def.kind || 'meta' }));
      flat.push({ ...def, kind: def.kind || 'meta', providerId: null, providerName: 'Agent Core' });
    }

    return { tools, handlers, flat };
  }

  snapshot() {
    const providers = [...this.providers.values()].map((p) => ({
      ...p.meta,
      tools: p.tools.map((t) => ({ name: t.name, description: t.description })),
    }));
    return {
      builtins: this.builtins.map((b) => ({ name: b.name, description: b.description })),
      providers,
    };
  }
}

const registry = new ToolRegistry();

module.exports = { ToolRegistry, registry, toolName, slugify, suffixMap, BUILTIN_TOOLS };
