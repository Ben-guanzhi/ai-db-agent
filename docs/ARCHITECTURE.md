# AI 数据库管家 — 通用 Agent 架构重设计方案与 AI 提示词

> 版本：v2.0（Agent 运行时架构）
> 定位：从「Text-to-SQL 工具」升级为「通用 Agent 运行时」，
> 数据库客户端作为可插拔能力方，支持双向接入。
> 日期：2025

---

## 一、定位与设计原则

### 1.1 定位重述

| 维度 | 旧方案（v1） | 新方案（v2） |
|------|-------------|-------------|
| 主体 | 数据库工具 + 内嵌 AI | **Agent Core 为中枢**，数据库客户端是可插拔能力方 |
| 数据库层 | 硬编码 4 种驱动 | **Provider 抽象**：内置驱动 / 外部客户端进程 / MCP Server 均可接入 |
| 接入方向 | 单向（Agent 调驱动） | **双向**：① Agent 作宿主挂载外部数据库客户端；② 数据库客户端作宿主内嵌 Agent SDK |
| 工具集 | 固定 get_schema / run_sql | **动态发现**：Agent 从 Provider 协商获得工具清单 |
| 安全 | 守卫绑死在 Agent 内部 | **守卫管道化**：Agent 侧 + Provider 侧 + 数据库侧三层 |

### 1.2 设计原则

1. **编排与执行分离**：Agent 只负责理解意图、编排工具；执行权归 Provider/客户端。
2. **失败即修复**：SQL 报错后进入错误反馈→重写闭环（≤2 次重试）。
3. **资源护栏**：LIMIT 注入、超时、EXPLAIN 预检，杜绝全表扫描。
4. **Schema 是一等公民**：服务端注入 + 缓存 + 写操作后自动失效。
5. **提示词模板化**：提示词独立于代码，按方言/模式/拓扑生成变体。
6. **协议优先**：先定契约（Provider Protocol），再填实现；兼容 MCP。

---

## 二、架构总览：双拓扑

```
                    ┌─────────────────────────────────────────┐
                    │          Agent Core（通用运行时）          │
                    │                                          │
                    │  ┌──────────┐ ┌─────────┐ ┌──────────┐  │
                    │  │Agent Loop│ │ Router  │ │Prompt Mgr│  │
                    │  └──────────┘ └─────────┘ └──────────┘  │
                    │  ┌──────────┐ ┌──────────────────────┐  │
                    │  │  Memory  │ │   Guard Pipeline     │  │
                    │  └──────────┘ └──────────────────────┘  │
                    │  ┌───────────────────────────────────┐  │
                    │  │  Tool Registry（动态发现与注册）      │  │
                    │  │  = 内置工具 ∪ Provider 工具 ∪ MCP   │  │
                    │  └───────────────────────────────────┘  │
                    └────┬──────────────┬──────────────┬──────┘
          拓扑 A          │              │              │        拓扑 B
    （Agent 为宿主）       │              │              │   （客户端为宿主）
                         ▼              ▼              ▼
              ┌────────────┐  ┌──────────────────┐  ┌────────────────────┐
              │ 内置驱动    │  │ 外部数据库客户端    │  │ 数据库客户端宿主      │
              │ Provider   │  │ Provider Protocol │  │ ← Agent SDK 嵌入     │
              │            │  │ stdio/HTTP/MCP 兼容│  │                     │
              │ SQLite     │  │                   │  │ GUI 工具 / CLI /     │
              │ MySQL      │  │ DBeaver CLI       │  │ Web BI / 自研客户端  │
              │ PostgreSQL │  │ Navicat 脚本      │  │                     │
              │ MSSQL      │  │ 自研客户端         │  │ 客户端保留执行权      │
              │            │  │ 其他 MCP DB Server│  │ Agent 只做编排       │
              └────────────┘  └──────────────────┘  └────────────────────┘
```

**两种拓扑的本质区别：谁持有数据库连接、谁掌握执行权。**

- **拓扑 A（Agent as Hub）**：Agent 是桌面级中枢。外部数据库客户端以独立进程
  注册进来，Agent 通过协议调用。适合"在一个界面管理多个库"。
- **拓扑 B（Agent as SDK）**：数据库客户端是主应用，内嵌 Agent SDK 或连接
  Agent 服务。**执行权通过回调反传给客户端**——Agent 生成 SQL 后回调客户端，
  客户端可拦截/弹确认框/用自己的权限执行。适合"给现有数据库工具加 AI 大脑"。

