# Go 桌面端（desktop/）

`server/` + `public/` 的 Go 移植 + Wails v3 桌面壳。现有 Node 实现保持不动，两套代码可同时存在，本目录可独立编译运行。

## 两种运行方式

```bash
cd desktop
export GOWORK=off          # 上一层目录存在 go.work，未包含本模块；PowerShell: $env:GOWORK="off"
go build -o aidbagent.exe .
./aidbagent.exe                        # 桌面窗口（默认，Wails v3 + WebView2）
./aidbagent.exe -headless -port 3820 -open   # 只起本地服务，用浏览器访问
```

桌面窗口模式下，窗口加载的 `/` 由 `api.go` 的同一个 `ServeMux` 提供（`Assets.Handler`），
前端里的相对请求 `fetch('/api/...')` 落在同一处理器上——`public/index.html` 零改动，且不监听任何端口。
`-headless` 模式沿用 HTTP 监听，供浏览器与自动化测试使用。

| 参数 | 说明 |
|------|------|
| `-headless` | 不开窗口，只起 HTTP 服务（浏览器 / e2e 测试） |
| `-port` | 监听端口（0 随机），仅 `-headless` 生效；默认 3820 或 `PORT` |
| `-root` | 项目根目录（含 `public/`、`bin/llamaserver/`、`models/`），默认自动探测 |
| `-open` | 启动后自动打开浏览器（配合 `-headless`） |

环境变量：`AI_DB_AGENT_ROOT` 覆盖根目录；`AI_DB_AGENT_DATA` 覆盖数据目录（默认 `data/`）。

根目录探测：先找同时含 `public/index.html` + `bin/llamaserver` + `models` 的目录；
找不到再退化为只含 `public/index.html` 的目录（安装包不捆绑引擎/模型时），此时真实推理不可用，`demo` 模式仍可跑。

## 桌面壳与打包

```bash
./scripts/build-installer.sh                 # 编译 + 打包（不含推理引擎）
UPX_PACK=1 BUNDLE_ENGINE=1 ./scripts/build-installer.sh   # 完整安装包
```

产物：

| 文件 | 说明 |
|------|------|
| `aidbagent.exe` | 控制台版，支持 `-headless`（开发 / 测试） |
| `build/windows/aidbagent-desktop.exe` | 窗口版（`-H windowsgui`，带图标与版本信息） |
| `dist/AI-DB-Agent-<版本>-setup.exe` | NSIS 安装包（按用户安装到 `%LOCALAPPDATA%\Programs\AIDBAgent`，不触发 UAC） |

资源文件：`build/appicon.png`（源图）、`build/windows/icon.ico`、`build/windows/wails.exe.manifest`、
`build/windows/info.json`、`aidbagent.syso`（由 `wails3 generate syso` 生成，链接进 exe 提供图标/清单/版本）。
安装脚本在 `build/windows/nsis/installer.nsi`，捆绑 WebView2 官方 bootstrapper，缺运行时时静默安装。

### 两个与环境有关的开关

- `BUNDLE_ENGINE=1`：把 `bin/llamaserver/`（约 95MB，llama.cpp Vulkan 构建）打进安装包。
  默认不打：安装后把 `bin/llamaserver/` 与 `models/*.gguf` 放到安装目录即可。
- `UPX_PACK=1`：打包前用 UPX 压缩窗口版 exe（17.8MB → 5.7MB）。
  本机环境的 `makensis` 存在 32MiB 文件映射上限，payload 超过约 16.7MB 就报
  `Internal compiler error #12345: error creating mmap`（换成 NSIS 3.10 同样复现，属环境限制而非版本问题），
  因此在这台机器上出包需要 `UPX_PACK=1`。makensis 可用 PATH 里的，也可解压便携版到 `.tools/nsis-3.11/`。

## 已实现（骨架范围）

- 配置存储 `data/config.json`（与 JS 版字段完全兼容，可直接共用同一份配置）
- 连接 CRUD / 测试连接、表结构、SQL 控制台
- **SQL 权限守卫**（`guard.go`，`server/db/guard.js` 的逐行移植：语句切分、CTE 内藏写、PRAGMA 写、DROP DATABASE 等）
- 驱动（全部纯 Go，Windows 上不需要 cgo）：
  - SQLite：`modernc.org/sqlite`
  - MySQL / MariaDB：`github.com/go-sql-driver/mysql`
  - PostgreSQL：`github.com/jackc/pgx/v5/stdlib`
  - SQL Server：`github.com/microsoft/go-mssqldb`
- 只读纵深防御（语句守卫之外的第二道）：SQLite 用 `PRAGMA query_only`，
  MySQL 用 `SET SESSION TRANSACTION READ ONLY`，PostgreSQL 用 `SET default_transaction_read_only = on`；
  SQL Server 没有等价的会话级开关，只靠 `guard.go` 的语句分析与只读账号
