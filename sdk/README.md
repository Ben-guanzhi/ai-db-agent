# @ai-db-agent/sdk

把 AI 能力嵌入你自己的数据库客户端（拓扑 B）。**执行权留在客户端**：Agent 只负责理解意图、生成 SQL、解读结果；SQL 通过本机回调交回客户端，由客户端确认、用自己的连接与权限执行。

```
客户端 ── POST /agent/chat ──► Agent（本地模型）
客户端 ◄─ POST callbackUrl ─── Agent（{sql, purpose, confirmToken}）
客户端   弹确认框 / 用自己的连接执行
客户端 ── 回调响应 ──────────► Agent（继续解读）
客户端 ◄─ 最终回答 ────────── Agent
```

## 快速开始

```js
import { AgentClient } from '@ai-db-agent/sdk';

const agent = new AgentClient({
  server: 'http://127.0.0.1:3820',
  name: '我的数据库工具',
  policy: { autoApproveReadonly: true, requireConfirm: true },
});

agent.onExecute(async (req) => {
  // req = { sql, purpose, mode, confirmToken, risk, policy, provider }
  const ok = await myGuiApp.confirmDialog(req.sql, req.purpose);
  if (!ok) return { status: 'rejected' };
  return myGuiApp.runSql(req.sql); // { rows, fields, rowCount, changes }
});

await agent.connect();
const result = await agent.chat('统计各部门平均薪资', {
  connection: {
    dialect: 'sqlite',
    mode: 'readonly',
    schema: myGuiApp.schema(), // 表/列/主键，Agent 直接用它写 SQL
  },
});
console.log(result.answer);
await agent.close();
```

## 要点

- `connection.schema` 是 Agent 唯一的数据库认知来源；不要传密码。
- `onExecute` 拿到的是**单条** SQL，已在 Agent 侧过完守卫管道（只读拦截、危险语句、LIMIT）。
- 写操作会带 `confirmToken`；客户端可以校验、展示或直接按自己的策略拒绝。
- `policy.autoApproveReadonly` / `requireConfirm` 只是声明，最终由客户端代码决定。
- 服务端地址默认 `http://127.0.0.1:3820`，回调端口默认随机并只监听回环。

## 示例

- `examples/embed-in-cli/` —— Node CLI：SQLite 只读执行 + 终端确认
- `examples/embed-in-gui/` —— Electron/Tauri 主进程接入片段