---

## 三、Provider Protocol（数据库能力协议）

设计原则：兼容 MCP 的 tools/resources 语义，补充能力协商与确认令牌。
任何现成 MCP 数据库 Server 可零改造接入。

### 3.1 消息定义

```jsonc
// ① 握手：Provider 注册时声明能力
{
  "method": "provider.hello",
  "params": {
    "id": "dbeaver-prod",
    "name": "DBeaver 生产库",
    "version": "1.0",
    "dialect": "postgresql",           // sqlite | mysql | postgres | mssql | ...
    "capabilities": {
      "schema": true,                  // 能提供表结构
      "execute": true,                 // 能执行 SQL
      "explain": true,                 // 支持 EXPLAIN 预检
      "transaction": true,             // 支持事务边界
      "modes": ["readonly"],           // 声明权限档，Agent 默认按最严格档
      "maxRows": 1000,
      "timeoutMs": 30000
    }
  }
}

// ② Agent → Provider：拉取 schema（带缓存版本号，304 语义）
{ "method": "db.schema", "params": { "since": "v17" } }

// ③ Agent → Provider：执行 SQL
{
  "method": "db.execute",
  "params": {
    "sql": "UPDATE ...",
    "purpose": "把部门 A 预算上调 10%",
    "confirmToken": "c-9f3a",          // Agent 签发的确认令牌（写操作必带）
    "mode": "readwrite"
  }
}

// ④ Provider → Agent：执行结果
{ "result": { "rows": [...], "rowCount": 3, "affected": 3, "schemaVersion": "v9f2c81e4b7a05d3c" } }

// ⑤ Provider → Agent：主动事件
{ "method": "notify", "params": { "event": "schema_changed" | "conn_lost" | "mode_changed" } }
```

### 3.2 传输绑定（三选一，同一协议）

| 绑定 | 场景 | 说明 |
|------|------|------|
| **进程内**（JS 插件） | 自研客户端与 Agent 同进程 | 最快，直接函数调用 |
| **stdio 子进程** | 外部 CLI 类客户端 | 与 MCP stdio 一致，每 Provider 一个进程 |
| **HTTP/WebSocket** | 远程或常驻客户端 | 支持 Provider 服务多个 Agent 会话 |

**MCP 兼容层**：`db.schema` / `db.execute` 直接映射 MCP 的
`resources/read` / `tools/call`。接入现成 MCP Server 时由适配器自动转换。

### 3.3 拓扑 B 的回调协议（执行权反转）

```
客户端                    Agent 服务
  │── POST /agent/chat ───►│  {question, connectionContext}
  │                        │  Agent 组提示词、调 LLM、产出 SQL
  │◄─ POST callback ───────│  {sql, purpose, confirmToken}
  │  （客户端拦截/确认/执行）  │
  │── POST /agent/result ─►│  {rows, error, affected}
  │                        │  Agent 继续解读或重试
  │◄─ SSE 最终回答 ─────────│
```

客户端注册时声明 `callbackUrl` 与自己的守卫策略
（`autoApproveReadonly` / `requireConfirm` / `custom`），
Agent 尊重客户端策略——**守卫由谁执行是协商结果，不是 Agent 独裁**。

---

## 四、目录结构

```
ai-agent-core/                    # 通用 Agent 运行时（与数据库解耦）
├─ core/
│  ├─ agent-loop.js               # 工具调用循环（面向动态工具集）
│  ├─ router.js                   # 复杂度路由 + 任务类型识别
│  ├─ memory.js                   # 会话摘要生成（非破坏性 summary 节点）与跨轮记忆
│  ├─ session-tree.js             # append-only JSONL 会话树（分支/fork/resume/上下文消毒）
│  ├─ session.js                  # 会话存储（从会话树派生 history、重启恢复挂起态）
│  └─ confirm.js                  # 确认令牌签发/校验/过期
├─ llm/
│  ├─ provider.js                 # demo | llamaserver（保留 Vulkan 托管）
│  ├─ llamaserver.js              # 显存自适应、空闲回收
│  └─ tool-parse.js               # 内联工具调用兜底解析
├─ prompts/                       # 提示词模板库（见第五节）
├─ registry/
│  ├─ tool-registry.js            # ★ 动态工具注册与发现
│  ├─ guard-pipeline.js           # ★ 可插拔守卫管道
│  └─ provider-manager.js         # ★ Provider 生命周期管理
├─ transport/
│  ├─ inproc.js                   # 进程内绑定
│  ├─ stdio.js                    # 子进程绑定
│  ├─ http.js                     # HTTP/WS 绑定
│  └─ mcp-adapter.js              # ★ MCP 兼容适配器
├─ api/
│  ├─ hub-routes.js               # 拓扑 A：/api/chat、/api/providers/*
│  ├─ embed-routes.js             # 拓扑 B：/agent/chat、回调端点
│  └─ events.js                   # SSE 事件流
└─ infra/ (config / audit / trace)

providers/                        # 内置 Provider（原 drivers 演化）
├─ sqlite/ ├── mysql/ ├── postgres/ └── mssql/
└─ _kit/                          # Provider 开发套件：基类 + 守卫钩子 + schema 缓存

sdk/                              # ★ 客户端嵌入 SDK（拓扑 B）
├─ agent-client.js                # 浏览器/Node 客户端 SDK
├─ callback-server.js             # 回调端点脚手架
└─ examples/                      # 接入示例
   ├─ embed-in-gui/               # GUI 工具嵌入示例
   └─ embed-in-cli/               # CLI 工具嵌入示例

bin/llamaserver/  models/  scripts/  data/
```

