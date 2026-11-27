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
