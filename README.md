# AI 数据库管家（ai-db-agent）

以 **AI 为主体**的本地数据库操作客户端：用自然语言对话操作数据库，数据库连接是给 AI 使用的资源。

**核心特性：模型只能来自本地部署的开源大模型** —— 代码层强制只允许 localhost / 内网地址，无法配置任何云端 API。

![界面](docs/screenshot.png)

```
┌─────────────┬──────────────────────────┬───────────────┐
│ 数据库连接   │  AI 对话（自然语言操作）   │ 表结构 / SQL   │
│ · 只读 🔒   │  「统计各部门平均薪资」     │ 控制台 / 日志  │
│ · 读写 ✏️   │  → AI 读表结构 → 写 SQL    │               │
│             │  → 权限守卫 → 执行 → 解读   │               │
└─────────────┴──────────────────────────┴───────────────┘
```

## 快速开始

```powershell
cd D:\tools\db\ai-db-agent
npm install          # 已安装
npm run seed         # 初始化演示数据库 data/demo.sqlite（已执行）
npm start            # 启动服务 → http://127.0.0.1:3820
```

打开浏览器访问 **http://127.0.0.1:3820**，左侧已预置「本地演示库（只读）」连接，直接对话即可。

## 两种模型模式

### 1. 真实推理（GPU 加速 · 默认）

应用内置 llama.cpp 官方 **Vulkan** 构建作为托管子进程（`bin/llamaserver/`），通过 OpenAI 兼容协议与本机回环端口通信：

- 设置界面选择「**真实推理（GPU 加速）**」→ 选模型 → 保存。首次对话自动拉起 llama-server，空闲 10 分钟自动停止。
- **显存自动适配**：默认全量 GPU 卸载；显存不足时自动逐级降低 GPU 层数（99 → 16 → 8 → 4 → 0），极端情况回退纯 CPU。
- 4GB 显存 + 7B 模型实测：16/29 层进 GPU，端到端 ~211s（质量最佳但混合推理提速有限）；**3B 模型全量进 GPU，端到端 18-26s（推荐）**。
- 手动添加模型：把 .gguf 文件放入 `models/` 目录后刷新页面。

### 2. 演示模式（零依赖）

无需安装任何大模型。内置确定性规则引擎，完整演示 Agent 工具调用流程：
读表结构 → 生成 SQL → 权限守卫 → 执行 → 解读结果。适合先体验交互和权限机制。

> **引擎说明**：应用只内置 llama.cpp Vulkan 一种推理引擎（实测在老驱动上稳定、无需安装其他软件）。vLLM/Ollama 等外部引擎已移除支持——纯 CPU 下它们与内置引擎速度相同，无收益。

## 数据库连接与 AI 操作权限

每个连接可独立设置 AI 操作权限，新建连接时选择：

| 模式 | AI 能做什么 | 防护机制 |
|------|------------|---------|
| 🔒 **只读** | 仅 SELECT / SHOW / EXPLAIN / PRAGMA 读 等查询 | ① SQL 守卫逐条审查 ② 驱动层会话级只读（SQLite `PRAGMA query_only`、MySQL `SET SESSION TRANSACTION READ ONLY`、PG `BEGIN READ ONLY`） |
| ✏️ **读写** | 查询 + INSERT/UPDATE/DELETE/CREATE 等 | 普通写操作按「安全选项」可要求逐条确认；破坏性语句（DROP/TRUNCATE/ALTER DROP）强制确认 |

**始终拦截**（任何模式都不放行）：`GRANT` / `REVOKE` / `DROP DATABASE` / `DROP SCHEMA` / 无法识别的语句。
**绕过防护的手段已封堵**：字符串内分号不会被误切分（`'a;b'`）、注释前缀、CTE 内藏写语句（`WITH ... DELETE`）、PRAGMA 写值等。

## 安全机制（四层纵深防御）

```
用户请求 → ① LLM 白名单(仅本地) → ② Agent 工具沙箱 → ③ SQL 权限守卫 → ④ 驱动层只读会话 → 数据库
```

1. **模型白名单**：无法连接任何云端 LLM。
2. **工具最小化**：AI 只有 `get_schema` 和 `run_sql` 两个工具，不能触碰文件系统/网络/配置。
3. **SQL 权限守卫**（`server/db/guard.js`）：语句切分感知引号/注释 → 逐条分类 → 按连接模式放行/拦截/要求确认。读写模式下写 SQL 弹确认框，用户可逐条批准或拒绝。
4. **驱动层兜底**：只读连接即使守卫漏判，数据库会话本身也只读。密码不明文返回前端（API 响应剥离），编辑时留空即保留原密码。

## 支持的数据库

