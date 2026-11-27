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
 */
const PROTOCOL_VERSION = '2.0';

class ProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

function withTimeout(promise, ms, label = '操作') {
  if (!ms || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ProviderError('TIMEOUT', `${label}超时（${ms}ms）`)), ms);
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
    this.schemaVersion = 0;
  }

  // ---------- 能力协商 ----------
  capabilities() {
    return {
      schema: true,
      execute: true,
      explain: typeof this.driver.explain === 'function',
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
    return `v${this.schemaVersion}`;
  }

  async refreshSchema() {
    const started = Date.now();
    try {
      const schema = await withTimeout(this.driver.getSchema(this.connection), this.timeoutMs, '读取表结构');
      this.schemaCache = {
        tables: (schema.tables || []).map((t) => ({
          name: t.name,
          type: t.type || 'table',
          columns: t.columns || [],
          rowCount: t.rowCount ?? null,
          approxRows: t.approxRows ?? null,
          ddl: t.ddl || undefined,
          foreignKeys: Array.isArray(t.foreignKeys) && t.foreignKeys.length ? t.foreignKeys : undefined,
        })),
        views: schema.views || [],
        cachedAt: new Date().toISOString(),
      };
      this.stats.lastError = null;
      return { ...this.schemaCache, version: this.currentVersion(), tookMs: Date.now() - started };
    } catch (e) {
      this.stats.errors++;
      this.stats.lastError = String(e.message || e);
      this.notify('conn_lost', { error: this.stats.lastError });
      throw new ProviderError('SCHEMA_FAILED', `读取表结构失败：${e.message || e}`);
    }
  }

  invalidateSchema(reason = 'write') {
    this.schemaVersion++;
    this.schemaCache = null;
    this.notify('schema_changed', { version: this.currentVersion(), reason });
    return this.currentVersion();
  }

  // ---------- 执行 ----------
  async execute(params = {}) {
    const sql = String(params.sql || '').trim();
    if (!sql) throw new ProviderError('EMPTY_SQL', 'SQL 为空');

    // 领域守卫：Provider 自己的规则优先（客户端可注入）
    for (const hook of this.guardHooks) {
      let verdict;
      try {
        verdict = await hook({ sql, mode: this.mode, providerId: this.id, purpose: params.purpose || '' });
      } catch (e) {
        throw new ProviderError('GUARD_ERROR', `Provider 守卫异常：${e.message || e}`);
      }
      if (verdict && verdict.decision === 'deny') {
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
      const result = await withTimeout(this.driver.execute(this.connection, sql, readOnly), this.timeoutMs, 'SQL 执行');
      const rows = Array.isArray(result.rows) ? result.rows : [];
      const truncated = rows.length > this.maxRows;
      const limited = truncated ? rows.slice(0, this.maxRows) : rows;
      const fields = result.fields || (limited.length ? Object.keys(limited[0]) : []);
      this.stats.lastUsedAt = new Date().toISOString();
      this.stats.lastError = null;
      if (!isQuery) {
        this.stats.writes++;
        this.invalidateSchema('write');
      }
      return {
        rows: limited,
        rowCount: result.rowCount ?? limited.length,
        fields,
        changes: result.changes ?? (isQuery ? undefined : result.rowCount),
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
      const r = await withTimeout(this.driver.execute(this.connection, statement, true), this.timeoutMs, 'EXPLAIN');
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
