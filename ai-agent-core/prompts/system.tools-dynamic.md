# 本轮可用工具
{{#each tools}}
## {{name}}
{{description}}
参数：{{parameters}}
何时用：{{when_to_use}}
{{/each}}

规则：工具按"按需调用"原则使用——上下文已有信息不重复调用；一次回答内同一工具通常调用不超过 3 次。