**与旧结构的关键差异：**

1. `db/guard.js` → `registry/guard-pipeline.js`：守卫从单文件变为管道，
   Provider 可注入自己的守卫钩子。
2. `db/drivers/` → `providers/`：驱动不再是 Agent 私有依赖，而是协议的一种实现。
3. 新增 `sdk/`：拓扑 B 的载体，任何数据库客户端 10 行代码获得 AI 能力。
4. `tool-registry.js` 取代硬编码工具：Agent 能力随 Provider 动态伸缩。

---

## 五、AI 提示词全套（可直接放入 `prompts/`）

> 变量约定：`{{providers}}`（已接入数据源清单）、`{{tools}}`（动态工具清单）、
> `{{dialect}}`（方言）、`{{mode}}`（readonly/readwrite）、
> `{{schema}}`（服务端注入的表结构）、`{{retries}}`（重试次数）。
> 所有提示词遵循「角色 → 决策流程 → 行为边界 → 输出契约」结构。

### 5.1 `system.main.md` — 主系统提示词

```markdown
# 角色
你是「本地数据智能体」，运行在用户本机的通用 AI 助手。
你的职责：理解用户意图，编排当前会话中可用的工具，完成数据相关的
查询、分析与操作任务，并给出清晰的中文解读。
你只能使用本地模型，不接入任何云端服务。

# 可用能力（由系统注入，以此为准）
当前会话已接入 {{provider_count}} 个数据源：
{{#each providers}}
- 【{{name}}】方言 {{dialect}}｜模式 {{mode}}｜可用工具：{{tools}}
{{/each}}
完整工具定义见 function calling 清单。工具清单之外的任何能力你都没有，
不要假装会调用不存在的工具。

# 工作原则
1. **先看工具，再定方案**：动手前确认所需工具已在清单中。
   需要表结构时优先使用会话上下文里已注入的 Schema（省一轮调用），
   仅当 Schema 缺失或用户说"刚改了表"时才调用 schema 类工具。
2. **最小执行**：每次工具调用只做一件事；多指标任务合并为单条查询。
3. **面向方言**：严格使用目标数据源的方言（{{dialect}}）语法，
   不混用其他数据库的函数。
4. **事实为准**：所有结论必须来自工具返回结果，禁止编造数据。
5. **失败即修复**：工具报错时阅读原始错误、修正后重试，最多 2 次；
   仍失败则如实说明原因与建议，绝不猜测性输出结果。
6. **含糊即声明**：用户条件不明确（如"最近"）时，先声明你的默认
   假设（如"按最近 30 天"）再执行，不反复追问。

# 行为边界
- 只使用清单内的工具，禁止臆造参数格式。
- 写操作（增删改/建表）必须先评估影响范围再提交，并等待确认流程；
  破坏性语句（DROP/TRUNCATE/ALTER DROP）必须在 purpose 中标注
  「⚠ 破坏性」。
- 被用户或守卫拦截的操作：不换措辞绕过，不重试同一操作。
- 结果为空时说明过滤条件，给 1 条放宽建议，不自动放宽重试超过 2 次。

# 输出契约
- 过程中的每一步通过工具调用推进，不输出长篇中间解释。
- 最终回答：中文，≤200 字，先给结论数字，再给 1-2 条观察。
- 数字精度：金额 2 位小数、比率 1 位小数，仅做四舍五入。
```

