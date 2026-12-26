# AI 数据库管家 · Agent Runtime v2

以 **Agent Core 为中枢**的本地数据智能体：数据库客户端作为**可插拔能力方**接入，
既可以让 Agent 当宿主管理多个库（拓扑 A），也可以把 Agent 嵌进你自己的数据库工具（拓扑 B）。

模型只来自本机部署的开源大模型（llama.cpp Vulkan 托管子进程），代码层没有云端 API 入口。

```
拓扑 A（Agent as Hub）                         拓扑 B（Agent as SDK）
┌─────────────────────────┐                  ┌─────────────────────────┐
│  Agent Core             │                  │  你的数据库客户端         │
│  ├ Agent Loop           │                  │  ├ 自己的连接与权限        │
│  ├ Router / Memory      │◄── Provider ────►│  ├ 自己的确认 UI          │
│  ├ Guard Pipeline       │    Protocol      │  └ AgentClient（10 行）  │
│  ├ Tool Registry        │                  └──────────┬──────────────┘
│  └ Provider Manager     │                             │ 回调执行
└───┬────────┬────────┬───┘                  ┌──────────▼──────────────┐
    │        │        │                      │  Agent 只做编排与解读     │
 SQLite   stdio     HTTP / MCP               │  执行权始终在客户端        │
 (内置)   子进程    远程客户端                 └─────────────────────────┘
```

## v1 → v2 的关键变化

| 维度 | v1 | v2 |
|------|----|----|
| 主体 | 数据库工具 + 内嵌 AI | Agent Core 为中枢，数据库是能力方 |
| 数据库层 | 硬编码 4 种驱动 | Provider Protocol：内置 / stdio / HTTP / MCP |
| 工具集 | 固定 `get_schema` / `run_sql` | 动态发现，按数据源命名空间装配 |
| 安全 | 单文件守卫绑死 Agent | 可插拔守卫管道 + Provider 钩子 + 确认令牌 |
| 接入方向 | 单向 | 双向（Agent 挂载客户端 / 客户端嵌入 Agent） |

## 快速开始

```powershell
cd D:\tools\db\ai-db-agent
npm install          # 已安装
npm run seed         # 初始化 data/demo.sqlite（会重置演示数据）
npm start            # http://127.0.0.1:3820
```

打开界面后左侧已迁移 v1 的演示库连接；勾选数据源即可提问，例如：

- 「看看有哪些表」
- 「统计各部门人数和平均薪资」
- 「查一下周婷的职位和薪资」
- 「给研发部每人涨薪 10%」（读写模式，会签发确认令牌）

`data/config.json` 中 v1 的 `connections` 会自动迁移为内置 Provider（id 保持不变）。

## 数据源接入（拓扑 A）

界面「＋ 接入」支持四种方式，CLI/API 等价：

| 方式 | 适用场景 | 配置 |
|------|---------|------|
| **内置** | SQLite / MySQL / PostgreSQL / SQL Server | 连接参数 |
| **stdio** | 外部 CLI 客户端，每 Provider 一个进程 | `cmd` + `args`（按行 JSON 协议） |
| **HTTP** | 常驻客户端或远程客户端 | `url`，实现 `POST /rpc` + `GET /health` |
| **MCP** | 现成 MCP 数据库 Server，零改造 | `cmd`/`url`，适配器自动翻译 |

```bash
# 内置
curl -X POST http://127.0.0.1:3820/api/providers -H "Content-Type: application/json" -d '{
  "kind":"builtin","name":"演示库","type":"sqlite","mode":"readonly",
  "config":{"database":"D:/tools/db/ai-db-agent/data/demo.sqlite"}
}'

# 外部客户端（stdio）
curl -X POST http://127.0.0.1:3820/api/providers -H "Content-Type: application/json" -d '{
  "kind":"stdio","name":"我的客户端","mode":"readonly",
  "config":{"cmd":"node","args":["scripts/fixtures/stdio-provider.js","data/demo.sqlite"]}
}'

# 现成 MCP Server
curl -X POST http://127.0.0.1:3820/api/providers -H "Content-Type: application/json" -d '{
  "kind":"mcp","name":"PG MCP","mode":"readonly","dialect":"postgres",
  "config":{"transport":"stdio","cmd":"npx","args":["-y","@modelcontextprotocol/server-postgres","$PG_URL"]}
}'
```

