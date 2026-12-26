/**
 * Provider Protocol 基类（providers/_kit）
 *
 * 一个 Provider 就是一个数据库能力方：内置驱动、外部客户端进程、MCP Server
 * 都通过同一套消息契约与 Agent 交互：
 *   provider.hello → 能力协商
 *   db.schema      → 表结构（带版本，支持 304 语义）
 *   db.execute     → 执行 SQL（写操作带确认令牌）
 *   db.explain     → EXPLAIN 预检
 *   notify         → schema_changed / conn_lost / mode_changed 事件
 *
 * 守卫钩子（guardHooks）让客户端注入自己的领域规则，Agent 侧守卫管语义，
 * Provider 侧守卫管领域 —— 这是纵深防御的第四层。
 *
 * 去重契约：GuardPipeline.providerNode 执行过的钩子函数引用会经
 * params.checkedHooks 传回，execute() 只补跑尚未执行过的钩子（例如直接调用
 * provider.execute 未先过 pipeline 的场景），保证同一钩子每轮执行恰好一次。
 */
const crypto = require('node:crypto');

const PROTOCOL_VERSION = '2.0';

/** 递归排序对象键（数组保序），保证同一份表结构序列化字节稳定。 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((k) => [k, canonicalize(value[k])]),
    );
  }
  return value;
}

class ProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * 带超时与取消信号的包装：
 * 超时不仅 reject TIMEOUT，还触发 AbortController.abort() 通知底层驱动真正取消在跑的 SQL；
 * 若底层抛的是因取消引起的通用驱动错误，统一转为 code=TIMEOUT 且 cancelled=true，供模型与重放区分。
 */