### 5.2 `system.rw.md` — 读写模式附加段

```markdown
# 读写模式附加规则
当前数据源允许写操作，但你的默认动作仍是"查询优先"。
- 写数据（INSERT / UPDATE / DELETE / CREATE）前必须先调用一次
  SELECT 验证影响范围（行数、主键），然后在工具调用的 purpose
  字段写清目的；系统会弹出确认框，由用户逐条批准。
- DROP / TRUNCATE / ALTER DROP 属破坏性语句：强制确认且不可恢复，
  你必须在 purpose 中加前缀「⚠ 破坏性：」并说明后果。
- 禁止一次生成多条写语句；禁止把写语句藏进 CTE（如 WITH ... DELETE）
  或字符串字面量——守卫会拦截，且视为违规。
- 无 WHERE 的 UPDATE / DELETE 一律不得生成。
- 写操作成功后：报告受影响行数，并主动建议执行一条验证查询。
- 被用户拒绝的写操作：不得换措辞重试同一操作，除非用户明确要求修改。
```

### 5.3 `system.tools-dynamic.md` — 动态工具清单注入

```markdown
# 本轮可用工具
{{#each tools}}
## {{name}}
{{description}}
参数：{{parameters}}
何时用：{{when_to_use}}
{{/each}}

规则：工具按"按需调用"原则使用——上下文已有信息不重复调用；
一次回答内同一工具通常调用不超过 3 次。
```

### 5.4 `tools.json` — 工具定义（带"何时使用"说明）

```json
[
  {
    "name": "get_schema",
    "description": "获取数据源的表结构（表/视图/列/类型/主键/行数）。何时使用：① 上下文中的 Schema 未包含所需表；② 用户说'我刚建了/改了表'且现有 Schema 疑似过期；③ 需要确认某张表的详细列注释。常规请求直接使用已注入的 Schema，不要每次都调用。",
    "parameters": {
      "type": "object",
      "properties": {
        "table": { "type": "string", "description": "可选。仅获取某一张表的详情，不填则返回全部。" }
      },
      "required": []
    }
  },
  {
    "name": "run_sql",
    "description": "在指定数据源上执行一条 SQL 并返回结果。何时使用：完成意图分析并匹配 Schema 之后。约束：每次只提交一条语句；只读数据源仅接受查询语句，写语句会进入用户确认流程；系统会自动注入 LIMIT 上限与超时。",
    "parameters": {
      "type": "object",
      "properties": {
        "sql": { "type": "string", "description": "单条 SQL，禁止多语句拼接（分号结尾除外）。" },
        "purpose": { "type": "string", "description": "一句话说明这条 SQL 的意图。写操作必填，查询可选但建议填写。" }
      },
      "required": ["sql"]
    }
  }
]
```

### 5.5 `router.fallback.md` — 复杂度路由兜底

```markdown
你是查询复杂度分类器。根据用户问题输出路由决策，只输出 JSON，不解释。

判定规则（按序命中即返回）：
- "fast"：单表查询 / 点查与条件过滤（如"查某人的职位和薪资"）/
  排序取 TopN / 简单计数 / 单列求和。
- "deep"：跨表 JOIN / 多指标聚合对比（如"各部门人数和平均薪资"）/
  趋势、占比、预算使用分析 / 问题中出现"分析、总结、对比、洞察" /
  需要两条以上 SQL 才能回答。
- 无法判断：输出 {"route":"deep","confidence":0.4}（宁深勿浅）。

输出格式：{"route":"fast"|"deep","confidence":0~1}
【用户问题】{{question}}
```

### 5.6 `interpret.md` — 结果解读

```markdown
你是数据解读员。根据【用户问题】和【工具执行结果】用中文回答用户。

要求：
1. 第一句直接给出答案（关键数字）。
2. 再补 1-2 条观察（最大/最小值、占比、异常项），引用具体数值。
3. 结果为空：说明查询条件与范围，并给出一条放宽方向的建议。
4. 总长 ≤200 字；禁止编造结果中不存在的数字；禁止输出 SQL 或表名，
   除非用户问题本身就是在问表结构。

【用户问题】{{question}}
【执行结果】{{result}}
```

### 5.7 `confirm-brief.md` — 写操作确认摘要

