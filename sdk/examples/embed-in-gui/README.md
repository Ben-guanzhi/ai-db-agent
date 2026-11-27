# embed-in-gui

在桌面 GUI 数据库工具（Electron / Tauri / Wails 的主进程）中嵌入 Agent 的接入片段。

回调服务必须跑在**能访问数据库连接**的进程里（主进程），界面只负责弹确认框。

```js
// Electron 主进程
import { AgentClient } from '@ai-db-agent/sdk';
import { ipcMain } from 'electron';

const agent = new AgentClient({
  server: 'http://127.0.0.1:3820',
  name: 'MyDB Studio',
  policy: { autoApproveReadonly: true, requireConfirm: true },
});

agent.onExecute(async ({ sql, purpose, risk }) => {
  // 把 SQL 交给渲染进程弹确认框（客户端自己的 UI 与权限）
  const approved = await ipcMain.emit ? await dialogConfirm(sql, purpose, risk) : false;
  if (!approved) return { status: 'rejected' };
  return currentConnection.run(sql); // 用客户端自己的连接执行
});

ipcMain.handle('ai:chat', async (_e, question) => {
  const result = await agent.chat(question, {
    connection: {
      dialect: currentConnection.dialect,
      mode: currentConnection.mode,
      schema: currentConnection.schema(),
    },
  });
  return result.answer;
});

await agent.connect();
```

要点：

1. `onExecute` 是唯一执行入口 —— 所有 SQL 都经过你的确认 UI。
2. 只把 schema 与 mode 交给 Agent，密码不出主进程。
3. 写操作的 `confirmToken` 可用于你自己的审计日志。
