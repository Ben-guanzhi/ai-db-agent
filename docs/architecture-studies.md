# 优秀架构研读与 ai-db-agent 映射

**状态**：2026-12-26 建档。
**上游研读来源**：[`D:\tools\db\vivastudio\docs\architecture-studies.md`](../../vivastudio/docs/architecture-studies.md)（六轮外部一手架构研读汇编，原文按 VivaStudio 视角给出映射；本文件不复刻其一手引文全文，只做**映射到本仓 `ai-db-agent`** 的转译、差距识别与落地顺序）。

**纪律**：
- 外部项目的架构结论以 VivaStudio 汇编已核对的一手来源为准；本仓代码已同步批次 1~5 落地后的工作树（2026-12-27，基于 `6d9d97c` + 批次 1、2、3、4、5 改动）。
- 「已对齐」指代码里已有对应机制；「部分对齐」指有雏形但缺关键边界；`[INFERENCE]` 标注基于代码阅读的判断，不当实测事实。
- 「可借鉴」是设计储备，不等于立即改动。落地必须服从本仓现有边界：`npm test` 全绿、`providers/` 不反向依赖 `ai-agent-core/`（令牌校验器由宿主注入，`ai-agent-core/registry/provider-manager.js` 注释与注入逻辑）、凭据不出 Provider 边界、确认令牌与审计不可造假。
- 涉及 SQL 分类/守卫的改动，不能只用正则或字符串约定替代真实执行期门禁（参考本仓 `scripts/check-deps.cjs` 与 `test-eval-gate.cjs` 的思路：契约边界尽量机械化）。

---

## 目录