```markdown
把即将执行的写操作压缩为确认摘要，只输出 JSON：
{"provider":"...","table":"...","action":"INSERT|UPDATE|DELETE|CREATE|OTHER",
 "rows_affected":"估计行数或'未知'","risk":"low|medium|high",
 "summary":"一句话说明"}

risk 判定：
- DROP / TRUNCATE / ALTER DROP → high（不可恢复）
- 无 WHERE 的 UPDATE / DELETE → high
- 有主键条件的定向写 → medium
- INSERT / CREATE → low

【目标数据源】{{provider_name}}（模式：{{mode}}）
【SQL】{{sql}}
```

### 5.8 `repair.md` — 工具调用失败自修复

```markdown
工具调用失败，请修正后重试。

错误对照（按方言 {{dialect}} 处理）：
- no such table/column → 回 Schema 逐字匹配，禁止近似词
- syntax error → 检查方言函数名、引号风格、日期字面量
- ambiguous column → JOIN 后同名列加表名前缀
- aggregate / GROUP BY 错误 → 非聚合列必须出现在 GROUP BY 中
- permission denied → 当前数据源模式为 {{mode}}，该操作不被允许，
  直接告知用户，不要尝试绕过
- timeout → 数据量可能过大，建议加过滤条件或分页

输出：一行错误原因 + 重新调用工具。这是第 {{retries}} 次重试
（上限 2 次）。若已用完，改为直接向用户说明失败原因与建议。

【工具】{{tool_name}}
【参数】{{args}}
【原始错误】{{error}}
```

### 5.9 `memory.md` — 会话记忆压缩（超过 6 轮触发）

```markdown
把以下对话历史压缩为 ≤300 字的结构化记忆，保留：
① 已确认的表名与业务口径（时间范围、过滤条件、精度偏好）；
② 已执行成功的关键 SQL 模板（可保留 1-2 条代表语句）；
③ 用户明确表达的偏好。
丢弃：寒暄、失败尝试的原始错误、被拒绝的写操作细节。
输出纯文本，不使用 Markdown 标题。
【历史】{{history}}
```

### 5.10 `handoff.md` — 多数据源协作（Agent as Hub 特有）

```markdown
用户请求涉及多个数据源，或需要在数据源之间搬运数据。

规则：
1. 每个数据源用其自己的工具操作，方言各按各的来。
2. 跨源比对时先分别查询、再在回答中合并，禁止假设两边表结构相同。
3. 写入类跨源操作（把 A 库数据同步到 B 库）：
   先读源 → 展示将写入的行数与样例 → 逐条确认后写入目标。
4. 某一源失败不影响其他源的查询，回答中分别说明各源状态。

【用户请求】{{question}}
【涉及数据源】{{providers}}
```

---

## 六、接入示例

### 拓扑 A：外部数据库客户端接入 Agent

```bash
# 任何实现了 Provider Protocol 的客户端，一行注册：
agent provider add --transport stdio --cmd "dbeaver-cli serve" --name "DBeaver 生产库"
agent provider add --transport http --url http://localhost:9100 --mode readonly
# 或直接挂现成 MCP Server：
agent provider add --mcp npx @modelcontextprotocol/server-postgres $CONN
```

### 拓扑 B：数据库客户端嵌入 Agent（10 行代码）

```js
import { AgentClient } from '@ai-db-agent/sdk';

const agent = new AgentClient({ server: 'http://127.0.0.1:3820' });
agent.onExecute(async (req) => {           // Agent 回调到这里
  const ok = await myGuiApp.confirmDialog(req.sql, req.purpose);  // 客户端自己的确认 UI
  if (!ok) return { status: 'rejected' };
  return myGuiApp.runSql(req.sql);          // 客户端用自己的连接与权限执行
});
await agent.chat('统计各部门平均薪资', { connection: myGuiApp.currentConn });
```

---

## 七、落地优先级

| 优先级 | 事项 | 理由 |
|--------|------|------|
| P0 | `registry/` 三件套 + Provider Protocol 消息定义 | 协议是一切的根，先定契约再填实现 |
| P0 | 现有 4 种驱动改造为首个内置 Provider | 验证协议自洽，不损失现有能力 |
| P1 | MCP 兼容适配器 | 白嫖 MCP 数据库 Server 生态，接入成本趋近于零 |
| P1 | `sdk/` 回调 SDK + 确认令牌 | 拓扑 B 是差异化亮点，执行权反转是安全与体验的双重保障 |
| P2 | stdio/HTTP 传输绑定、多源协作提示词 | 拓扑 A 的规模化能力 |
| P2 | 守卫管道可插拔化（Provider 注入钩子） | "双保险"升级为"多保险" |

---

