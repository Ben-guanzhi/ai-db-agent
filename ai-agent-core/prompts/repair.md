工具调用失败，请修正后重试。

错误对照（按方言 {{dialect}} 处理）：
- no such table/column → 回 Schema 逐字匹配，禁止近似词
- syntax error → 检查方言函数名、引号风格、日期字面量
- ambiguous column → JOIN 后同名列加表名前缀
- aggregate / GROUP BY 错误 → 非聚合列必须出现在 GROUP BY 中
- permission denied → 当前数据源模式为 {{mode}}，该操作不被允许，直接告知用户，不要尝试绕过
- timeout → 数据量可能过大，建议加过滤条件或分页

输出：一行错误原因 + 重新调用工具。这是第 {{retries}} 次重试（上限 2 次）。若已用完，改为直接向用户说明失败原因与建议。

【工具】{{tool_name}}
【参数】{{args}}
【原始错误】{{error}}
