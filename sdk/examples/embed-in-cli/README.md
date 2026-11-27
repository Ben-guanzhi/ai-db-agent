# embed-in-cli

命令行数据库工具嵌入 Agent 的最小示例。

```powershell
# 1. 启动 Agent 服务（另一个终端）
npm start

# 2. 运行示例（默认读取 data/demo.sqlite）
node sdk/examples/embed-in-cli/index.js "统计各部门平均薪资"
```

流程：Agent 读取客户端提供的 schema → 本地模型生成 SQL → POST 到本示例的回调端口 →
终端询问是否执行 → 用 `node:sqlite` 只读连接执行 → 结果回传 → Agent 用中文解读。

客户端可以随时拒绝，数据与权限始终在客户端手里。