### Provider Protocol

与 MCP 的 tools/resources 语义兼容，补充能力协商与确认令牌：

```jsonc
// 能力协商
{ "method": "provider.hello", "params": { "id": "...", "dialect": "postgres",
  "capabilities": { "schema": true, "execute": true, "explain": true,
                    "modes": ["readonly"], "maxRows": 200, "timeoutMs": 30000 },
  "tools": [ /* 相对工具定义 */ ] } }

// schema（带版本，304 语义）
{ "method": "db.schema", "params": { "since": "v17" } }
{ "result": { "notModified": true, "version": "v17" } }

// 执行（写操作必须带令牌）
{ "method": "db.execute", "params": {
  "sql": "UPDATE ...", "purpose": "把部门 A 预算上调 10%",
  "confirmToken": "c-9f3a", "mode": "readwrite" } }

// 主动事件
{ "method": "notify", "params": { "event": "schema_changed" | "conn_lost" | "mode_changed" } }
```

传输绑定：`inproc`（进程内函数调用）、`stdio`（每 Provider 一个子进程）、`http`（远程/常驻）。

## 守卫管道（4 层可插拔）

```
用户请求 → Agent 语义守卫 → Provider 领域守卫 → 资源护栏（单语句 / LIMIT / 超时）
        → 确认令牌 → 驱动层只读会话 → 数据库
```

- **语义守卫**：语句切分感知引号/注释；只读拦截；`GRANT/REVOKE/DROP DATABASE` 始终拦截；CTE 写、PRAGMA 写、字符串注入均封堵。
- **Provider 钩子**：数据源可注入自己的规则（表级禁写、必须写 purpose、仅允许某些动词）。
- **资源护栏**：一次一条语句；查询自动注入 `LIMIT`（SQLite/MySQL/PG），MSSQL 用 `TOP` 包裹；超时终止等待。
- **确认令牌**：写操作签发 `c-...` 一次性令牌，绑定数据源 + SQL 指纹 + 5 分钟有效期；Provider 执行前消费，重放/篡改/换库均拒绝。

## 拓扑 B：把 AI 嵌入你的客户端

```js
import { AgentClient } from '@ai-db-agent/sdk';

const agent = new AgentClient({ server: 'http://127.0.0.1:3820' });
agent.onExecute(async (req) => {                 // Agent 回调到这里
  const ok = await myGuiApp.confirmDialog(req.sql, req.purpose);
  if (!ok) return { status: 'rejected' };
  return myGuiApp.runSql(req.sql);               // 客户端自己的连接与权限
});
await agent.connect();
const result = await agent.chat('统计各部门平均薪资', { connection: myGuiApp.currentConn });
```

回调服务只监听回环；连接密码不出客户端，Agent 只拿到 `dialect / mode / schema`。
完整示例：`sdk/examples/embed-in-cli`（可运行）、`sdk/examples/embed-in-gui`（Electron 片段）。