- Agent 循环 `agent.go`：Schema 前置注入、复杂度路由、工具调用托管、写操作确认/拒绝流程
- 推理引擎托管 `llamaserver.go`：子进程启动、`/health` 探测、显存不足逐级降层（99→16→8→4→0）、空闲 10 分钟回收、退出清理
- 模型模式：`llamaserver`（真实推理）与 `demo`（确定性演示引擎，零依赖）
- 桌面壳 `gui.go`（Wails v3）：单实例（第二次启动把已有窗口拉到前台）、关闭窗口时清理推理子进程
- 执行上限：单条 SQL 超过 60s 自动中止并返回中文提示；查询结果最多回传 5000 行，
  超出部分丢弃并带 `truncated: true`（四种驱动一致，`query_limits.go`）
- 前端静态托管、异步对话任务（`/api/chat` → 轮询 `/api/chat/turn/:id`）、同步兼容端点 `/api/chat/sync`

## 真实实例联调

已在本机 WSL docker 的 MySQL 8.4 / PostgreSQL 16 / SQL Server 2022 上跑通：测试连接（含版本串、
错误密码的失败路径）、建连接、表结构（表 / 视图 / 主键 / 非空）、只读查询、只读模式下写操作被 403 拦截、
切换 `readwrite` 后写入生效并可回读。会话级只读另用直连连接验证绕过语句守卫的情形：
MySQL 返回 `Error 1792 (25006)`、PostgreSQL 返回 `SQLSTATE 25006`，SQL Server 无等价开关（写入未被拦截，
与上表描述一致，依赖守卫 + 只读账号）。

联调中发现并修复两处问题：

- MySQL 结果集中文乱码：服务端 `character_set_client` 可能是 `latin1`，连线时必须显式协商字符集。
  DSN 现在固定带 `charset=utf8mb4`（与 JS 版 mysql2 默认一致）。
- SQL Server 表结构漏掉视图：`sys.partitions` 里没有视图的行，内连接会把视图过滤掉，改用 `LEFT JOIN`。

## 尚未实现（下一步）

- 模型导入（Ollama blobs）等附加接口

## 验收

```bash
export GOWORK=off
go vet ./...
go test ./...                       # 守卫/切分 17 条断言（对应 scripts/smoke-test.mjs 第 1 节）+ 驱动/DSN 5 条

# HTTP 端到端（demo 模式，不加载真实模型）
mkdir -p .e2e/data && node ../scripts/seed-demo.js .e2e/demo.sqlite
AI_DB_AGENT_DATA="$PWD/.e2e/data" ./aidbagent.exe -headless -port 3821 -root .. &
node scripts/e2e.mjs http://127.0.0.1:3821 "$PWD/.e2e/demo.sqlite"
```

`scripts/e2e.mjs` 的 26 条断言与原 `scripts/smoke-test.mjs` 一一对应（含只读拦截、CTE 写拦截、写操作确认/拒绝、结果落库校验）。

## 日志

运行日志写到 `<数据目录>/logs/app.log`（默认 `data/logs/app.log`，超过 2MB 滚成 `app.log.1`），
`-headless` 时同时输出到 stderr。窗口版用 `-H windowsgui` 编译、没有控制台，
所以启动失败会先落日志、再弹消息框告知日志路径——排查「窗口打不开」先看这个文件。

## 已知问题：从项目目录直接运行窗口版会失败（本机环境）

在开发机上，直接运行 `build/windows/aidbagent-desktop.exe` 时，WebView2 环境创建成功、
但创建控制器返回 `8000ffff`（Catastrophic failure）后进程退出，用户数据目录也不会被创建：

```
[WebView2] Environment created successfully
[WebView2 Error] error creating controller with 8000ffff: Catastrophic failure
```

原因不在 WebView2，也不在应用代码：本机 `D:\tools\db` 这一层目录带有沙箱/防勒索 ACL
（`Everyone: Deny DeleteSubdirectoriesAndFiles` + `LingxiSandboxUsers` 组），
从这棵目录树里启动的 exe 拉不起 `msedgewebview2.exe` 浏览器进程，控制器创建随之失败。
同一个 exe 复制到普通目录（如 `%LOCALAPPDATA%\Programs\AIDBAgent`）运行，窗口正常打开，页面与 `/api` 均可用。

已排除的因素：窗口参数、exe 清单/图标资源、UPX 压缩、用户数据目录权限、DPI/会话、显卡与运行时版本
（`157.0.4341.60` 在其它位置正常；Wails v3.1.0 与 nightly 表现一致）。

所以：

- 验证窗口时，把 `build/windows/aidbagent-desktop.exe` 连同 `public/` 复制到项目外再运行，或直接用安装包；
- 安装包装到 `%LOCALAPPDATA%\Programs\AIDBAgent`，不受影响；
- 想在 `D:\tools\db` 下直接跑，需要在该目录去掉沙箱/防勒索保护（属系统安全软件设置）。