| 类型 | 驱动 | 连接参数 |
|------|------|---------|
| SQLite | node:sqlite（内置，零依赖） | 数据库文件路径 |
| MySQL / MariaDB | mysql2 | host / port / user / password / database |
| PostgreSQL | pg | host / port / user / password / database |
| SQL Server | mssql | host / port / user / password / database |

## 界面功能

- **左侧 · 连接管理**：新建/选择连接，一键「测试连接」，权限徽章直观显示只读/读写。
- **中间 · AI 对话**：自然语言操作数据库；AI 每一步（读结构 / 执行 SQL / 被拦截 / 待确认）都展示执行轨迹；写操作弹确认框。
- **右侧 · 检查器**：
  - 表结构：表/视图、列、类型、主键、行数（AI 写操作后自动刷新）；
  - SQL 控制台：手动执行 SQL（同样受守卫保护，只读连接写语句 403）；
  - 操作日志：最近 50 条操作记录。

## REST API 一览

| 方法 | 路径 | 说明 |
|------|------|------|
| GET/PUT | `/api/llm` | 读取/更新模型配置 |
| POST | `/api/llm/detect` | 探测本地模型服务 |
| GET/PUT | `/api/security` | 安全选项（写确认开关） |
| GET/POST | `/api/connections` | 连接列表/新建 |
| PUT/DELETE | `/api/connections/:id` | 编辑/删除连接 |
| POST | `/api/connections/test` | 测试连接 |
| GET | `/api/connections/:id/schema` | 表结构 |
| POST | `/api/connections/:id/query` | SQL 控制台执行 |
| POST | `/api/chat` | AI 对话（异步：立即返回 turnId） |
| GET | `/api/chat/turn/:id` | 轮询对话任务状态与结果 |
| POST | `/api/chat/sync` | AI 对话（同步兼容模式，测试用） |
| POST | `/api/chat/confirm` | 写操作确认（approve/reject） |
| POST | `/api/chat/reset` | 清空会话 |
| GET | `/api/engine/status` | 内置引擎状态（是否已加载模型） |
| GET | `/api/engine/models` | 列出 models/ 模型与可导入的 Ollama 模型 |
| POST | `/api/engine/import` | 从 Ollama blobs 导入 GGUF |
| POST | `/api/engine/add-local` | 导入本地 GGUF 文件 |
| DELETE | `/api/engine/models/:file` | 删除模型文件 |
| POST | `/api/engine/unload` | 卸载已加载模型释放内存 |
| GET | `/api/llamaserver/status` | GPU 加速托管子进程状态 |
| POST | `/api/llamaserver/start` | 预启动 llama-server |
| POST | `/api/llamaserver/stop` | 停止 llama-server |

## 项目结构

```
ai-db-agent/
├─ server/
│  ├─ index.js            # Express 服务 + REST API（对话为异步任务模式）
│  ├─ config.js           # 配置存储（data/config.json）
│  ├─ db/
│  │  ├─ guard.js         # SQL 权限守卫（核心安全层）
│  │  ├─ index.js         # 驱动注册表
│  │  └─ drivers/         # sqlite / mysql / postgres / mssql
│  └─ llm/
│     ├─ index.js         # provider 分发（demo | llamaserver）
│     ├─ tool-parse.js    # 内联工具调用解析（正文 JSON 兜底）
│     ├─ llamaserver.js   # llama-server 托管（Vulkan GPU + 显存自适应）
│     └─ agent.js         # Agent 循环（工具调用托管 + 确认流程）
│     └─ demo-agent.js    # 演示模式规则引擎
├─ public/index.html      # 前端单页（无构建步骤）
├─ bin/llamaserver/       # llama.cpp b12547 官方 Vulkan 构建（推理引擎二进制）
├─ models/                # GGUF 模型文件
├─ scripts/
│  ├─ seed-demo.js        # 初始化演示数据库（支持指定输出路径）
│  ├─ smoke-test.mjs      # 冒烟测试（28 项断言）
│  ├─ bench-engine.mjs    # 引擎基准测试
│  └─ test-inline-extract.cjs  # 内联工具调用解析单元测试
└─ data/                  # config.json + demo.sqlite
```

### 还想更快？（引擎选型实测结论）

本机（i7-8750H 6C12T · GTX 1050 Ti 4GB · 驱动 512.77/2022）实测数据：

| 方案 | 实测生成速度 | 结论 |
|------|-------------|------|
| **✅ llama-server Vulkan · 3B 全量 GPU（当前推荐）** | **33 tok/s，端到端 18-26s** | 3B 模型完整放进 4GB 显存，速度与质量的最佳平衡 |
| llama-server Vulkan · 7B（16/29 层 GPU） | 端到端 ~211s | 4GB 显存装不下 7B，13 层落回 CPU，混合推理提速有限；回答质量最佳 |
| llama-server 官方 CPU 构建（b12547） | ~9.5 tok/s（3B） | 与 node-llama-cpp 同源同上限 |
| node-llama-cpp CPU · 7B | 5.3 tok/s | 已移除该引擎（保留实测数据供参考） |
| Ollama CPU | 5.7 tok/s（7B） | 已移除支持 |
| vLLM | Windows 原生不支持（需 WSL） | 已移除支持 |