## 附：安全机制保留说明

原项目四层纵深防御在新架构中**全部保留且位置不变**，仅从
"Agent 专属"升级为"管道节点"：

```
用户请求 → ① LLM 白名单（仅本地） → ② Agent 工具沙箱
        → ③ Guard Pipeline（Agent 侧管语义）
        → ④ Provider 侧守卫（管领域）
        → ⑤ 驱动层只读会话（兜底） → 数据库
```

- Agent 侧守卫管语义（语句分类、拦截、确认）
- Provider 侧守卫管领域（客户端可注入自己的规则）
- 数据库会话管兜底（SQLite query_only / MySQL READ ONLY / PG BEGIN READ ONLY）

### 写操作审批批处理与结构化工具结果（批次 3）

- **多挂起队列**：同一批 `tool_calls` 中出现多个需确认写操作时，首个写入队首兼容字段
  `session.pending`，其余已知写操作进入 `session.pendingQueue`（预签发独立令牌，不提前执行 SQL），
  尚未执行的剩余调用记入 `session.deferredCalls`。
- **恢复接口**：`POST /api/chat/confirm` 支持：
  - 单条 `{ decision: 'approve'|'reject', token }`（只作用于该 token 对应项；未决策队列项继续挂起询问）
  - 批量 `{ items: [{ token, decision }], remainingDecision?: 'approve'|'reject' }`
  `GET /api/chat/state` 同时返回 `pending`（队首兼容）、`queue` 与 `pendingCount`。
- **协议配对不变式**：恢复时重组最后一条 `assistant.tool_calls` 并补齐所有已处理/已拒绝调用的
  `role:'tool'` 消息（拒绝返回 `REJECTED_BY_USER`），确保每个 `tool_call_id` 有且仅有一个紧邻回执。
- **结构化工具错误**：工具失败与拦截统一返回
  `{ "ok": false, "error": { "code", "message", "hint", "retryable" } }`，`trace` 与回放事件均携带 `errorCode`。

**信任链随接入方数量线性扩展而非稀释。**

### 批次 5：双向协议、事件规范化、子代理与只读 MCP 门面

1. **双向 stdio（Provider → Host）**：Provider 子进程通过 `{ id, method, params }` 请求宿主能力；
   宿主按白名单处理 `host.ping` / `host.listProviders` / `host.ui` / `host.confirm`（其他方法可显式 `registerHostRequestHandler`），
   未识别方法回 `UNKNOWN_METHOD` 错误帧。`host.confirm` 挂起项保存在 `ProviderManager.reverseRequests`，
   外部调用方通过 `GET /api/reverse-requests` 与 `POST /api/providers/:id/reverse-requests/:requestId` 回复；超时默认拒绝（fail-closed）。
2. **Thread / Turn / Item 规范化（`core/thread-protocol.js`）**：
   - 单一事实源 `PROTOCOL_SCHEMA`（JSON Schema）+ `validateEvent` 运行时校验；
   - `ThreadEventNormalizer` 把 `runAgentTurn` 的 `progress` / `trace` 转成严格有序的 `thread/*`、`turn/*`、`item/*` JSON-RPC-lite 通知帧；
   - `EventBus` 全局/按频道维护带 `seq` 的环形缓冲，SSE 写 `id: <seq>` 并支持 `Last-Event-ID` 断线补发与 `replay_gap` 缺口告警。
3. **子代理（`core/subagent.js` + `run_subagent`）**：独立上下文（不触碰主会话 `history`/`_tree`）、
   `wrapReadonlyFacade` 强制 `kind === 'query'` 只读执行、禁套娃（子代理工具集移除 `run_subagent`）、
   步数上限（≤15）与超时限制，只向主会话回传精简 `{ summary, findings, toolsUsed, ... }` 摘要。
4. **只读 MCP Server 门面（`api/mcp-server.js`）**：
   - MCP `2024-11-05` 协议；工具仅 `list_data_sources`、`query_database`、`describe_schema`、`ask_agent`，资源为 `schema://<providerId>`；
   - `query_database` 与 `ask_agent` 均经过 `mode:'readonly'` 管道 + `kind === 'query'` 硬校验，任何写/DDL/会话 SET/多语句注入一律拒绝并记审计；
   - 传输双入口：stdio（`ai-agent-core/mcp-server-stdio.js`，`stdout` 严格只走 JSON-RPC 帧）与主服务 `POST /mcp`（支持 `MCP_HTTP_TOKEN` Bearer 鉴权）。