## REST / 事件 API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET/POST | `/api/providers` | 数据源列表 / 接入 |
| PUT/DELETE | `/api/providers/:id` | 编辑（空密码保留原值）/ 移除 |
| POST | `/api/providers/test` | 测试未保存的接入配置 |
| GET | `/api/providers/:id/schema` | 表结构（带版本） |
| GET | `/api/providers/:id/tools` | 能力协商结果 + 工具 |
| POST | `/api/providers/:id/query` | 控制台执行（同样过守卫） |
| POST | `/api/providers/:id/explain` | EXPLAIN 预检 |
| GET | `/api/tools` · `/api/guard/pipeline` | 动态工具清单 / 守卫拓扑 |
| GET | `/api/audit` | 审计日志（AI / 控制台 / SDK） |
| POST | `/api/chat` | 发起一轮（立即返回 turnId） |
| GET | `/api/chat/turn/:id` | 轮询进度与结果 |
| POST | `/api/chat/confirm` | 批准/拒绝写操作（令牌） |
| POST | `/api/chat/reset` · GET `/api/chat/state` | 会话管理 |
| GET | `/api/events/:channel` | SSE：进度、schema_changed、conn_lost |
| POST | `/agent/clients` · `/agent/chat` | 拓扑 B 客户端注册 / 发起对话 |
| GET | `/agent/turn/:id` · `/agent/events/:sessionId` | 拓扑 B 结果与事件 |
| POST | `/agent/result` | 异步回调结果回传 |
| GET/PUT | `/api/llm` · `/api/security` | 模型与安全设置 |
| GET/POST | `/api/engine/*` · `/api/llamaserver/*` | 本地推理引擎状态与管理 |

## 模型与性能

- **演示模式（默认）**：零依赖规则引擎，完整跑通协议、守卫、确认与两种拓扑。适合先体验与自动化测试。
- **真实推理**：内置 llama.cpp 官方 **Vulkan** 构建（`bin/llamaserver/`）作为托管子进程，仅监听回环；显存不足自动逐级降低 GPU 层数（99 → 16 → 0），空闲 10 分钟自动停止。
- **复杂度路由**：简单查询走小模型（Qwen3-4B），分析类任务走深度档（7B / Coder MoE），单轮内热切换。
- **Schema 前置注入**：服务端直接读表结构放进系统消息，省掉 `get_schema` 整轮 LLM 往返。
- **Qwen3 注意**：思维链模型默认把推理写入 `reasoning_content`，应用已注入 `enable_thinking: false`。

实测（i7-8750H / GTX 1050 Ti 4GB）：3B 全量 GPU 端到端 18–26s；7B 混合推理约 211s；
Qwen3-Coder-30B-A3B（`-ot exps=CPU`）质量最佳但需要 32GB 内存。模型放入 `models/` 后在设置中选择。

## 目录结构

```
ai-db-agent/
├─ ai-agent-core/            # 通用 Agent 运行时（与数据库解耦）
│  ├─ server.js              # Express 装配与入口
│  ├─ core/                  # agent-loop / router / memory / confirm / session
│  ├─ llm/                   # provider 分发 / llamaserver / demo / 内联工具解析
│  ├─ prompts/               # 10 个提示词模板（md）+ 动态注入
│  ├─ registry/              # tool-registry / guard-pipeline / provider-manager
│  ├─ transport/             # inproc / stdio / http / mcp-adapter
│  ├─ api/                   # hub-routes（A）/ embed-routes（B）/ events（SSE）/ http-kit
│  └─ infra/                 # config / audit / trace
├─ providers/                # 内置 Provider：sqlite / mysql / postgres / mssql
│  └─ _kit/                  # Provider 基类 + 可注入守卫钩子
├─ sdk/                      # 客户端嵌入 SDK（AgentClient + CallbackServer + 示例）
├─ public/index.html         # 前端单页（无构建步骤）
├─ bin/llamaserver/          # llama.cpp Vulkan 构建（不入库）
├─ models/                   # GGUF 模型（不入库）
├─ scripts/                  # seed / smoke / fixtures / bench
├─ docs/ARCHITECTURE.md      # 架构设计与提示词全文
└─ data/                     # config.json + demo.sqlite + logs/audit.jsonl
```

## 测试

```powershell
npm run smoke        # 46 项：守卫 / 协议 / 四种接入 / 双拓扑
npm test             # smoke + 内联解析 + 分层门禁 + 批次 1~5 契约 + 评测/建议测试
npm run test:batch5  # 批次 5：双向 stdio、Thread/Item 事件、子代理、只读 MCP 门面
```

### 批次 5 新能力速览