**引擎架构（已精简）**：应用只保留 llama.cpp Vulkan 官方构建一种真实推理引擎（`bin/llamaserver/`，托管子进程 + 显存自适应降层），加上零依赖演示模式。外部引擎（Ollama/vLLM/LM Studio）与 node-llama-cpp 进程内引擎已全部移除——实测它们在本机硬件上均无速度优势。

**端到端对比**（「统计各部门人数和平均薪资」全 Agent 流程）：7B CPU 191-235s → 3B CPU 90s → **3B GPU 18-26s** → 7B GPU(16层) 211s。

**复杂分析优化**（Schema 前置注入 + 复杂度路由后实测）：

| 任务 | 路由 | 模型 | 实测 | 说明 |
|------|------|------|------|------|
| 「查一下周婷的职位和薪资」 | fast | Qwen2.5-3B | **24s** | 单条 SQL 秒回 |
| 「统计各部门人数和平均薪资」 | deep | 7B | 112s（含首次加载 40s） | 多指标合并单 SQL |
| 「分析各项目预算使用情况…给出总结」 | deep | 7B | **153s**（热启动，2 条 SQL） | 结构化总结输出 |

**模型推荐（4GB 显存实测）**：

| 模型 | 体积 | 定位 | 实测 |
|------|------|------|------|
| **Qwen3-Coder-30B-A3B**（深度档首选） | 17.28GB | 🎯 MoE：30B 参数每 token 仅激活 3.3B，SQL 专精 | 质量最佳（人均成本/投入产出结构化洞察）；热启动 244s（含 88s prompt 评估），内存占用 13.8GB |
| Qwen2.5-7B | 4.36GB | 深度档备选：更轻量 | 复杂分析 112-153s |
| **Qwen3-4B**（快速档） | 2.33GB | 快速档：2.33GB 全量进 4GB 显存 | 单工具调用 **1.8s**；简单任务 38s |

> **MoE 显存策略**：Qwen3-Coder-30B-A3B 启动时自动加 `-ot exps=CPU`——48 层注意力 + KV cache 上 GPU（约 3GB），176 个 FFN 专家留 CPU 内存。需要 32GB 内存机器；纯 CPU MoE 实测 2-10 tok/s（首轮冷缓存），低于 Qwen2.5-7B GPU 混合推理，**质量换时间**的选择。
>
> **磁盘提示**：三模型共占 24GB，下载请用 `node scripts/download-model.mjs <url> <输出>`（分块 + 断点续传 + 自动重试）。

> **Qwen3 注意事项**：Qwen3 是思维链模型，推理默认写进 `reasoning_content`（正文为空）。本应用已自动注入 `chat_template_kwargs: {enable_thinking: false}` 关闭思考模式——Agent 场景下思考是纯浪费（实测工具调用从 6.2s 失败 → 1.8s 成功）。

优化手段：① 表结构由服务端直接注入系统消息，砍掉 `get_schema` 整轮 LLM 往返（每轮省 30-60s@7B）；② 复杂度自动路由——简单任务走小模型秒回、复杂分析走 **Coder MoE 深度**（规则匹配，`assessComplexity` 8/8 断言通过）；③ 深度档优先级 `coder > 7b/8b`，快速档 `qwen3 > 4b > 3b/1.5b`；④ 提示词强制多指标合并单 SQL + 回答限 200 字。

基准测试命令：`node scripts/bench-engine.mjs --model models/xxx.gguf --gpu false --tokens 48`

基准测试命令：`node scripts/bench-engine.mjs --model models/xxx.gguf --gpu false --tokens 48`

**预期速度提升排序**：换 3B 模型（+50%，零风险）≫ 升级显卡驱动走 GPU（4-8 倍，有驱动风险）> 其他引擎替换（≈0，CPU 上限相同）。

覆盖：只读拦截、危险语句拦截、字符串注入切分、CTE 写拦截、PRAGMA 写拦截、连接 CRUD、密码脱敏、Agent 查询/拦截/确认/拒绝全流程。

## 注意事项

- 服务仅监听 `127.0.0.1`，不暴露局域网；配置存于 `data/config.json`（含数据库密码明文，请勿提交到公共仓库或分享该目录）。
- 演示数据库可随时 `npm run seed` 重置。
- 生产环境建议：为 AI 单独创建低权限数据库账号，只读连接配只读账号，双保险。