1. [按优先级排序的可借鉴设计（P0–P2）](#1-按优先级排序的可借鉴设计p0p2)
2. [Agent 工具与协议专题（与本仓直接同源）](#2-agent-工具与协议专题与本仓直接同源)
3. [数据库客户端与安全模型专题](#3-数据库客户端与安全模型专题)
4. [存储内核与分布式不变式专题](#4-存储内核与分布式不变式专题)
5. [系统软件经典与工程治理](#5-系统软件经典与工程治理)
6. [横向对照总表](#6-横向对照总表)
7. [本仓映射出的具体缺口清单（带证据）](#7-本仓映射出的具体缺口清单带证据)
8. [明确不照搬清单](#8-明确不照搬清单)
9. [建议落地批次（每批独立可验收）](#9-建议落地批次每批独立可验收)

---

## 1. 按优先级排序的可借鉴设计（P0–P2）

下面五条是从汇编里筛选出**对 ai-db-agent 收益最大、且与本仓现有代码直接咬合**的设计。其余项目的借鉴点见后续分专题。

### P0-A. Pi / omp：会话是「事件树 + 追加日志」，compact 只插摘要节点、不毁原始轨迹

- **外部原理**：Pi 的会话是一棵树，JSONL 每条带 `id` 与 `parent` 指针，下次模型请求的上下文 = 根到当前叶子的路径；compact 是往树里插入一个摘要节点，原始条目仍留在树里可回溯、可 fork。Claude Code 同样把 JSONL 明文会话落盘以支持 resume/fork/checkpoint。
- **本仓现状（部分对齐，且有破坏性压缩）**：
  - `ai-agent-core/core/session.js:21-27`：每个 session 只有一条线性 `history: []`（仅 user/assistant 文本），加上一个 `pending` 槽；`SessionStore` 全部在内存（README「安全与已知边界」明确重启清空）。
  - `ai-agent-core/core/agent-loop.js:110-121,709-715`：每轮结束 `buildHistory()` 只挑「最后一条 user + 最后一条 final assistant」压成一对文本；随后 `memory.maybeCompress()`（`ai-agent-core/core/memory.js:28-57`）在 >6 轮时用摘要**直接替换** `history` 前缀——原始轮次内容被丢弃，无法回看「当时执行了哪条 SQL、返回了多少行」。
  - 工具调用轨迹只活在单次 turn 的局部 `messages` 与 `session.pending.messages`（`agent-loop.js:577`）里，确认完成后 `session.pending = null`（`:347`）即丢弃中间工具调用链。
  - 已有 `infra/audit.js:28` 的 `audit.jsonl` 追加日志，但它记的是 SQL 执行审计，不含 LLM 消息序列与父子轮次关系，不能用来恢复会话上下文。
- **借鉴映射**：
  1. 把会话存储改为 append-only 的 JSONL 节点日志（落盘 `data/sessions/<sessionId>.jsonl`），每条节点 `{ id, parentId, type: 'user'|'assistant'|'tool'|'summary'|'confirm', payload, at }`。
  2. `session.history` 改为**派生视图**：沿当前叶子向根回溯并展开 `summary` 节点得到送给 LLM 的消息数组；原始节点永不因压缩而删除。
  3. 压缩产出新的 `summary` 节点挂到树上（parent = 当前叶子，叶子指针移到该 summary 之后的新分支点），提供 `resume`（选叶子）与 `fork`（从任意历史节点分叉新 sessionId）的 API。
  4. 与现有 `turns`（`session.js:9` 的 `MAX_TURNS = 40` 环形内存）解耦：内存 turn 表仍只管运行态进度，持久会话树管可恢复上下文。
- **验收判据**：进程重启后能 `resume` 一个带未执行确认或已完成多轮工具调用的会话；触发压缩后仍能从 JSONL 读出压缩前的完整 tool 调用与结果。

### P0-B. Claude Code PreToolUse hooks + Git index：把「确认前 → 执行前」做成不可跳过的确定性两段闸门

- **外部原理**：Claude Code 的 `PreToolUse` hook 是执行路径上的确定性闸门，不依赖提示词里写「别做什么」；Git index 提供「先组装、后原子提交」的中间态；omp 的 `ast_edit` 预览 → `resolve` 接受是两阶段写入，且 hashline 在文件过期时拒绝补丁。
- **本仓现状（已对齐大半，但有两个具体漏洞）**：
  - 已有四层 `GuardPipeline`（`ai-agent-core/registry/guard-pipeline.js:165-168`：semantic → provider → resource → token），且 `provider.js:248-257` 在 Provider 执行前独立消费一次性确认令牌（绑定 providerId + SQL SHA-256，5 分钟 TTL，防重放/防改 SQL）——这已经强于大多数只靠 prompt 的 Text-to-SQL 工具。
  - **缺口 1（确认后 SQL 与令牌校验对象错位）**：`guard-pipeline.js:255-262` 的 `tokenNode` 用 `ctx.sql` 校验令牌；而资源护栏在 `resourceNode`（`:244-253`）之后才生成 `effectiveSql`（注入 LIMIT）。对写操作虽然通常不注入 LIMIT，但**任何未来在 token 节点之前修改 SQL 的 resource/provider 改写节点都会造成「验的是 A、发的是 B」**。当前 `agent-loop.js:294` 把 `verdict.effectiveSql` 发给执行器，`provider.js:251` 又用收到的 `sql` 去 `consume`——顺序一旦插入改写节点就会错位。
  - ~~**缺口 2（审批挂起态单槽且丢兄弟 tool_calls）**~~（**已于批次 3 修复**）：原先是遇到第一个 `needsConfirm` 就把整轮 `messages` 存进单槽 `session.pending` 并直接 `return`，同批后续只读查询或第二个写操作既不执行也无 tool 响应。现已改为 `session.pending`（队首，兼容字段）+ `session.pendingQueue`（同批预扫出的待确认写操作队列）+ `session.deferredCalls`（尚未执行的剩余 `tool_calls`）：未批准的写操作绝不提前执行，恢复时按用户逐条或批量决策补齐对应 `role:'tool'` 响应，剩余未决策项继续挂起询问，未预扫的只读/普通调用在恢复阶段顺序执行并补齐回执。
- **借鉴映射**：
  1. **令牌绑定最终执行字节**：调整 GuardPipeline 顺序为 `semantic → provider → resource → token`（现状顺序恰好如此，但要在契约测试里钉死：`tokenNode` 必须校验 `ctx.effectiveSql` 而非 `ctx.sql`，且 Provider 端 `consume` 的 SQL 指纹与实际下发驱动执行的 `sql` 字节级一致）。
  2. **多挂起队列替代单槽 pending**（**批次 3 已落地**）：`session.pending`（首项，向后兼容）+ `session.pendingQueue` + `session.deferredCalls`，批准/拒绝一条后把对应的 `role:'tool'` 响应补进 `messages`，恢复时重组最后一条 `assistant.tool_calls` 使其与后续紧邻 `tool` 消息严格一一对应，保证 OpenAI/llama.cpp function-calling 协议「每个 `tool_call_id` 必有且仅有一个响应」不变式。
  3. **外部生命周期 hook 接口（可选 P2）**：参照 Claude Code 30+ hooks，在 `PreToolUse`（现有 pipeline）、`PostToolUse`（审计/结果脱敏）、`PreCompact`（压缩前快照）三处开放确定性回调，handler 先支持进程内函数，不急于做 HTTP/MCP hook。

### P0-C. Chat2DB `ISqlBuilder` + DBeaver 能力位：守卫分类与 LIMIT 注入不能只靠正则和硬编码方言集合

- **外部原理**：Chat2DB 把可执行 SQL 收口为具名常量与按 `identifier()/literal()/dql()/dml()/ddl()/tcl()/unsafe()` 分区的 `ISqlBuilder`，SPI 边界禁止 `if MYSQL -> ...` 拼 SQL；「不支持」返回显式 unsupported，禁止用 `null` 同时表达不支持/失败/空。DBeaver 用 `FEATURE_*` 能力位声明方言能力；Beekeeper 用 `CLIENTS` 表 + `disabledFeatures` 声明驱动 UI 与行为。
- **本仓现状（部分对齐，正则分类存在已知攻击面/误判面）**：
  - 已有能力协商 `hello.capabilities`（`providers/_kit/provider.js:72-81`），`transaction: false` 是硬编码。**协议版本校验已于批次 1 补齐**：`provider-manager.js:99/111/121/149` 在四类 transport 握手后均调用 `assertSupportedProtocol`（`:422`）严格校验 `protocol` 为 `2.x` 主版本，不符则拒绝上线、回收 binding 并记录 `entry.error`。
  - **守卫正则误判实例**（`guard-pipeline.js`）：
    - `injectLimit`（`:138-145`）：`/\blimit\b/i.test(sql)` 只要 SQL 任意位置（含字符串字面量 `WHERE note = 'limit'` 或列别名）出现单词 `limit` 就不注入 LIMIT，可能放过无界查询；MSSQL 分支用 `SELECT TOP (n) * FROM (${clean}) AS _limited` 包裹含 `ORDER BY` 或 `;` 子查询的语句在部分场景语法失败。方言白名单 `LIMIT_SUPPORTED`（`:135`）硬编码 sqlite/mysql/postgres，新增方言默认**静默不注入 LIMIT**（`injectLimit` 返回 `null` 但守卫仍 `allow`）。
    - `assessRisk`（`:147-152`）与 `classifyOne` 的 `WITH` 分支（`:101-120`）用深度扫描裸字符但不跳过引号字符串，字符串里含 `(` 或 `DELETE` 可干扰判断。
    - `SET` / `USE` 被归为 `session` 直接放行（`:133`），`SET SESSION TRANSACTION READ WRITE` 或 `SET sql_mode=...` 在只读模式下也被放行（`:216`），最终只依赖驱动连接串的只读属性兜底（`provider.js:261` 传 `readOnly` 布尔给驱动）。
- **借鉴映射**：
  1. **方言能力表集中声明**：建一张 `dialect-caps` 表（类似 Beekeeper `CLIENTS` / DBeaver `FEATURE_*`），每方言声明 `{ limitStyle: 'limit'|'top'|'fetch'|null, supportsExplain, supportsReadOnlySession, sessionModeSql, quoteStyle }`；当 `limitStyle === null` 时按铁律「缺哪格给哪格」显式返回 `limitSupported: false` 并在 trace/stages 里标出，不假装已注入 LIMIT。
  2. **LIMIT 检测基于已剥离注释与字面量的 token 流**：复用 `splitStatements` 的状态机剥离字符串/注释后再判断顶层 `LIMIT`/`FETCH FIRST`/`TOP`，避免字面量含 `limit` 导致漏注入。
  3. ~~协议握手版本校验~~（**已于批次 1 落地**）：`provider-manager.js` 在 `provider.hello` 后校验 `protocol` 主版本（`2.x` 兼容，`3.x` 或缺失拒绝挂载并给出明确 `error`），对齐汇编「严格版本握手」共识。

### P1-A. RSQL 双池 + SQLite WAL end mark：查询与元数据隔离，超时不只是 `Promise.race`

- **外部原理**：RSQL 每连接独立查询池（≤8）与元数据池（≤4），长查询不堵目录浏览；PL/SQL Developer 把连接/窗口/会话/线程解耦；SQLite 读事务记住 end mark，长读者会饿死 checkpoint。InnoDB/Redis/Kafka 则指向「瓶颈是往返与 fsync 次数」。
- **本仓现状（部分对齐）**：
  - `BaseProvider` 每次 `execute` 直接调 `this.driver.execute(this.connection, sql, readOnly)`（`provider.js:261`），`driver` 在 `providers/sqlite`、`mysql`、`postgres`、`mssql` 里管理连接。`schema()` 与 `execute()` 走**同一个 driver/连接入口**（`provider.js:195` 与 `:261` 同用 `this.connection` 与同一 `this.timeoutMs`）。
  - **超时未取消底层查询**：`withTimeout`（`provider.js:25-33`）只是 `Promise.race` 到点 reject，不调用数据库驱动的 query cancel / kill，也不释放被占用的连接——慢查询超时时**后台 SQL 仍在数据库里跑**，重试还会叠加新查询（正对应 SQLite「长事务/慢语句拖垮后台」的原理）。
  - 确认令牌是全局单例 `Map`（`confirm.js:10`），跨所有 session 共享命名空间但仅靠随机 token 隔离，没有绑定 `sessionId`。
- **借鉴映射**：
  1. Provider 驱动接口拆 `executeQuery` 与 `getSchema` 的连接来源（至少支持独立元数据连接或池槽位），长查询期间 `db.schema` 不被同连接排队阻塞。
  2. `driver.execute(connection, sql, readOnly, { signal, timeoutMs })` 传入取消信号：`withTimeout` 触发时调用驱动的取消机制（PG `pg` 的 `connection.cancel` 或独立连接发 `pg_cancel_backend`、MySQL `KILL QUERY`、MSSQL request cancel），而不是只 reject Promise；无法取消的驱动在 `capabilities` 里显式声明 `cancel: false`。
  3. 确认令牌记录绑定 `sessionId`（可选字段，issue 时写入、verify 时若提供则比对），防止跨会话拿令牌重放。

### P1-B. MCP 会话隔离 + OpenAI Codex App Server：显式协议版本、双向请求与「事件即一等公民」

- **外部原理**：MCP 规定完整对话历史留在 Host，Server 不得读全会话；Codex App Server 用 JSON-RPC lite 双向通信，三个原语 `Thread`/`Turn`/`Item`（started→delta→completed），`initialize` 握手协商协议版本与能力，协议生成 TS 类型/JSON Schema 作单一事实源；Envoy xDS 用 `nonce` 绑定每次响应，NACK 时保留最后有效配置。
- **本仓现状（部分对齐）**：
  - 拓扑 B（`ai-agent-core/api/embed-routes.js`）已经实现「完整对话历史留在 Agent（相当于 Host），客户端只收到单次 `{sql, purpose, confirmToken, risk}` 回调」——**与 MCP Host 隔离原则高度一致，且已保护客户端连接密码不出客户端**（README 拓扑 B 说明）。
  - **缺口**：`stdio.js:69-83` 只处理 `msg.id` 匹配的响应，**子进程发来的服务端主动请求（带 `method` + `id`）或通知（无 `id` 的 `notify`）会被直接忽略**——协议文档里写了 `notify`（`schema_changed`/`conn_lost`/`mode_changed`），但 stdio 传输层根本没有把通知路由给 `ProviderManager`！HTTP 传输也只有请求-响应，事件只能靠轮询或独立 SSE。另外 `turn-runner.js` 的 SSE 进度（`api/events.js`）没有持久化/回放游标，断线重连只能从头轮询 turn 状态。
- **借鉴映射**：
  1. `transport/stdio.js` 的 stdout 分发循环支持三类帧：响应（有 `id` 且 `pending.has(id)`）、对端通知（有 `method` 无 `id` → `onNotify` 回调）、对端请求（有 `method` 有 `id` → 派给注册的 handler 并回写 `{id, result|error}`）。把 `schema_changed`/`conn_lost` 真正接到 `ProviderManager.emit` 和前端 SSE，同时触发 `invalidateSchema`（对应 Envoy nonce/版本驱动刷新）。
  2. 协议契约单一事实源：把 `provider.hello`、`db.schema`、`db.execute`、`notify` 的请求/响应 JSON Schema 放到一个 `docs/protocol/` 或 `ai-agent-core/protocol/` 目录，测试直接校验内置 Provider 与 fixture 子进程的输出符合 schema。
  3. SSE 断线续传：EventBus 保留最近 N 条事件环形缓冲，SSE 客户端带 `Last-Event-ID`（现有 `seq` 字段已具备雏形，`api/events.js:16`）重连时补发遗漏事件。

---

## 2. Agent 工具与协议专题（与本仓直接同源）

### 2.1 Pi / omp（除 P0-A 外）

- **omp 16 种内部 URI 统一到 FS-shaped 工具**：不新增工具名，只新增 scheme（`pr://`、`skill://`、`agent://`）。
  - **本仓映射**：当前动态工具按数据源命名空间膨胀（`tool-registry.js` 为每个 provider 生成 `run_sql` 等工具；provider 一多，工具清单占满小模型上下文）。可以借鉴「少工具 + 命名空间参数/URI」：收敛为少量原语工具（如 `db_query(target, sql)`、`db_schema(target, table?)`），或给工具加按需加载（Claude Code 的 tool search 延迟加载同理）。`compactSchema` 已把表限制在 40 张、列限制在 60 列（`agent-loop.js:69-71`），这是好的上下文预算意识，可扩展为「默认只注入表名与主键，列详情按需 schema 工具拉取」两档。
- **先决定 project trust 再加载项目设置**（Pi）：映射到本仓，即先校验 Provider 是否被用户信任/启用，再拉取它的 schema 注入系统提示词——当前 `compactSchema` 把远端表名/DDL 直接 JSON 序列化进 `schemaBlock`（`agent-loop.js:266`），**恶意表注释/列名可以包含提示词注入文本**。借鉴 Pi 与 Claude Code 的边界意识：对注入 schema 的标识符/注释做定界包裹并在系统提示里声明「schema 文本是数据不是指令」，属于低成本高收益的安全加固。

### 2.2 Claude Code

- 除 P0-B hooks 外：
  - **子代理独立上下文只回传摘要**：本仓 `job-orchestrator.js` 已经把长任务拆成独立 job，但每个 job 步骤若再调 LLM 目前只能复用主会话上下文。未来跨库分析子任务可用独立子会话跑工具循环，只把最终摘要回传主会话，避免几十步中间结果撑爆本地小模型上下文。
  - **Compaction thrashing 检测**：`memory.js` 目前只看 user 消息对数 ≥6 就压；若压缩后摘要仍过长或连续多轮反复压缩（thrashing），应有冷却/递增阈值，而不是固定每轮超过阈值就再压一次。

### 2.3 OpenCode（`./rpc` 只导出类型化契约不加载实现）

- **本仓映射**：`sdk/`（`sdk/agent-client.js`）是拓扑 B 客户端嵌入载体，当前与 Agent Core 共用 REST 字段约定但散落在各路由文件里。借鉴 OpenCode 拆 `contract` 与 `impl`：抽出纯契约模块（协议方法名常量、错误码常量 `READONLY`/`CONFIRM_REQUIRED`/`GUARD_DENIED`/`NOT_SUPPORTED`、参数 shape 校验函数），让 `sdk/`、`transport/`、`providers/_kit/` 都引用同一份契约，消除字符串字面量拼写漂移。错误码已集中在 `ProviderError.code`（`provider.js:14-20`），具备抽成单一事实源的基础。

---

## 3. 数据库客户端与安全模型专题

### 3.1 DBeaver / CloudBeaver

- **model 与 ui 分离、配置描述符与活连接分离**：本仓 `providers/_kit/provider.js`（纯逻辑 + driver）与 `public/index.html`（无构建 SPA）已是「纯逻辑 + 薄 UI」；配置 `config.json`（描述符）与运行时 `ProviderManager.runtime`（活连接）也已分离（`provider-manager.js:38-49`）。这点**已对齐**。
- **执行用途 `DBCExecutionPurpose` / Beekeeper `ExecutionContext`**：本仓 `params.purpose` 已随 `db.execute` 传入并写进审计（`infra/audit.js:44`），但 `agent-loop.js` 在恢复确认执行时传 `actor: 'user-approved'`（`:305`），`execContext` 没有区分 `user`/`app`/`agent` 的用途与位置标签。审计与 `history` 筛选可借鉴 Beekeeper 的 `{ executedBy, location, purpose }` 三元组，避免 AI 自动补查和人工控制台 SQL 混在一起。

### 3.2 PL/SQL Developer / Veesker CE（生产安全闸门）

- **会话模式解耦与只读会话**：PL/SQL Developer 区分 pinned/unpinned 会话、Multi/Dual/Single 三档；本仓拓扑 B 把会话执行权交给客户端，拓扑 A 则完全依赖 driver 的单连接串。借鉴 RustGrip `tx.rs` 的「事务状态从服务器读回」（如 PG 查 `pg_stat_activity`/`txid_current_if_assigned` 或 `SHOW transaction_read_only`）而不是只信配置里的 `mode: readonly` 标签——**配置标签会被驱动默认 `autocommit` 或 `SET` 语句改变，服务端状态才是真相**。这与本仓现有 `guard-pipeline.js` 放行 `SET`/`session` 语句的风险直接相关。
- **Veesker 四层 Safety Layer 与 HMAC-SHA256 审计链**：
  - **审计链**是本仓可直接低成本借鉴的：`infra/audit.js:28` 目前只是普通 `appendFileSync` 追加 JSONL，改一行历史审计文件不留痕迹。若给每行加 `prevHash` + `hash = sha256(prevHash + line)`（本机单机用哈希链即可，HMAC 密钥需另管；或链式哈希防事后静默篡改单条记录），审计完整性就接近 Veesker 的哈希链设计。注意诚实边界：本机哈希链防「静默篡改不留痕」，不防「攻击者重写整条链」，文档中必须写明，不夸大。
  - **DDL/DCL 分级确认**：本仓 `GRANT/REVOKE` 已硬拦截（`ALWAYS_BLOCKED`），`DROP DATABASE` 硬拦截，`DROP TABLE` 走确认——已接近 Veesker 分级模型。

### 3.3 Beekeeper Studio

- **Utility 进程隔离 + 扁平 handlers 注册表 + 结构化错误（`errorCode`/`errorDetail`/`errorHint`）**：本仓 stdio Provider 已有独立子进程（`transport/stdio.js`），**默认 `shell: false` 已于批次 2 落地**：非 Windows 下直接 spawn 不经 shell；Windows 下 `.cmd/.bat` 包装脚本由 `buildSpawnSpec` 精确包装为 `cmd.exe /d /s /c "<quoted>"`（cross-spawn 式引号规则 + `windowsVerbatimArguments`，拒绝 `%`/`!` 防变量展开），`shell:true` 仅作显式 `def.config.shell === true` 逃生门。协议仍带 `errorCode` 基础字段（`stdio.js` 对 `msg.error.code` 透传）。
- **错误返回形状（批次 3 已落地）**：原 `[SQL 错误]` / `[守卫拦截]` 字符串已升级为 `ai-agent-core/core/tool-error.js` 统一输出的 `{ ok: false, error: { code, message, hint, retryable } }` JSON 传给 LLM；`extractCodeFromError` 把驱动错误码/SQLite/PG 错误与超时、断连归类为稳定 `code`（`SYNTAX`/`TIMEOUT`/`CONNECTION_LOST` 等标记 `retryable: true`，`GUARD_DENIED`/`READONLY`/`CONFIRM_REQUIRED`/`REJECTED_BY_USER`/`UNKNOWN_TOOL`/`TOKEN_EXPIRED` 标记 `retryable: false`）。同时 `pushTrace` 对所有 `error`/`blocked` 轨迹回填 `errorCode`，`traceToReplayEvents` 转为 `replay.js` 可直接评测的 `status:'error', errorCode` 事件（激活 `errorCodePresent` 默认规则）。拒绝执行时同样返回结构化 `REJECTED_BY_USER`（`retryable:false`），提示模型不得盲目重试。

### 3.4 TablePlus / RustGrip / RustGrid / Navicat / SQLGlot

- **TablePlus「核心瘦、后台任务可跟踪可取消」与「内建 MCP server 供外部 AI 工具使用」**：本仓 `job-orchestrator.js` 已有 job 状态与取消请求回调，但 `cancelRequested()` 只停后续步骤，不取消正在执行的 SQL（与 P1-A 取消信号联动）。「内建 MCP server」方向与本仓 Provider 方向相反：本仓是 MCP Host（消费 MCP server），若想被 VivaStudio 或 Claude Desktop 反向挂载，可提供只读 MCP server 门面——属产品方向选择，非缺陷。
- **RustGrip `enum Live` 分族、不假装所有引擎都是关系型**：本仓 `dialect` 目前默认关系型 SQL（`toolDefs` 固定是 `run_sql`/`get_schema`），若未来接 Redis/Mongo，应通过 Provider `tools` 协商声明专属工具（协议已支持 `hello.tools` 动态下发），不要在 Agent Core 里给非关系型引擎硬塞 SQL 工具。
- **RustGrid「可隐藏优于置灰」与无主键拒绝猜测**：Agent 侧对应物是**按 Provider `capabilities` 与 `mode` 裁剪下发给模型的工具清单**——只读数据源不要把写工具描述得像是能执行，能力不足（如 `explain: false`）时直接不下发 `explain_sql` 工具。本仓 `tool-registry.js` 已按 provider 工具生成，需确认只读模式下提示词是否仍引导模型尝试写 SQL（`system.rw.md` 只在 `mixedMode` 注入，`agent-loop.js:256` 做得好）。
- **Navicat IR / SQLGlot 单一 AST**：仅在将来做「跨库方言转译」或「精确 LIMIT 改写 / 影响行数预检 AST」时有价值；本仓当前不做跨库 SQL 转译，**不引入重型 SQL AST 依赖**，只需一个轻量词法 tokenizer 解决注释/字符串字面量剥离即可。

---

## 4. 存储内核与分布式不变式专题

### 4.1 PostgreSQL / InnoDB / RocksDB / ClickHouse（批处理与持久化）

- **multi-row INSERT / 批次摊薄 fsync 与往返**：本仓 `audit.js` 每次 `record` 都同步 `appendFileSync` 一次（`:28`）——高频查询时每条 SQL 一次同步磁盘写。审计可靠性优先时保留同步追加是对的，但若量大可改为「小批量聚合 flush（≤100ms 或满 32 条）+ 退出前 flush」，同时文档标明崩溃窗口。会话 JSONL（P0-A）同理，按 turn 或节点批量落盘而非每 token 落盘。
- **InnoDB `DETECT_ONLY` 检测与修复解耦**：映射到本仓的 `answer-check.js` 与 `eval-gate`：检查器（`answerCheck.checkAnswer`）只负责报告问题，补写器负责修复，二者已分离（`agent-loop.js:665-692`）。保持「检测逻辑不偷偷改结论」。

### 4.2 DuckDB（Parser 与 Binder 分界、UnifiedVectorFormat）

- **Parser 完全不知道 catalog，Binder 才查 catalog**：
  - 映射到本仓：`guard-pipeline` 的 semantic 阶段相当于 Parser（纯语句结构分类），provider 领域守卫相当于 Binder（结合具体数据源规则判定）；`answer-check.js` / `semantic-profile.js` 则不应反向污染纯 SQL 分类。当前 `agent-loop.js` 同时承担路由、schema 压缩、提示词拼装、确认恢复、工具执行、repair 重试、deep 格式补写七种职责（735 行单函数 `runAgentTurn`）——**借鉴 DuckDB 清晰分段，把「上下文组装（prompt builder）」「工具分发（tool dispatcher）」「确认恢复（resume handler）」从 `agent-loop.js` 拆成独立纯函数模块**，主循环只留状态机编排。
- **UnifiedVectorFormat 统一多种表示避免组合爆炸**：映射到 `summarizeResult`（`agent-loop.js:124-134`）：目前 summary 只有 `rowsPreview`（前 20 行）、`rowCount`、`changes`，deep 档要靠 `queryRowCounts` 数组对齐行数（`:632` 注释还专门解释了对齐结果集而非 COUNT 查询的坑）。统一结果信封 `{ shape: 'rows'|'affected'|'scalar'|'empty', rowCount, changes, preview, fields, truncated, schemaVersion }` 能消除写操作/查询/空结果三套特判。

### 4.3 SQLite WAL / CockroachDB 两版 schema / LMDB 名义两版（Nix 显式 root）

- **版本快照与「最多两版」收敛**：
  - 本仓 Provider 已有 `schemaVersion`（批次 1 后改为 `v<sha256(tables)前16位>` 内容哈希版本，`providers/_kit/provider.js:205`）与 `since` 304 语义——**已对齐版本戳增量刷新，且重启后同结构哈希稳定（跨实例 304 也正确）**。
  - 但 `agent-loop.js:235` **每次 `runAgentTurn` 都无条件调 `provider.schema()` 并把全量 `compactSchema` 重新 JSON 序列化进 system 消息**！虽然 `provider.schema()` 有缓存（`schemaCache`），不落 SQL 查询，但每次重新拼进 messages 会让本地 llama.cpp 的 prompt KV cache 前缀变化（尤其 `session.history` 压缩后接在 schemaBlock 后面）失效。借鉴 TiDB `global_schema_version` / Cockroach schema 版本：若本轮各 provider 的 `schema.version` 与上一轮相同，复用缓存的 schema 文本块；LLM 上下文里 schema 放在稳定位置，减少前缀缓存抖动。
  - 「名义只保留两版 schema 快照」可用于 Agent 的 schema diff：只保留上一版与当前版做对比，把「新增/删除了哪些表/列」作为增量提示给模型，而不是每次塞全量 DDL。

### 4.4 FoundationDB（确定性模拟 + `BUGGIFY` + 显式 `api_version`）与 CockroachDB（fail-fast）

- **确定性回放与故障注入**：本仓已有 `demo.js`（演示规则引擎）与 `replay.js`（行为回放评测）——**这正是 FoundationDB 模拟思想的雏形**。下一步借鉴 `BUGGIFY`：在测试 fixture（如 `scripts/fixtures/stdio-provider.js`）里注入「超时但后台继续跑」「schema 在写后变了版本但推了旧 version」「返回畸形 JSON」「进程半途退出」等危险路径，验证 P1-A 超时取消与 P0-B 确认恢复在极端时序下不假绿。`scripts/test-job-replay.cjs` 与 `test-eval-gate.cjs` 是现成的承载位置。
- **CockroachDB 时钟/不变式越界 fail-fast**：映射到本仓即「铁律不许假绿」——例如确认令牌时间戳回拨、Provider 返回违反 `protocol` 主版本的握手、schema 返回 `tables` 非数组时，宁可显式报错断开挂载，也不要静默兜底成空表列表冒充成功。原 `compactSchema` 对缺 `tables` 的静默空值兜底**已于批次 1 改为强校验**：`refreshSchema`（`providers/_kit/provider.js:212` 起）与远端 `buildFacade.schema`（`provider-manager.js:203-205`）在 `tables` 缺失/非数组/元素无表名时直接抛 `SCHEMA_FAILED` 或显式 Error，且失败不覆盖已有 `schemaCache`。

### 4.5 TiDB / CockroachDB / Vitess 的编码与路由抽象

- **Vitess `keyspace@replica` 把角色寻址编码进地址**：本仓数据源标识是 `providerId`（如 `ds_ab12cd34`），查询时通过 `tool` 名字路由（`tool-registry.js`）。如果借鉴「寻址即意图」，可在 `run_sql` 参数里显式支持目标角色/一致性要求（如 `consistency: 'primary'|'replica'` 或 `freshness`），但目前单库场景价值有限，列为储备。
- **TiDB 谓词/预聚合下推减少 RPC**：本仓已有 Schema 前置注入（省 `get_schema` 往返）和 LIMIT 下推；更进一步可在 `compactSchema` 里附带常用聚合提示（行数量级 `rowCount` 已有），避免模型为了「大概多少行」先拉全表再自己数。

---

## 5. 系统软件经典与工程治理

### 5.1 McIlroy（胶水在工具外、在协议层收敛）与 Unix 工具箱

- **「别把为特定使用方加的胶水塞进工具本身」**：本仓 `guard-pipeline.js` 里 `injectLimit` 直接写 SQL 字符串包装、provider 钩子原本散落在 `BaseProvider.guardHooks` 与 `GuardPipeline.providerHooks` 两处且会跑两遍——**该重复执行已于批次 1 修复**：`providerNode` 用 `Set` 合并并按函数引用记录 `checkedHooks`，`BaseProvider.execute`（`provider.js:255-268`）跳过已执行引用、只补跑直调 `execute` 时未经过 pipeline 的钩子；`confirm` 语义也在 `execute` 兜底路径中对齐为拒绝执行（`GUARD_DENIED`）。
- **协议层收敛**：确认令牌校验 `this.confirm` 由 `provider-manager.js` 注入（内置 Provider 走宿主令牌库），外部 stdio/HTTP Provider 则由 Agent 在 pipeline 里验令牌、Provider 端自行决定是否再验——协议契约里应明确「谁验令牌、防谁」：外部 Provider 若暴露在网络/其他客户端前，必须自己验令牌或由 Agent 传不可伪造的签名凭据；当前外部 Provider 只收到明文 `confirmToken` 字符串，且 Agent 侧 pipeline 在确认后验完就不再验（恢复执行时带的是 `confirmToken`），需文档写清信任模型。

### 5.2 Plan 9（资源即文件、文本控制接口）与 tmux（server 独占状态，client 无状态中继）

- **tmux server 独占状态**：本仓 `SessionStore`、`ProviderManager.runtime`、`confirm.tokens` 全部在 Node 进程内存里，浏览器只是无状态客户端（轮询 `/api/chat/turn/:id` 或 SSE）——**与 tmux 模型一致，刷新网页不丢会话**（只要不重启 server）。缺口是重启 server 丢全部状态（已由 P0-A 会话落盘解决）。
- **Plan 9 可观测性内建为文本接口**：本仓 `/api/guard/pipeline`（守卫拓扑）、`/api/tools`（动态工具清单）、`/api/audit` 已是「可观测性即 API」的良好实践；`turn.progress.trace` 每条带 `type/title/payload` 同理。

### 5.3 Git / Nix（不可变内容寻址与显式 root）

- **内容哈希与不可变性**：确认令牌绑定 SQL 的 SHA-256（`confirm.js:14`）与 Git object hash 同源思想，**已对齐**。可进一步把 `session` 的每个节点 ID 或 `schema.version` 从自增计数（`v1` 重启后归零！`provider.js:98` 每次 new 实例都从 `schemaVersion = 0` 开始，重启后不同 schema 也可能都叫 `v1`）改为**内容哈希版本**（如 `sha256(tables JSON).slice(0,12)`）。
  - ~~这是一个实际 bug 级缺口~~（**已于批次 1 修复**）：原先是自增计数 `v1` 重启归零导致 304 误判。现已改为对规范排序（键排序、数组保序）后的 `tables` 计算 SHA-256 取前 16 位（`provider.js:205-210,232`），`invalidateSchema` 后未重读前返回 `null`（`:244-250`）不拿旧版本冒充，重启后同结构哈希稳定。

### 5.4 Envoy xDS（NACK 保留最后有效配置、nonce 绑定、PGV 注解不等于对端校验）

- **NACK 保留最后有效配置**：本仓 `refreshSchema()` 失败时抛 `SCHEMA_FAILED` 且**不覆盖** `this.schemaCache`（`provider.js:195-214` 只在成功分支写 `schemaCache`）——**已对齐「刷新失败保留最后有效快照」**！但注意 `schema()` 在 `schemaCache` 为 null 时会抛错（合理）；若已有缓存，刷新失败路径只在显式调 `refreshSchema()` 时走到，`schema()` 只在 `!this.schemaCache` 时才刷新，意味着**正常调用永远拿旧缓存直到写操作或手动 invalidate**——外部进程改了表（非本 Provider 写入）时缓存永不过期，也没有 TTL。建议结合 stdio `notify`（P1-B）与 TTL 兜底。
  - **PGV 注解不等于对端校验**：协议文档声明 `maxRows` / `readonly` 不代表远端 Provider 真执行了。批次 1 已在 `buildFacade`（`provider-manager.js:227-232`）对非内置 Provider 的远端 `result.rows` 按 `options.maxRows` 二次截断、置 `truncated: true` 并保留原 `rowCount`，且不修改原 result 后再记审计。远端 schema 缺 `tables` 数组也改为显式报错（`:203-205`）。

### 5.5 Prisma 8（契约哈希 + 依赖方向机械化 lint）与 Ken Thompson（信任落在二进制/产物）

- **依赖边界机械化（批次 1 已落地）**：`scripts/check-deps.cjs` 现已强制检查相对 require/import 目标存在性、分层方向（`providers/` 禁反向依赖 `ai-agent-core/`、`sdk/` 完全自包含且禁引用 `ai-agent-core/` 与 `providers/`、`ai-agent-core/infra/` 禁依赖 `core/`、`core/` 不依赖 `api/`、`registry/` 不依赖 `api/` 或 `providers/`）、非内置外部包必须在对应 `package.json` 声明，测试通过临时投放违规文件断言退出码非零与报错文案、清理后恢复全绿（`scripts/test-batch1-contracts.cjs`）。
- **契约哈希（`contractHash`）**：`BaseProvider` 的 `hello()` 已输出 `protocol`、`capabilities`、`tools`；可为工具清单与 capabilities 计算 `contractHash` 放进 `hello` 与 trace，缓存工具描述或判断远端工具定义是否变更时不用深比较整棵 JSON。
- **Ken Thompson「信任落在二进制」**：本仓 `stdio`/`mcp` Provider 通过 `cmd` + `args` 启动任意本地命令，配置文件 `data/config.json` 一旦被写入恶意 `cmd` 即等于 RCE。边界声明：只在本机回环监听 + 本机配置文件权限保护，**不要把「stdio Provider 隔离」误解为沙箱**（子进程拥有与 Node 主进程相同的用户权限）。未来若开放远程挂载 stdio 配置，必须做命令白名单（借鉴 RustGrip 文件访问白名单思想）。

---

## 6. 横向对照总表

| 主题 | 外部共识（出处） | 本仓现状（证据） | 判断 |
|---|---|---|---|
| 编排与执行分离 / 双拓扑 | CloudBeaver model 复用、Beekeeper 进程隔离 | Agent 不持数据库连接，拓扑 B 回调客户端执行（`embed-routes.js`） | **已对齐** |
| 确认令牌绑定 SQL + 一次性 + TTL | Git hash、两阶段写入 | `confirm.js` SHA-256 + `usedAt` + 5min TTL；Provider 端 `consume`（`provider.js:251`） | **已对齐** |
| 守卫管道确定性拦截 | Claude `PreToolUse` | 4 层 `GuardPipeline` + Provider 钩子（已去重，`checkedHooks` 引用集合跳过）+ 驱动只读参数 + 字面量/注释剥离 + 方言 LIMIT 能力表 + `tokenNode` 校验 `effectiveSql` + `SET` 危险会话收紧 | **已对齐（核心闸门）** |
| 会话持久化与可回溯 compact | Pi 树 + JSONL、Claude resume/fork | 内存线性 `history` + `maybeCompress` 覆盖原文（`memory.js`） | **缺口（P0-A）** |
| 挂起确认的状态恢复 | Codex 暂停 turn / approval | `session.pending`（队首兼容）+ `pendingQueue` + `deferredCalls` 队列恢复，逐条/批量补齐 tool 响应并保证配对 | **已对齐（P0-B 批次 3 落地）** |
| 协议版本握手 | viva `protocolVersion`、Codex `initialize` | 宿主已校验 `protocol` 主版本=2，不符拒绝上线并回收连接；仍无契约 JSON Schema | **部分对齐（P0-C 已落地版本部分）** |
| 能力位驱动行为 | DBeaver `FEATURE_*`、Beekeeper `CLIENTS` | `hello.capabilities` 已传，`LIMIT_SUPPORTED` 由方言能力表驱动（批次 2），`cancel` 由驱动 `cancellable` 如实声明（批次 2）；`transaction` 仍硬编码 false | **部分对齐（LIMIT/cancel 已落地）** |
| 显式 unsupported，不拿空冒充 | Chat2DB §9、Plan 9 | `job-orchestrator` 有 `not_supported`；`schema` 缺 `tables` 抛 `SCHEMA_FAILED`；未知方言不拼 LIMIT 且 `limitSupported:false`；SQLite 同步驱动声明 `cancellable:false` | **已对齐** |
| Schema 缓存与版本 | TiDB schema version、Nix 显式 root | 内容哈希版本 `v<sha256:16>` + `since` 304（重启稳定）、invalidate 后返回 null、失败保留旧缓存；无 TTL | **已对齐（TTL 为可选增强）** |
| 查询与元数据隔离、可取消超时 | RSQL 8+4 双池、PG 每连接 backend | 超时已接 `AbortSignal` 触发底层取消（PG CancelRequest / MySQL KILL QUERY / MSSQL req.cancel()），不可取消驱动（SQLite 同步）如实声明 `cancel:false`；`schema` 与 `execute` 连接池隔离仍为后续项 | **部分对齐（P1-A 取消信号已落地）** |
| 子进程双向事件与请求 | Codex App Server、MCP stdio | `stdio.js` 已分发 `notify`（含 `{method:'notify',params:{event}}` 与 MCP 方法名两种风格）到 `ProviderManager.handleProviderEvent`；支持 `onRequest` 双向请求回包与进程退出 `conn_lost` 广播 | **已对齐（传输与分发层）** |
| 追加日志审计与防篡改 | Kafka 日志、Veesker HMAC 链 | `audit.jsonl` 纯 append，无哈希链；内存 cap 500 无 version 字段 | **部分对齐（可加链式 hash）** |
| 拒绝时保留最后有效状态 | Envoy NACK | `refreshSchema` 失败不清 `schemaCache`；`runAgentTurn` schema 失败 push `{error}` 进 prompt 但不清旧上下文 | **已对齐（基本）** |
| 依赖边界机械化 | Prisma `lint:deps` | `check-deps.cjs` 已查路径存在、分层方向、SDK 自包含与外部依赖声明，并入 `npm test` | **已对齐** |
| 进程/沙箱信任边界 | Codex OS 沙箱、RustGrip 路径白名单 | stdio 子进程非沙箱，`cmd` 来自配置；默认 `shell: false` 已消除 shell 拼接面（`.cmd` 精确引号包装），OS 沙箱未引入 | **需诚实声明边界（非沙箱）** |

---

## 7. 本仓映射出的具体缺口清单（带证据）

研读过程中顺带核出的、属于现有代码自身的具体问题（非纯外部借鉴）：

1. ~~**Provider `guardHooks` 被执行两次**~~（**批次 1 已修复**）：
   - `GuardPipeline.providerNode`（`guard-pipeline.js:222-244`）用 `Set` 去重合并钩子并把实际执行过的函数引用记入 `ctx.checkedHooks`（`:325` 返回）；`agent-loop.js:313/539/628` 与 `hub-routes.js:151` 透传给 `facade.execute`；`buildFacade` 传给本地 `provider.execute`、发往远端前剥离（`provider-manager.js:225-226`）。
   - `BaseProvider.execute`（`provider.js:255-268`）按函数引用跳过 `checkedHooks` 中已执行项、补跑剩余项（直调 `provider.execute` 兜底仍受领域守卫保护），并对 `deny`/`confirm` 都抛 `GUARD_DENIED`。
2. ~~**Schema 版本号重启归零导致 304 误判**~~（**批次 1 已修复**）：
   - `providers/_kit/provider.js:205-210,232`：`schemaVersion` 改为 `tables` 键排序后 SHA-256 前 16 位（`v<hash>`），存于 `this.schemaHash`；`invalidateSchema` 后返回 `null`（`:244-250`），重读后未变结构仍得到同 hash 与正确 304。
3. ~~**`stdio.js` 丢弃 Provider 主动事件与请求**~~（**批次 2 已修复**）：
   - `stdio.js` 新增 `dispatchFrame`：response 帧按 `pending` 路由；无 `id` 的通知与 `{method:'notify', params:{event,...}}` 均回调 `onNotify`；带 `id` 的双向请求若配置 `onRequest` 则执行并回写 `{id, result|error}`，未配置则回 `{code:'UNKNOWN_METHOD'}` 错误帧；子进程退出触发 `conn_lost`。
   - `ProviderManager` stdio 分支已传 `onNotify: (evt) => this.handleProviderEvent(...)`，`schema_changed` 置空本地缓存并广播事件，子进程退出把 `entry.status` 置为 `'offline'`，`buildFacade` 的 `status`/`schema`/`explain` 动态读 `entry.status` 即时拒绝离线操作。
4. **审批挂起丢失同批后续 tool_calls**：
   - `ai-agent-core/core/agent-loop.js:577-597`：遇到首个 `needsConfirm` 直接 return，同批排在后面的 `reply.toolCalls` 没有任何 tool message 写入 `messages` 就保存在 `session.pending.messages`。恢复后把这份 `messages` 继续发给要求严格 tool 配对校验的 LLM 服务时可能报 400（取决于 llama.cpp 模板宽容度），或至少静默丢失后续查询。
5. ~~**超时只 reject 不取消**~~（**批次 2 已修复**）：
   - `providers/_kit/provider.js`：`execute` 为每次调用建 `AbortController`（外部 `params.signal` 联动 abort），超时触发 `abort()`，抛 `ProviderError('TIMEOUT', { cancelled: true })`；超时后迟到的 `resolve/reject` 与底层 `catch` 均被忽略，不污染 `writes` 统计、不触发 `invalidateSchema`。
   - 四个内置驱动接入取消能力：MySQL 用独立 `pool.getConnection()` 发 `KILL QUERY <threadId>` 后 `destroy()` 原连接；PG 用原生 16 字节 CancelRequest 报文（`net.createConnection` 直连，无新增依赖）+ `client.end()`；MSSQL 用 `req.cancel()` + `pool.close()`；三者 `driver.cancellable = true`，SQLite 同步执行如实声明 `cancellable: false`。
6. ~~**Windows stdio 默认 `shell: true`**~~（**批次 2 已修复**）：
   - `stdio.js` 默认 `shell: false`；Windows `.cmd/.bat` 走 `buildSpawnSpec` 精确包装，非必要不经 shell。

---

## 8. 明确不照搬清单

延续 VivaStudio 汇编「明确不照搬」纪律，结合本仓定位，以下**不作为目标**：

1. **DBeaver Eclipse OSGi / GraphQL 服务端、CloudBeaver Equinox 栈**：本仓无构建 Express + 单页 SPA 已足够，引入 OSGi/GraphQL 复杂度远超收益。
2. **DBeaver 100+ 引擎与全量 SQL 编辑器 AST 格式化器（DataGrip block tree formatter）**：本仓是 Agent 运行时而非通用 SQL IDE；不引入 SQLGlot 级别的多语言转译器。
3. **PL/SQL Developer 同进程 DLL 插件 ABI（`IdentifyPlugIn`）**：与同进程全信任模型相反，本仓应继续强化**进程外 stdio / MCP 隔离**，不引入进程内任意代码热加载扩展点（现有 `Pipeline.use(node)` 只面向宿主自身可信代码，不对远端开放）。
4. **CockroachDB / TiDB / Spanner 的分布式事务、Raft/Paxos、TSO/HLC、多副本时钟崩溃策略**：本仓是单机本地 Agent，不跨节点复制状态；只需本地文件原子写（`config.js` 已有 tmp + rename 原子写，保持）+ 追加 JSONL。
5. **Electron / Wails 双 UI 栈重建**：`desktop/` 明确是 v1 遗留未纳入本次重构（README 已声明），研读中的 RustGrid GPUI / Beekeeper Vue 不触发桌面端重写。
6. **Ken Thompson 式的重型供应链签名体系（reproducible build + 二进制证明）**：本仓 `stdio` Provider 是用户本机自配命令，先做好「命令白名单/信任确认 + 诚实声明非沙箱」即可，不照搬 VivaStudio 插件市场 SHA-256 attestation 全套流程（除非未来做在线 Provider 市场）。

---

## 9. 建议落地批次（每批独立可验收）

按「先修现有契约漏洞 → 再补安全与隔离 → 后做会话树重构」排序，每批独立跑 `npm test` 验收，不跨批顺手实现：

- **批次 1：修正确性与契约门禁（✅ 2026-12-26 已落地，`npm test` 全绿）**
  1. ✅ 去掉 `guardHooks` 双重执行：`checkedHooks` 函数引用去重，`BaseProvider.execute` 补跑未执行项并统一拒绝 `confirm` 直执行。
  2. ✅ `schemaVersion` 改为 `tables` 规范序列化后的 SHA-256 摘要 `v<hash16>`；`smoke-test.mjs:107` 断言已更新为 `/^v[0-9a-f]{16}$/`。
  3. ✅ `refreshSchema` 与 facade `schema` 强校验 `tables` 数组及表名，缺失抛 `SCHEMA_FAILED`/显式错误，不拿空数组冒充「无表」。
  4. ✅ `provider-manager.js` 校验 `hello.protocol` 主版本为 `2`（含 testPayload 探针），失败回收子进程/连接且 facade 拒绝执行；远端返回 rows 超 `maxRows` 在 facade 兜底截断（保留 `rowCount`、置 `truncated: true`）。
  5. ✅ `check-deps.cjs` 增加依赖方向、SDK 自包含与外部依赖声明检查，已在 `npm test` 内；新增 `scripts/test-batch1-contracts.cjs`（7 项契约测试，含门禁负样本）一并纳入 `npm test`。
- **批次 2：安全闸门加固与可取消执行（✅ 2026-12-26 已落地，`npm test` 全绿）**
  1. ✅ `splitStatements` 状态机抽出 `stripLiteralsAndComments`（保留换行与 token 分隔空白）供 `injectLimit` / `assessRisk` / `WITH` 分类复用；`DialectLimitStyle` 方言能力表驱动（`sqlite/mysql/postgres/mariadb` 拼 `LIMIT`、`mssql` 直接改主 `SELECT [DISTINCT] TOP (n)` 含 `WITH` 顶层定位、不包子查询避免 ORDER BY 报错、`db2/oracle` 声明不支持走资源护栏截断并如实标 `limitSupported: false`）；`FOR UPDATE`/`FOR SHARE` 句柄正确处理。
  2. ✅ `tokenNode` 校验 `ctx.effectiveSql`（`agent-loop` 签发与下发均用 `verdict.effectiveSql`），`test-batch2-contracts.cjs` 钉死「验的字节 == 发的字节」与「`token` 前节点改写后旧令牌拒绝」。
  3. ✅ 收紧 `session` 类语句：`SET TRANSACTION ... READ WRITE` / `SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE` / `SET sql_mode` / `SET autocommit` / `SET GLOBAL` / `SET foreign_key_checks` / `PRAGMA query_only=OFF` 归类为 `kind:'session', sessionMutating:true` → 语义层判 `write`，只读模式拒绝、读写模式在 `confirmWrites` 下需确认令牌；`SET NAMES` / `SET TIME ZONE` / `USE` 仍为安全 `session`（放行且记 `kind:'session'`）。
  4. ✅ `withTimeout` 接 `AbortSignal` 真实取消 + 四个驱动 `cancellable` 能力位（PG CancelRequest / MySQL `KILL QUERY` 独立连接 / MSSQL `req.cancel()` / SQLite 如实 `false`）；`hello().capabilities.cancel` 如实上报。注：远端 HTTP/stdio 驱动的网络中断取消信号不在本批范围（`cancel` 仅对本地 `driver.execute` 路径生效）。
  5. ✅ stdio 默认 `shell: false`（保留显式 `shell:true` 逃生门，`.cmd` 精确包装）；`stdio.js` 分发 `notify` 与双向 `onRequest` 到 `ProviderManager`，触发 schema 缓存失效、`conn_lost` 广播与 facade 离线状态即时生效。新增 `scripts/test-batch2-contracts.cjs`（8 项契约测试）纳入 `npm test`。
- **批次 3：审批批处理与结构化工具结果（✅ 2026-12-26 已落地，`npm test` 全绿）**
  1. ✅ `session.pending`（队首兼容）+ `pendingQueue` + `deferredCalls`：挂起时通过轻量预扫把后续已知需确认的写操作放入队列（仅预签发令牌、不触发执行），`runSingleTool` 统一主循环与恢复执行逻辑。恢复支持单条 `{decision, token}`、批量 `{items:[{token, decision}], remainingDecision}`；同批按原顺序补齐所有 `tool_call_id` 响应，严格维持 `assistant.tool_calls` 与紧邻 `tool` 消息配对。剩余未决策项重新挂起询问，不擅自批准/执行。
  2. ✅ 新增 `ai-agent-core/core/tool-error.js`：统一输出 `{ ok:false, error:{ code, message, hint, retryable } }`；`pushTrace` 给 `error`/`blocked` 轨迹补 `errorCode`；`traceToReplayEvents` 生成带 `errorCode` 的 replay 事件并激活默认规则 `errorCodePresent`（`replay.js` 默认规则集现为 8 条）。
  3. ✅ `GuardPipeline.run` 修正聚合语义：`tokenNode` 在持有有效 `confirmToken` 时返回 `allow` 可覆盖前序 `semantic` 的 `confirm`，消除「模型主动带有效令牌仍二次挂起」与 `needsConfirm` 语义歧义。
  4. ✅ API 与前端：`GET /api/chat/state` 返回 `queue`/`pendingCount`；`POST /api/chat/confirm` 支持 `items` 批量决策与 `remainingDecision` 并校验 token 归属与有效期；`public/index.html` 确认卡片支持队列全批批准/拒绝、单项精确批准/拒绝，修复原前端把确认请求误发到 `POST /api/chat` 的问题；`demo.js` 与拓扑 B `embed-routes.js` 同步识别结构化错误码。
  5. ✅ 新增 `scripts/test-batch3-contracts.cjs`（6 项契约测试，覆盖严格配对不变式、部分批准/拒绝/继续挂起、未批准零写入、结构化错误与 errorCode 回放、HTTP 队列契约）并纳入 `npm test`；同步更新 `test-job-replay.cjs` 默认规则数量断言。
- **批次 4：Pi 式会话树与 JSONL 持久化（✅ 2026-12-26 已落地，`npm test` 全绿）**
  1. ✅ 新增 `ai-agent-core/core/session-tree.js`（`SessionTree`）：落盘 `<DATA_DIR>/sessions/<sessionId>.jsonl`，节点 `{ id, parentId, type, payload, at, originId? }`，类型含 `user`/`assistant`/`tool`/`summary`/`confirm`/`meta`/`reset`；当前叶子由最新追加节点（含 `checkout` 指针 `meta` 节点）确定，严格 append-only（先写 JSONL 一行再改内存）。加载时自动跳过非末行坏节点与非法 `parentId` 引用，并截断文件末尾无换行的撕裂半截行（`discardedTail` 计数），保证后续 append 独立成行。`sessionId` 严格校验 `[A-Za-z0-9_-]{1,128}` 防路径穿越。
  2. ✅ `memory.js` 新增 `buildSummaryText`（纯摘要生成器，优先 LLM 失败回退确定性摘要）；`agent-loop` 在 `pairCount(derivedHistory) >= COMPRESS_AFTER_PAIRS` 时只追加 `summary` 节点（携带 `tailFromNodeId` 标记保留尾部起点），**绝不删除或改写原始 user/assistant/tool 节点**。`SessionTree.contextMessages()` 按「`summary` + `tailFromNodeId..summary` 保留尾部 + `summary` 之后新对话」展开，并在展开出口统一跑 `sanitizeToolPairing`（去掉孤儿 tool、裁剪无回执 tool_calls、保留纯文本），保证模型上下文符合 OpenAI function-calling 配对契约。`reset` 同样非破坏（追加 `reset` + `confirm cleared` 节点截断新分支上下文，旧节点仍在 JSONL 与 `nodes` 中可查）。
  3. ✅ `SessionStore`（`session.js`）把 `session.history` 改为从当前分支 `derivedHistory()` 派生；`runAgentTurn` 把新 `user` 问题、带 `tool_calls` 的 `assistant`、`tool` 回执、最终 `assistant` 文本与 `confirm` 挂起/解除快照实时写入 `session._tree`。
     - **跨进程重启恢复**：重新 `store.get(id)`（或新进程）时从 JSONL 恢复 `history`、`providerIds` 及挂起态（`pending`/`pendingQueue`/`deferredCalls`/`allBatchCalls`/`originalToolCalls`/`headMessages`）。一次性确认令牌只活在内存 `Map`（作为安全边界不持久化明文密钥），重启后恢复挂起快照时**重新签发新令牌**（绑定相同 SQL/purpose/risk，仍需用户显式批准并通过完整 GuardPipeline 校验）；`resume` 进行中支持快照 `token` 过期自动重签。
  4. ✅ HTTP API（`hub-routes.js`）：`GET /api/sessions`（含树元信息）、`GET /api/sessions/:sessionId/tree`（结构/节点列表与 `discardedTail`）、`GET /api/sessions/:sessionId/context`、`POST /api/sessions/resume`（`nodeId` 切换当前会话叶子，`targetSessionId` 切到分叉新会话）、`POST /api/sessions/fork`（从 `nodeId` 分叉出独立新 `newSessionId`，复制根到分叉点的路径并保留 `originId` 溯源；原会话不受影响，可并行探索多条分支）。
  5. ✅ 审计哈希链（`infra/audit.js`）：新写入审计行携带 `chainSeq`、`prevHash`（创世 `64×0`）与 `hash = SHA256(canonicalJson(row 不含 hash))`；模块加载扫描既有 `audit.jsonl` 接续链尾。`verifyChain({file})` 返回 `{ ok, checked, legacyRows, skippedLines, headHash, brokenAtLine, reason }`：检出字段篡改、中间行删除、重排与带换行坏 JSON 的精确行号；升级前旧无 hash 行计为 `legacyRows` 兼容不误报，末尾无换行撕裂尾行计为 `skippedLines`。路由 `GET /api/audit/verify`。**诚实边界**：哈希链能发现本机文件被篡改/删行（防事后抵赖与误改），但攻击者若能重写整份文件并重算全部 hash，则无法抵御——它不是密钥签名的远程存证。
  6. ✅ 新增 `scripts/test-batch4-contracts.cjs`（7 项契约测试，含**真实独立子进程模拟进程退出后重启恢复挂起队列并批准落库 SQLite**、JSONL 撕裂尾恢复、非破坏性 summary/reset、HTTP fork/resume 与审计链篡改负样本）并纳入 `npm test`，全套 `npm test` 通过。
- **批次 5：双向协议、事件规范化、子代理与只读 MCP 门面（✅ 2026-12-27 已落地，`npm test` 全绿）**
  1. ✅ **双向 stdio 反向请求（Provider 子进程 → Agent Host）**：
     - `transport/stdio.js` 对端带 `method` + `id` 帧统一进入 `onRequest(method, params, msg)`（`provider-manager.js` 注入 `this.handleReverseRequest`），返回 `{ __replyError }` 或抛错时回写 JSON-RPC/协议 `error` 帧（`code: 'UNKNOWN_METHOD'` 等），绝不静默丢弃导致子进程永久挂起；未配 `onRequest` 时回退 `onNotify` 的显式返回值，返回 `undefined` 则明确回 `UNKNOWN_METHOD`。
     - `ProviderManager.handleReverseRequest(providerId, method, params)` 内建白名单方法：`host.ping`（`{ pong: true, ts, providerId }`）、`host.listProviders`（仅回 `id/name/dialect/mode/status`，绝不回传 `config` 连接串或密码）、`host.ui`（经事件总线广播 `provider_ui` 并回 `{ delivered: true }`）、`host.confirm`（挂起写入 `reverseRequests` 并通过 `emit({ event: 'host_request' })` 广播给 SSE；外部经 `replyReverseRequest` 回复；超时默认 60s 且可传 `timeoutMs`，**超时安全默认 `approved:false` 自动拒绝**并清理挂起项）。其他自定义方法支持 `registerHostRequestHandler(providerId, fn)` 显式注册，未注册一律回 `UNKNOWN_METHOD` 错误帧。可选 `onHostConfirm` 钩子供受控自动化策略预决策。
     - HTTP 接口：`GET /api/reverse-requests?providerId=` 查询待处理列表，`POST /api/providers/:id/reverse-requests/:requestId` 回 `{ approved: true|false }` 或 `{ decision: 'approve' }`。
  2. ✅ **Codex App Server 风格 Thread / Turn / Item 事件规范化与 SSE 断线续传**：
     - 新增 `core/thread-protocol.js`：导出单一事实源 `PROTOCOL_SCHEMA`（JSON Schema `$defs.Thread / Turn / Item / JsonRpcNotification`）、方法枚举（`thread/started|closed`、`turn/started|completed`、`item/started|delta|completed`）、Item 类型枚举（`userMessage, reasoning, toolCall, commandExecution, agentMessage, contextCompaction, approvalRequest`）、运行时校验 `validateEvent(frame)`（零第三方依赖，满足不引外部 ajv 依赖约束），以及纯状态机 `ThreadEventNormalizer`（`start` → `onProgress`（增量消费 `progress.trace`）→ `finish`）。保证不变式：每个 `item/started` 必有且仅有一个同 `item.id` 的 `item/completed` 收尾、未回执 `toolCall` 在 `finish` 时兜底闭合、`turn/completed` 恰好一次且为最后帧（`status` 为 `completed | failed | needsConfirmation`）。协议状态机放在 `core/` 纯层，不依赖 `api/` 或 `transport/`，符合 `check-deps.cjs` 分层门禁。
     - `api/turn-runner.js` 在 `startTurn` 中把规范化帧同步发布到会话 SSE 频道（保留原 `progress` / `turn_done` / `turn_error` 帧向后兼容），并标记 `session._threadStartedEmitted` 避免同会话重复发 `thread/started`。
     - `api/events.js`（`EventBus`）：维护全局与按频道有限环形缓冲（默认 2000 条），所有事件带单调递增 `seq`；SSE 帧写 `id: <seq>`，`GET /api/events/:channel` 与 `/api/events` 读取 `Last-Event-ID` 请求头或 `?lastEventId=` 查询参数：重连时先按序补发遗漏事件再进入实时订阅；游标早于缓冲起点时先发一条 `replay_gap` 事件提示客户端重新拉取状态（避免静默丢中间段）。新增 `GET /api/protocol/schema` 与 `GET /api/chat/turn/:id/events` 供外部客户端拉取契约与回放指定轮次事件。
  3. ✅ **子代理独立上下文只读分析（`core/subagent.js` + 内置工具 `run_subagent`）**：
     - 独立会话上下文：子代理使用全新内存会话对象（`history: []`），通过 `runAgentTurn` 的 `llmOverride` 隔离 `chat` 实现、`modelFile` 与 `maxSteps`（默认 8，硬上限 15），不读写主会话的 `history`、`_tree` 或 `pending` 挂起状态。工具返回值只包含精简摘要 `{ status, summary(≤4000字), findings, toolsUsed, queriesRun, steps, durationMs }`。
     - 强制只读：`wrapReadonlyFacade(facade)` 通过原型继承包装 facade（保留原型方法绑定，覆写 `mode:'readonly'` 与 `execute`）：先跑 `GuardPipeline(mode:'readonly', confirmWrites:false)` 再硬卡 `verdict.kind === 'query'`，`session`（如 `SET`/`USE`）与一切写/DDL 直接抛 `SUBAGENT_READONLY_DENIED`，再以 `mode:'readonly', kind:'query'` 调用底层执行。即使底层 Provider 配置为 `readwrite` 也绝不可能写入。
     - 防递归与预算护栏：子代理轮工具集通过 `registry.buildFor(providers, { excludeBuiltinNames: ['run_subagent'] })` 移除 `run_subagent`；主轮单轮最多调用 2 次 `run_subagent`，`task` 为空或超出预算返回结构化错误（`retryable:false`）；子代理支持 `timeoutMs` 超时（默认 90s，上限 300s），超时如实返回 `status:'timeout'` 不冒充完成。
  4. ✅ **只读 MCP Server 门面（`api/mcp-server.js` + stdio 入口 + HTTP `/mcp`）**：
     - 实现标准 MCP `2024-11-05` JSON-RPC 2.0 无状态门面：`createReadonlyMcpServer({ manager, token, runTurnImpl })` 导出 `handleMessage` / `handleRaw`（支持单帧与 batch 数组、通知消息返回 `null`、解析失败回 `-32700`、未知方法回 `-32601`）与 `checkHttpAuth(headers)`。
     - 仅暴露四个只读工具：`list_data_sources`、`query_database`、`describe_schema`、`ask_agent`，以及 `resources/list` 与 `resources/read`（`schema://<providerId>`）。不暴露任何 Provider 原生 `execute` 写方法、确认签发或管理接口。
     - `query_database` 硬约束：`GuardPipeline` `mode:'readonly'` 复核 + 强制 `verdict.kind === 'query'`（拒绝 `INSERT/UPDATE/DELETE/DROP/TRUNCATE/ALTER/SET/USE/PRAGMA 写/VACUUM` 以及多语句尾部拼接写），写尝试记录审计（`actor:'mcp_client'`）并返回 MCP `isError:true`；查询结果附 `content` 与 `structuredContent`（`rows/columns/rowCount/truncated/effectiveSql`）。`ask_agent` 使用严格只读包装后的 facade 池运行只读 Agent 轮次，只向外部回传最终 `answer` 与查询摘要。
     - 双接入形态：
       - **stdio**：`node ai-agent-core/mcp-server-stdio.js`（NDJSON 行协议，`stdout` 只输出合法 JSON-RPC 响应行、日志只写 `stderr`；启动时 `await manager.init()` 自动挂载 `data/config.json` 中配置的数据源）。Claude Desktop / Cursor 配置示例：
         `{ "mcpServers": { "ai-db-agent": { "command": "node", "args": ["D:/tools/db/ai-db-agent/ai-agent-core/mcp-server-stdio.js"] } } }`
       - **HTTP**：主服务新增 `POST /mcp`（无状态 Streamable HTTP JSON 响应；通知返回 `202`；`GET /mcp` 明确返回 `405`）。支持可选环境变量 `MCP_HTTP_TOKEN`：配置后强制校验 `Authorization: Bearer <token>`，未带或错误返回 `401`。未配置时仍仅绑定 `127.0.0.1`。
  5. ✅ **验收与诚实边界**：新增 `scripts/test-batch5-contracts.cjs`（7 项契约测试，含**真实 stdio Provider 子进程反向请求挂起与回复**、事件 Schema 与配对不变式、Last-Event-ID 断线补发、面对 `readwrite` SQLite 数据源子代理与 MCP 的写拒绝零变更验证、主服务 `/mcp` HTTP 与**真实独立 `mcp-server-stdio.js` 子进程**完整互通）并纳入 `npm test`，`npm test` 全绿。
     - **未实现/边界说明**：MCP HTTP 门面为无状态请求-响应模式（不支持服务端→客户端的 `sampling` 或 `elicitation` 长连接 SSE 订阅）；`ask_agent` 子轮内部同样受只读包装保护，但自然语言回答质量取决于本地模型；`ThreadEventNormalizer` 从现有 `trace` 结构派生规范化事件，尚未取代内部 `trace` 存储格式（向后兼容）。
