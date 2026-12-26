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
    this.hostRequestHandlers = new Map(); // providerId -> async (method, params, entry) => result
    this.onHostConfirm = null; // 可选宿主确认钩子：async ({providerId, requestId, ...params}) => { decision, ... }
    this.reverseRequests = new Map(); // `${providerId}:${requestId}` -> pending reverse request
  }

  /** 注册某数据源允许处理的双向请求方法（显式白名单；不在白名单的方法一律回 UNKNOWN_METHOD） */
  registerHostRequestHandler(providerId, handlerFn) {
    if (typeof handlerFn !== 'function') throw new Error('hostRequestHandler 必须是函数');
    this.hostRequestHandlers.set(providerId, handlerFn);
  }

  /**
   * 处理 Provider 子进程发来的反向请求（Provider → Host）。
   * 默认内建支持（无需注册 handler 也可用）：
   *   - host.ping：{ method, params, providerId } → { pong: true, ts }
   *   - host.listProviders：返回本宿主已挂载的数据源摘要（id/name/dialect/mode/status，不含凭据）
   *   - host.confirm：挂起等待 UI/调用方经 replyReverseRequest 回复（支持超时与 onHostConfirm 自动决策钩子）
   *   - host.ui：把 UI 消息（toast/notification）通过事件总线广播并立即回 { delivered: true }
   * 其余方法先查该 provider 注册的 hostRequestHandler；未注册回 { code: 'UNKNOWN_METHOD' } 错误帧。
   */
  async handleReverseRequest(providerId, method, params = {}) {
    if (method === 'host.ping') {
      return { pong: true, ts: Date.now(), providerId };
    }
    if (method === 'host.listProviders') {
      return {
        providers: this.list().map((p) => ({ id: p.id, name: p.name, dialect: p.dialect, mode: p.mode, status: p.status })),
      };
    }
    if (method === 'host.ui') {
      const payload = { type: 'provider_ui', providerId, title: String(params.title || ''), message: String(params.message || '').slice(0, 2000), level: params.level || 'info' };
      this.emit({ event: 'provider_ui', ...payload });
      return { delivered: true };
    }
    if (method === 'host.confirm') {
      const requestId = `hr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const timeoutMs = Math.max(100, Math.min(Number(params.timeoutMs) || 60000, 300000));
      if (typeof this.onHostConfirm === 'function') {
        try {
          const decision = await this.onHostConfirm({ requestId, providerId, ...params });
          if (decision && typeof decision === 'object') return { approved: Boolean(decision.approved ?? decision.decision === 'approve'), ...decision };
          return { approved: Boolean(decision) };
        } catch (e) {
          return { approved: false, reason: String(e.message || e) };
        }
      }
      return new Promise((resolve) => {
        const entry = { requestId, providerId, kind: 'confirm', params, at: new Date().toISOString(), status: 'pending' };
        const timer = setTimeout(() => {
          this.reverseRequests.delete(`${providerId}:${requestId}`);
          this.emit({ event: 'host_request_timeout', providerId, requestId });
          resolve({ approved: false, reason: '反向确认请求超时，已按安全默认拒绝', timeout: true });
        }, timeoutMs);
        this.reverseRequests.set(`${providerId}:${requestId}`, { entry, timer, resolve });
        this.emit({ event: 'host_request', kind: 'confirm', providerId, requestId, title: params.title || '', message: params.message || '', risk: params.risk || 'medium' });
      });
    }
    const fn = this.hostRequestHandlers.get(providerId);
    if (fn) return fn(method, params);
    const err = new Error(`Host 未处理该数据源请求: ${method}`);
    err.code = 'UNKNOWN_METHOD';
    throw err;
  }

  /** 外部（HTTP / 前端 / 测试）回复挂起的 host.confirm 反向请求 */
  replyReverseRequest(providerId, requestId, { approved = false, reason = '' } = {}) {
    const key = `${providerId}:${requestId}`;
    const pending = this.reverseRequests.get(key);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.reverseRequests.delete(key);
    pending.entry.status = approved ? 'approved' : 'rejected';
    pending.resolve({ approved: Boolean(approved), reason: String(reason || '') });
    return true;
  }

  listReverseRequests(providerId = null) {
    return [...this.reverseRequests.values()]
      .map((v) => v.entry)
      .filter((e) => !providerId || e.providerId === providerId);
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
        assertSupportedProtocol(entry.hello);
        entry.status = 'online';
      } else if (def.kind === 'stdio') {
        const binding = stdio.connect({
          cmd: def.config.cmd,
          args: def.config.args || [],
          cwd: def.config.cwd,
          env: def.config.env,
          timeoutMs: options.timeoutMs,
          shell: def.config.shell === true, // 默认 false，防命令注入；仅显式开启才走 shell
          onNotify: (evt) => this.handleProviderEvent(entry, def, evt),
          onRequest: (method, params) => this.handleReverseRequest(def.id, method, params),
        });
        entry.binding = binding;
        entry.hello = await binding.request('provider.hello', {});
        assertSupportedProtocol(entry.hello);
        entry.status = 'online';
      } else if (def.kind === 'http') {
        const binding = httpTransport.connect({
          url: def.config.url,
          headers: def.config.headers || {},
          timeoutMs: options.timeoutMs,
        });
        entry.binding = binding;
        entry.hello = await binding.request('provider.hello', {});
        assertSupportedProtocol(entry.hello);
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
        assertSupportedProtocol(entry.hello);
        entry.status = 'online';
      } else {
        throw new Error(`未知的数据源接入方式: ${def.kind}`);
      }
    } catch (e) {
      entry.status = 'error';
      entry.error = String(e.message || e);
      try { await entry.binding?.close?.(); } catch { /* 握手失败时尽力回收子进程/连接 */ }
      entry.binding = null;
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

  /** 远端主动通知 / 子进程退出事件统一入口：驱动缓存失效、状态迁移与宿主 SSE 广播。 */
  handleProviderEvent(entry, def, evt = {}) {
    const event = evt.event || evt.type || 'provider_event';
    if (event === 'schema_changed' || event === 'conn_lost') {
      // 本地缓存（如有）失效；facade 远端缓存失效交由下次 schema 读取重拉
      entry.schemaCache = null;
    }
    if (evt.providerExit || (event === 'conn_lost' && evt.code !== undefined && entry.status === 'online')) {
      entry.status = 'offline';
      entry.error = evt.error ? `Provider 进程断开：${evt.error}` : 'Provider 子进程已退出';
      this.emit({ event: 'conn_lost', providerId: def.id, providerName: def.name, error: entry.error });
      return;
    }
    this.emit({ ...evt, event, providerId: def.id, providerName: def.name });
  }

  buildFacade(def, entry, options) {
    const hello = entry.hello || {};
    const capabilities = { ...DEFAULT_CAPS, ...(hello.capabilities || {}), maxRows: options.maxRows, timeoutMs: options.timeoutMs };
    const dialect = hello.dialect || def.dialect || def.type || 'unknown';
    const isOnline = () => entry.status === 'online' && Boolean(entry.binding);

    return {
      id: def.id,
      name: def.name,
      dialect,
      mode: def.mode,
      kind: def.kind,
      transport: def.transport || def.kind,
      get status() { return isOnline() ? 'online' : 'offline'; },
      get error() { return entry.error; },
      capabilities,
      guardHooks: entry.provider?.guardHooks || [],
      tools: () => hello.tools || entry.provider?.toolDefs() || [],
      schema: async (opts = {}) => {
        const binding = entry.binding;
        if (!isOnline() || !binding) throw new Error(entry.error || '数据源未连接');
        const res = entry.provider ? await entry.provider.schema(opts) : await binding.request('db.schema', opts);
        if (!res || (!res.notModified && !Array.isArray(res.tables))) {
          throw new Error(`Provider 返回的 schema 缺少有效的 tables 数组（${def.id}）`);
        }
        return res;
      },
      execute: async (params) => {
        const binding = entry.binding;
        if (!isOnline() || !binding) throw new Error(entry.error || '数据源未连接');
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
          let result;
          if (entry.provider) {
            result = await entry.provider.execute(params);
          } else {
            // checkedHooks 是本地函数引用，不发给远端进程
            const { checkedHooks: _localOnly, ...wireParams } = params;
            result = await binding.request('db.execute', wireParams);
            // 不信任远端自报 maxRows（Envoy 原则：注解不等于对端已执行），宿主侧二次截断保护内存与上下文
            if (result && Array.isArray(result.rows) && result.rows.length > options.maxRows) {
              result = { ...result, rows: result.rows.slice(0, options.maxRows), rowCount: result.rowCount ?? result.rows.length, truncated: true, maxRows: options.maxRows };
            }
          }
          audit.recordExecution({ ...auditBase, result });
          return result;
        } catch (e) {
          audit.recordExecution({ ...auditBase, error: e });
          throw e;
        }
      },
      explain: async (sql) => {
        const binding = entry.binding;
        if (!isOnline() || !binding) throw new Error(entry.error || '数据源未连接');
        if (entry.provider) return entry.provider.explain({ sql });
        return binding.request('db.explain', { sql });
      },
      test: async () => {
        if (entry.provider) return entry.provider.test();
        const binding = entry.binding;
        if (!isOnline() || !binding) return { ok: false, error: entry.error || '数据源未连接' };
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

/** 严格版本握手：只接受 Provider Protocol 2.x（如 "2.0"），主版本不符或缺失一律拒绝挂载。 */
function assertSupportedProtocol(hello) {
  const raw = hello?.protocol;
  const m = typeof raw === 'string' ? raw.match(/^(\d+)\.(\d+)$/) : null;
  if (!m || Number(m[1]) !== 2) {
    const err = new Error(`Provider 协议版本不兼容：期望 2.x（收到 ${raw === undefined ? '缺失' : JSON.stringify(raw)}）`);
    err.code = 'PROTOCOL_VERSION_MISMATCH';
    throw err;
  }
  return true;
}

const manager = new ProviderManager();

module.exports = { ProviderManager, manager, assertSupportedProtocol };