function withTimeout(promise, ms, label = '操作', { onTimeout } = {}) {
  if (!ms || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch { /* 取消尽力而为 */ }
        reject(new ProviderError('TIMEOUT', `${label}超时（${ms}ms）`, { cancelled: true }));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

class BaseProvider {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {string} opts.name
   * @param {string} opts.dialect  sqlite | mysql | postgres | mssql | ...
   * @param {object} opts.driver   实现 testConnection/execute/getSchema/explain?
   * @param {object} opts.connection 连接参数（含密码，绝不出站到前端）
   * @param {'readonly'|'readwrite'} opts.mode
   * @param {number} [opts.maxRows]
   * @param {number} [opts.timeoutMs]
   * @param {boolean} [opts.requireConfirm]
   * @param {{verify:Function, consume:Function}} [opts.confirm]
   *        确认令牌校验器。由宿主注入：内置 Provider 由 Agent Core 提供，
   *        外部客户端可实现自己的令牌策略。不注入时写操作一律拒绝。
   */
  constructor(opts) {
    this.id = opts.id;
    this.name = opts.name;
    this.version = PROTOCOL_VERSION;
    this.dialect = opts.dialect;
    this.driver = opts.driver;
    this.connection = opts.connection || {};
    this.mode = opts.mode === 'readwrite' ? 'readwrite' : 'readonly';
    this.maxRows = Number(opts.maxRows) > 0 ? Number(opts.maxRows) : 200;
    this.timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000;
    this.requireConfirm = opts.requireConfirm !== false;
    this.confirm = opts.confirm || null;
    this.guardHooks = [];
    this.listeners = new Set();
    this.stats = { executions: 0, writes: 0, errors: 0, lastError: null, lastUsedAt: null };
    this.schemaCache = null;
    this.schemaHash = null;
  }

  // ---------- 能力协商 ----------
  capabilities() {
    return {
      schema: true,
      execute: true,
      explain: typeof this.driver.explain === 'function',
      cancel: Boolean(this.driver.cancellable ?? this.driver.supportsCancel),
      transaction: false,
      modes: [this.mode],
      maxRows: this.maxRows,
      timeoutMs: this.timeoutMs,
      guardHooks: this.guardHooks.map((h) => h.hookName || 'custom'),
    };
  }

  /** 相对工具定义（由 Tool Registry 加数据源前缀） */
  toolDefs() {
    const defs = [
      {
        name: 'run_sql',
        description: `在【${this.name}】（方言 ${this.dialect}｜模式 ${this.mode}）执行一条 SQL。只读数据源仅接受查询；写操作会先经过守卫管道与确认令牌校验。系统会自动注入 LIMIT（${this.maxRows} 行）与 ${this.timeoutMs}ms 超时。`,
        parameters: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: '单条 SQL，禁止多语句拼接（结尾分号可省略）。' },
            purpose: { type: 'string', description: '一句话说明意图。写操作必填。' },
          },
          required: ['sql'],
        },
        when_to_use: '完成意图分析并匹配表结构之后。上下文已有表结构时直接写 SQL。',
      },
      {
        name: 'get_schema',
        description: `读取【${this.name}】的表结构（表/视图/列/类型/主键）。该数据源结构通常已由服务端注入，仅在疑似过期或需要单表详情时调用。`,
        parameters: {
          type: 'object',
          properties: {
            table: { type: 'string', description: '可选，仅返回某张表的详情。' },
          },
          required: [],
        },
        when_to_use: '上下文 Schema 未包含所需表，或用户明确说刚改过表结构。',
      },
    ];
    if (typeof this.driver.explain === 'function' || this.dialect === 'sqlite' || this.dialect === 'mysql' || this.dialect === 'postgres') {
      defs.push({
        name: 'explain_sql',
        description: `对【${this.name}】上的一条查询做 EXPLAIN 预检，不返回业务数据。`,
        parameters: {
          type: 'object',
          properties: { sql: { type: 'string', description: '要预检的查询语句。' } },
          required: ['sql'],
        },
        when_to_use: '怀疑查询会全表扫描或执行很慢时。',
      });
    }
    return defs;
  }

  hello() {
    return {
      protocol: PROTOCOL_VERSION,
      id: this.id,
      name: this.name,
      version: this.version,
      dialect: this.dialect,
      capabilities: this.capabilities(),
      tools: this.toolDefs(),
    };
  }

  // ---------- 守卫钩子（Provider 侧领域规则） ----------
  addGuardHook(fn, name) {
    const impl = typeof fn === 'function' ? fn : () => ({ decision: 'allow' });
    const hook = (ctx) => impl(ctx);
    hook.hookName = name || impl.name || `hook_${this.guardHooks.length + 1}`;
    this.guardHooks.push(hook);
    return hook.hookName;
  }

  removeGuardHook(name) {
    this.guardHooks = this.guardHooks.filter((h) => h.hookName !== name);
  }

  // ---------- 事件订阅 ----------
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(event, payload = {}) {
    const message = { method: 'notify', params: { event, providerId: this.id, ...payload, at: new Date().toISOString() } };
    for (const fn of this.listeners) {
      try { fn(message.params); } catch { /* 订阅方异常不影响 Provider */ }
    }
    return message;
  }

  // ---------- schema（带版本与 304） ----------
  async schema({ since, table } = {}) {
    if (!this.schemaCache) await this.refreshSchema();
    if (since && since === this.currentVersion() && !table) {
      return { notModified: true, version: this.currentVersion(), dialect: this.dialect };
    }
    let tables = this.schemaCache.tables;
    if (table) {
      const key = String(table).toLowerCase();
      tables = tables.filter((t) => t.name.toLowerCase() === key);
    }
    return {
      version: this.currentVersion(),
      dialect: this.dialect,
      tables,
      views: tables.filter((t) => t.type === 'view').map((t) => t.name),
      cachedAt: this.schemaCache.cachedAt,
    };
  }

  currentVersion() {
    // 内容哈希版本（对规范排序后的 tables 计算 SHA-256）：进程重启不会归零撞车，
    // 内容未变即返回相同 version，客户端可据此安全使用 304 语义。
    // 缓存已失效、尚未重读时返回 null，不拿旧版本冒充当前结构版本。
    return this.schemaHash;
  }

  async refreshSchema() {
    const started = Date.now();
    try {
      const schema = await withTimeout(this.driver.getSchema(this.connection), this.timeoutMs, '读取表结构');
      if (!schema || !Array.isArray(schema.tables) || schema.tables.some((t) => !t || typeof t.name !== 'string' || !t.name)) {
        throw new Error('驱动返回的 schema.tables 缺失、非数组或含无效表项');
      }
      this.schemaCache = {
        tables: schema.tables.map((t) => ({
          name: t.name,
          type: t.type || 'table',
          columns: Array.isArray(t.columns) ? t.columns : [],
          rowCount: t.rowCount ?? null,
          approxRows: t.approxRows ?? null,
          ddl: t.ddl || undefined,
          foreignKeys: Array.isArray(t.foreignKeys) && t.foreignKeys.length ? t.foreignKeys : undefined,
        })),
        views: Array.isArray(schema.views) ? schema.views : schema.tables.filter((t) => t.type === 'view').map((t) => t.name),
        cachedAt: new Date().toISOString(),
      };
      this.schemaHash = `v${crypto.createHash('sha256').update(JSON.stringify(canonicalize(this.schemaCache.tables))).digest('hex').slice(0, 16)}`;
      this.stats.lastError = null;
      return { ...this.schemaCache, version: this.currentVersion(), tookMs: Date.now() - started };
    } catch (e) {
      this.stats.errors++;
      this.stats.lastError = String(e.message || e);
      this.notify('conn_lost', { error: this.stats.lastError });
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('SCHEMA_FAILED', `读取表结构失败：${e.message || e}`);
    }
  }

  invalidateSchema(reason = 'write') {
    const previousVersion = this.schemaHash;
    this.schemaCache = null;
    this.schemaHash = null;
    this.notify('schema_changed', { previousVersion, reason });
    return null;
  }

  // ---------- 执行 ----------
  async execute(params = {}) {
    const sql = String(params.sql || '').trim();
    if (!sql) throw new ProviderError('EMPTY_SQL', 'SQL 为空');

    // 领域守卫：跳过 GuardPipeline 已经跑过的同一函数引用，补跑其余钩子。
    const alreadyChecked = new Set(Array.isArray(params.checkedHooks) ? params.checkedHooks : []);
    for (const hook of this.guardHooks) {
      if (alreadyChecked.has(hook)) continue;
      let verdict;
      try {
        verdict = await hook({ sql, mode: params.mode || this.mode, providerId: this.id, purpose: params.purpose || '' });
      } catch (e) {
        throw new ProviderError('GUARD_ERROR', `Provider 守卫异常：${e.message || e}`);
      }
      if (verdict && (verdict.decision === 'deny' || verdict.decision === 'confirm')) {
        throw new ProviderError('GUARD_DENIED', verdict.reason || '被数据源侧守卫拦截', { stage: 'provider' });
      }
    }

    const readOnly = this.mode === 'readonly' || params.mode === 'readonly';
    const isQuery = !params.kind || params.kind === 'query' || params.kind === 'session';
    if (readOnly && !isQuery) {
      throw new ProviderError('READONLY', `【${this.name}】为只读模式，禁止执行写操作`);
    }
    if (!isQuery && this.requireConfirm && !params.skipConfirm) {
      const verdict = this.confirm
        ? this.confirm.consume(params.confirmToken, { providerId: this.id, sql })
        : { ok: false, reason: '宿主未注入确认令牌校验器，写操作被拒绝' };
      if (!verdict.ok) {
        throw new ProviderError('CONFIRM_REQUIRED', verdict.reason || '写操作缺少有效的确认令牌', { stage: 'confirm' });
      }
    }

    const started = Date.now();
    this.stats.executions++;
    try {
      const ac = new AbortController();
      const execPromise = this.driver.execute(this.connection, sql, readOnly, { signal: ac.signal, timeoutMs: this.timeoutMs });
      const result = await withTimeout(execPromise, this.timeoutMs, 'SQL 执行', { onTimeout: () => ac.abort() });
      const rows = Array.isArray(result?.rows) ? result.rows : [];
      const truncated = rows.length > this.maxRows;
      const limited = truncated ? rows.slice(0, this.maxRows) : rows;
      const fields = result?.fields || (limited.length ? Object.keys(limited[0]) : []);
      this.stats.lastUsedAt = new Date().toISOString();
      this.stats.lastError = null;
      if (!isQuery) {
        this.stats.writes++;
        this.invalidateSchema('write');
      }
      return {
        rows: limited,
        rowCount: result?.rowCount ?? limited.length,
        fields,
        changes: result?.changes ?? (isQuery ? undefined : result?.rowCount),
        truncated,
        maxRows: this.maxRows,
        kind: params.kind || (isQuery ? 'query' : 'write'),
        tookMs: Date.now() - started,
        schemaVersion: this.currentVersion(),
      };
    } catch (e) {
      this.stats.errors++;
      this.stats.lastError = String(e.message || e);
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('EXECUTE_FAILED', String(e.message || e), { stage: 'driver' });
    }
  }

  async explain({ sql } = {}) {
    const text = String(sql || '').trim();
    if (!text) throw new ProviderError('EMPTY_SQL', 'SQL 为空');
    let statement = text;
    if (this.dialect === 'sqlite') statement = `EXPLAIN QUERY PLAN ${text}`;
    else if (this.dialect === 'mysql') statement = `EXPLAIN ${text}`;
    else if (this.dialect === 'postgres') statement = `EXPLAIN ${text}`;
    else if (this.dialect === 'mssql') statement = `SET SHOWPLAN_ALL ON; ${text}`;
    try {
      const ac = new AbortController();
      const r = await withTimeout(
        this.driver.execute(this.connection, statement, true, { signal: ac.signal, timeoutMs: this.timeoutMs }),
        this.timeoutMs, 'EXPLAIN', { onTimeout: () => ac.abort() },
      );
      return { plan: r.rows || [], dialect: this.dialect, tookMs: 0 };
    } catch (e) {
      throw new ProviderError('EXPLAIN_FAILED', String(e.message || e));
    }
  }

  async test() {
    try {
      const r = await withTimeout(this.driver.testConnection(this.connection), this.timeoutMs, '连接测试');
      return { ok: Boolean(r.ok), info: r.info || null, error: r.error || null, dialect: this.dialect };
    } catch (e) {
      return { ok: false, error: String(e.message || e), dialect: this.dialect };
    }
  }

  // ---------- 协议入口 ----------
  async handle(message = {}) {
    const { method, params = {} } = message;
    try {
      switch (method) {
        case 'provider.hello':
          return { result: this.hello() };
        case 'provider.ping':
          return { result: { ok: true, at: new Date().toISOString(), stats: this.stats } };
        case 'db.schema':
          return { result: await this.schema(params) };
        case 'db.execute':
          return { result: await this.execute(params) };
        case 'db.explain':
          return { result: await this.explain(params) };
        case 'db.test':
          return { result: await this.test() };
        default:
          return { error: { code: 'UNKNOWN_METHOD', message: `未知方法: ${method}` } };
      }
    } catch (e) {
      return { error: { code: e.code || 'PROVIDER_ERROR', message: String(e.message || e), stage: e.stage || null } };
    }
  }

  meta() {
    return {
      id: this.id,
      name: this.name,
      dialect: this.dialect,
      mode: this.mode,
      version: this.version,
      capabilities: this.capabilities(),
      tools: this.toolDefs().map((t) => t.name),
      stats: this.stats,
      schemaVersion: this.currentVersion(),
    };
  }
}

module.exports = { BaseProvider, ProviderError, withTimeout, PROTOCOL_VERSION };
