/**
 * Provider 生命周期管理（拓扑 A 的中枢）。
 *
 * 每个数据源 = 一份持久化配置 + 一个运行时：
 *   builtin → 进程内 Provider 实例（inproc）
 *   stdio   → 子进程（Provider Protocol over stdio）
 *   http    → 远程 Provider 服务
 *   mcp     → MCP 兼容适配器（stdio 或 http）
 *
 * 对上层只暴露 facade（schema/execute/explain/tools），不认识具体传输方式。
 */
const configStore = require('../infra/config');
const builtins = require('../../providers');
const inproc = require('../transport/inproc');
const stdio = require('../transport/stdio');
const httpTransport = require('../transport/http');
const mcpAdapter = require('../transport/mcp-adapter');
const guardPipeline = require('./guard-pipeline');
const { registry } = require('./tool-registry');
const confirmStore = require('../core/confirm');
const audit = require('../infra/audit');

const DEFAULT_CAPS = {
  schema: true,
  execute: true,
  explain: false,
  transaction: false,
  modes: ['readonly'],
  maxRows: 200,
  timeoutMs: 30000,
};

class ProviderManager {
  constructor() {
    this.runtime = new Map();
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of this.listeners) {
      try { fn(event); } catch { /* ignore */ }
    }
  }

  // ---------- 启动 ----------
  async init() {
    const cfg = configStore.load();
    this.runtime.clear();
    registry.providers.clear();
    const results = await Promise.all(cfg.providers.map((p) => this.attach(p, { persist: false })));
    return results;
  }

  async attach(def, { persist = false, register = true } = {}) {
    const security = configStore.load().security;
    const entry = {
      config: def,
      status: 'connecting',
      error: null,
      provider: null,
      binding: null,
      hello: null,
      facade: null,
      startedAt: new Date().toISOString(),
    };
    this.runtime.set(def.id, entry);

    const options = {
      maxRows: Number(def.options?.maxRows || security.maxRows || 200),
      timeoutMs: Number(def.options?.timeoutMs || security.timeoutMs || 30000),
      requireConfirm: def.options?.requireConfirm !== false,
    };
    // 令牌校验器由宿主注入：providers/ 不再反向依赖 ai-agent-core/
    const confirm = confirmStore;

    try {
      if (def.kind === 'builtin') {
        const type = def.type || def.config?.type;
        const provider = builtins.create(type, {
          id: def.id,
          name: def.name,
          connection: def.config || {},
          mode: def.mode,
          options,
          guard: def.guard || {},
          confirm,
        });
        const binding = inproc.connect(provider, {
          onNotify: (evt) => this.emit({ ...evt, providerId: def.id, providerName: def.name }),
        });
        entry.provider = provider;
        entry.binding = binding;
        entry.hello = provider.hello();
        entry.status = 'online';
      } else if (def.kind === 'stdio') {
        const binding = stdio.connect({
          cmd: def.config.cmd,
          args: def.config.args || [],
          cwd: def.config.cwd,
          env: def.config.env,
          timeoutMs: options.timeoutMs,
        });
        entry.binding = binding;
        entry.hello = await binding.request('provider.hello', {});
        entry.status = 'online';
      } else if (def.kind === 'http') {
        const binding = httpTransport.connect({
          url: def.config.url,
          headers: def.config.headers || {},
          timeoutMs: options.timeoutMs,
        });
        entry.binding = binding;
        entry.hello = await binding.request('provider.hello', {});
        entry.status = 'online';
      } else if (def.kind === 'mcp') {
        const mcp = await mcpAdapter.connect({
          id: def.id,
          name: def.name,
          transport: def.config.transport || 'stdio',
          cmd: def.config.cmd,
          args: def.config.args || [],
          cwd: def.config.cwd,
          env: def.config.env,
          url: def.config.url,
          headers: def.config.headers || {},
          dialect: def.dialect,
          tool: def.config.tool,
          sqlParam: def.config.sqlParam,
          extraArgs: def.config.extraArgs,
          mode: def.mode,
          timeoutMs: options.timeoutMs,
          maxRows: options.maxRows,
        });
        entry.binding = {
          kind: 'mcp',
          request: (method, params) => mcp.request(method, params),
          close: () => mcp.close(),
        };
        entry.hello = await mcp.hello();
        entry.mcp = mcp;
        entry.status = 'online';
      } else {
        throw new Error(`未知的数据源接入方式: ${def.kind}`);
      }
    } catch (e) {
      entry.status = 'error';
      entry.error = String(e.message || e);
    }

    entry.facade = this.buildFacade(def, entry, options);
    // 探针连接（/providers/test）只验证参数，不进入工具注册表也不广播事件
    if (register) {
      registry.registerProvider(
        {
          id: def.id,
          name: def.name,
          dialect: entry.facade.dialect,
          mode: def.mode,
          capabilities: entry.facade.capabilities,
          transport: def.transport || def.kind,
        },
        entry.facade.tools(),
      );
      this.emit({ event: entry.status === 'online' ? 'provider_online' : 'provider_error', providerId: def.id, providerName: def.name, error: entry.error });
    }

    if (persist) await this.persist();
    return entry;
  }

  buildFacade(def, entry, options) {
    const hello = entry.hello || {};
    const capabilities = { ...DEFAULT_CAPS, ...(hello.capabilities || {}), maxRows: options.maxRows, timeoutMs: options.timeoutMs };
    const dialect = hello.dialect || def.dialect || def.type || 'unknown';
    const binding = entry.binding;
    const online = entry.status === 'online';

    return {
      id: def.id,
      name: def.name,
      dialect,
      mode: def.mode,
      kind: def.kind,
      transport: def.transport || def.kind,
      status: online ? 'online' : 'offline',
      error: entry.error,
      capabilities,
      guardHooks: entry.provider?.guardHooks || [],
      tools: () => hello.tools || entry.provider?.toolDefs() || [],
      schema: async (opts = {}) => {
        if (!binding) throw new Error(entry.error || '数据源未连接');
        if (entry.provider) return entry.provider.schema(opts);
        return binding.request('db.schema', opts);
      },
      execute: async (params) => {
        if (!binding) throw new Error(entry.error || '数据源未连接');
        const started = Date.now();
        const auditBase = {
          actor: params.actor || 'agent',
          providerId: def.id,
          providerName: def.name,
          mode: def.mode,
          params,
          started,
        };
        try {
          const result = entry.provider
            ? await entry.provider.execute(params)
            : await binding.request('db.execute', params);
          audit.recordExecution({ ...auditBase, result });
          return result;
        } catch (e) {
          audit.recordExecution({ ...auditBase, error: e });
          throw e;
        }
      },
      explain: async (sql) => {
        if (!binding) throw new Error(entry.error || '数据源未连接');
        if (entry.provider) return entry.provider.explain({ sql });
        return binding.request('db.explain', { sql });
      },
      test: async () => {
        if (entry.provider) return entry.provider.test();
        if (!binding) return { ok: false, error: entry.error || '数据源未连接' };
        try { return await binding.request('db.test', {}); } catch (e) { return { ok: false, error: String(e.message || e) }; }
      },
      invalidate: () => entry.provider?.invalidateSchema('api'),
    };
  }

  // ---------- 查询 ----------
  list() {
    return [...this.runtime.values()].map((entry) => this.meta(entry));
  }

  meta(entry) {
    const facade = entry.facade;
    return {
      id: entry.config.id,
      name: entry.config.name,
      kind: entry.config.kind,
      type: entry.config.type || null,
      transport: entry.config.transport || entry.config.kind,
      dialect: facade?.dialect || entry.config.dialect,
      mode: entry.config.mode,
      status: facade?.status || entry.status,
      error: entry.error,
      capabilities: facade?.capabilities || DEFAULT_CAPS,
      tools: (facade?.tools?.() || []).map((t) => t.name),
      config: configStore.sanitizeProvider(entry.config).config,
      guard: entry.config.guard || {},
      startedAt: entry.startedAt,
      stats: entry.provider?.stats || null,
    };
  }

  get(id) {
    return this.runtime.get(id) || null;
  }

  getFacade(id) {
    return this.runtime.get(id)?.facade || null;
  }

  facades(ids) {
    const all = [...this.runtime.values()].map((e) => e.facade).filter((f) => f && f.status === 'online');
    if (!ids || !ids.length) return all;
    const set = new Set(ids);
    return all.filter((f) => set.has(f.id));
  }

  // ---------- 写入配置 ----------
  async persist() {
    const defs = [...this.runtime.values()].map((e) => e.config);
    configStore.update((cfg) => { cfg.providers = defs; });
  }

  async add(payload) {
    const cfg = configStore.load();
    const def = this.normalizeNew(payload);
    if (cfg.providers.some((p) => p.id === def.id)) def.id = configStore.newId();
    configStore.update((c) => { c.providers.push(def); });
    const entry = await this.attach(def, { persist: false });
    if (entry.status !== 'online') {
      // 保留配置（便于用户修正），但把错误返回给调用方
      const err = new Error(entry.error || '数据源连接失败');
      err.providerId = def.id;
      throw err;
    }
    return this.meta(entry);
  }

  normalizeNew(payload = {}) {
    const kind = ['builtin', 'stdio', 'http', 'mcp'].includes(payload.kind) ? payload.kind : 'builtin';
    const type = kind === 'builtin' ? (payload.type || payload.config?.type || 'sqlite') : payload.type || null;
    const dialect = payload.dialect || (type ? (type === 'postgresql' ? 'postgres' : type) : 'unknown');
    return {
      id: payload.id || configStore.newId(),
      name: String(payload.name || (type ? builtins.TYPES.find((t) => t.id === type)?.label : '') || '数据源').slice(0, 60),
      kind,
      type,
      transport: kind === 'builtin' ? 'inproc' : kind,
      dialect,
      mode: payload.mode === 'readwrite' ? 'readwrite' : 'readonly',
      config: payload.config || {},
      options: payload.options || {},
      guard: payload.guard || {},
      createdAt: new Date().toISOString(),
    };
  }

  async update(id, patch = {}) {
    const entry = this.runtime.get(id);
    if (!entry) throw new Error('数据源不存在');
    const merged = configStore.mergeProviderPatch(entry.config, patch);
    configStore.update((cfg) => {
      const idx = cfg.providers.findIndex((p) => p.id === id);
      if (idx >= 0) cfg.providers[idx] = merged;
    });
    await this.detach(id);
    const next = await this.attach(merged, { persist: false });
    if (next.status !== 'online') throw new Error(next.error || '数据源重连失败');
    return this.meta(next);
  }

  async detach(id) {
    const entry = this.runtime.get(id);
    if (!entry) return;
    try { entry.provider?.notify('conn_lost', { reason: 'removed' }); } catch { /* ignore */ }
    try { await entry.binding?.close?.(); } catch { /* ignore */ }
    registry.unregisterProvider(id);
    guardPipeline.pipeline.removeProviderHooks(id);
    this.runtime.delete(id);
  }

  async remove(id) {
    if (!this.runtime.has(id)) return false;
    await this.detach(id);
    configStore.update((cfg) => { cfg.providers = cfg.providers.filter((p) => p.id !== id); });
    this.emit({ event: 'provider_removed', providerId: id });
    return true;
  }

  /** 测试一份尚未保存的配置 */
  async testPayload(payload = {}) {
    const security = configStore.load().security;
    const kind = payload.kind || 'builtin';
    try {
      if (kind === 'builtin') {
        const type = payload.type || 'sqlite';
        const provider = builtins.create(type, {
          id: 'test',
          name: '测试',
          connection: payload.config || {},
          mode: payload.mode || 'readonly',
          options: { maxRows: security.maxRows, timeoutMs: security.timeoutMs },
          confirm: confirmStore,
        });
        const result = await provider.test();
        if (result.ok) {
          const schema = await provider.refreshSchema().catch(() => null);
          return { ...result, info: { ...(result.info || {}), tables: schema?.tables?.length ?? null } };
        }
        return result;
      }
      const probe = await this.attach({
        id: `probe_${Date.now()}`,
        name: '测试',
        kind,
        type: payload.type,
        dialect: payload.dialect,
        mode: payload.mode || 'readonly',
        config: payload.config || {},
        options: payload.options || {},
      }, { persist: false, register: false });
      const result = entryResult(probe);
      await this.detach(probe.config.id);
      return result;
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }

  // ---------- 执行 ----------
  async execute(id, params = {}) {
    const facade = this.getFacade(id);
    if (!facade) throw new Error('数据源不存在');
    if (facade.status !== 'online') throw new Error(facade.error || '数据源离线');
    return facade.execute(params);
  }
}

function entryResult(entry) {
  if (entry.status !== 'online') return { ok: false, error: entry.error || '连接失败' };
  return { ok: true, info: { dialect: entry.facade?.dialect, tools: entry.facade?.tools?.().length || 0 } };
}

const manager = new ProviderManager();

module.exports = { ProviderManager, manager };