- **双向 stdio 反向请求**：stdio Provider 子进程可主动向宿主请求 `host.ping` / `host.listProviders` / `host.ui` / `host.confirm`；`host.confirm` 挂起后在 `GET /api/reverse-requests` 可查，并通过 `POST /api/providers/:id/reverse-requests/:requestId` 批准/拒绝，超时安全默认拒绝。
- **Codex 风格 Thread / Turn / Item 事件**：`GET /api/protocol/schema` 返回协议 JSON Schema；`/api/events/:channel` 与 `/api/events` 支持 `Last-Event-ID` 断线补发（缺口过大时下发 `replay_gap`）；`GET /api/chat/turn/:id/events` 回放指定轮次的规范化事件。
- **子代理分析（`run_subagent`）**：内置工具，用独立上下文与强制只读 facade 跑跨库/多表探索子任务，只向主对话回传摘要；禁嵌套调用子代理，最大步数与超时受控。
- **只读 MCP Server 门面（供外部 AI 挂载本 Agent）**：仅提供 `list_data_sources`、`query_database`（强制 `kind==='query'` 纯查询，连 SET/多语句写也拒绝）、`describe_schema`、`ask_agent` 四个工具与 `schema://<id>` 资源：
  - **stdio 挂载**（Claude Desktop / Cursor）：
    ```json
    {
      "mcpServers": {
        "ai-db-agent": {
          "command": "node",
          "args": ["D:/tools/db/ai-db-agent/ai-agent-core/mcp-server-stdio.js"]
        }
      }
    }
    ```
  - **HTTP 挂载**：`POST http://127.0.0.1:3820/mcp`（MCP `2024-11-05` Streamable HTTP 无状态 JSON-RPC；如设置环境变量 `MCP_HTTP_TOKEN`，请求须带 `Authorization: Bearer <token>`）。

冒烟测试使用隔离的临时数据目录（`AI_DB_AGENT_DATA_DIR`），不会改动真实配置。

## 内置 Provider 的回退移除条件

内置 Provider（`providers/sqlite|mysql|postgres|mssql`）保留是经过裁定的过渡方案，
不是永久架构。只有**同时**满足以下条件才允许删除内置 Provider，改为全部经
`mcp-facade` 接入：

1. `mcp-facade` 的 stdio 与 HTTP 两种 transport 连续 **两个发布周期** 稳定，
   且 `scripts/mcp-facade-e2e-test.cjs` 或等价 e2e 在 CI 连续全绿；
2. mcp-facade 覆盖内置 Provider 当前承担的全部能力（连接/会话、目录树、执行、
   风险门禁与确认令牌、结果形状），并有一条真实 SQLite + 一条网络数据库的回归；
3. `data/config.json` 的 v1 connections 迁移到 MCP provider 配置有自动化脚本，
   且旧配置在迁移失败时可回滚；
4. 文档与示例不再默认内置 Provider。

未满足前，内置 Provider 是受支持的回退路径，不得以“架构上应该走 facade”为由
提前删除。满足后删除也应保留一个版本的兼容读取层，避免用户配置静默失效。

## 安全与已知边界

- 服务仅监听 `127.0.0.1`；`data/config.json` 含数据库密码明文，请勿提交或分享。
- 生产建议：为 AI 单独建低权限账号；只读数据源配只读账号，形成双保险。
- 会话历史与写操作挂起快照持久化为 append-only JSONL 会话树（`data/sessions/<sessionId>.jsonl`，支持 resume / fork / 非破坏性 summary）；运行中轮次进度仍存内存重启清空。一次性确认令牌只存内存，重启恢复挂起项时会重签令牌，仍需用户显式批准并通过守卫复核。审计 JSONL 记录带 `prevHash`/`hash` 哈希链，可通过 `GET /api/audit/verify` 校验是否被事后篡改（能检测本机改动，非远程密钥存证）。
- MCP 适配器覆盖 stdio 与简单 HTTP JSON-RPC；依赖 MCP Streamable HTTP/SSE 的 Server 需额外适配。
- 远程 Provider 以访问令牌（`Authorization: Bearer`）保护，仅用于受信内网。
- `desktop/` 是 v1 的 Wails 桌面端，未纳入本次重构；本次重设计以 Node Agent Runtime 与 Web 工作台为准。
